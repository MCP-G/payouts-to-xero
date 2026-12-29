import { describe, expect, it } from "vitest";
import { SETTLEMENT_REPORT } from "../../readers/amazon-fetch";
import { AMAZON_TOKEN_KEY, getAmazonAccessToken } from "../amazon-auth";
import { amazonSince, readAmazon, REPORT_SEEN_PREFIX } from "../amazon-run";

class FakeKV {
	data = new Map<string, string>();
	async get(k: string, type?: "json") {
		const v = this.data.get(k);
		return v === undefined ? null : type === "json" ? JSON.parse(v) : v;
	}
	async put(k: string, v: string) {
		this.data.set(k, v);
	}
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const env = (over: Record<string, string> = {}) => ({ AMAZON_CLIENT_ID: "aid", AMAZON_CLIENT_SECRET: "asecret", AMAZON_REFRESH_TOKEN: "Atzr|r", SINCE: "2027-01-12", STATE: new FakeKV() as unknown as KVNamespace, ...over });
const now = new Date("2027-02-01T06:00:00Z");

const COLS = ["settlement-id", "settlement-start-date", "settlement-end-date", "deposit-date", "total-amount", "currency", "transaction-type", "order-id", "merchant-order-id", "adjustment-id", "shipment-id", "marketplace-name", "amount-type", "amount-description", "amount", "fulfillment-id", "posted-date", "posted-date-time", "order-item-code", "merchant-order-item-id", "merchant-adjustment-item-id", "sku", "quantity-purchased", "promotion-id"];
const report = (id: string, start: string, end: string) => {
	const row = (o: Record<string, string>) => COLS.map((c) => o[c] ?? "").join("\t");
	return [
		COLS.join("\t"),
		row({ "settlement-id": id, "settlement-start-date": start, "settlement-end-date": end, "deposit-date": end, "total-amount": "-25.00", currency: "GBP" }),
		row({ "settlement-id": id, "transaction-type": "other-transaction", "amount-type": "other-transaction", "amount-description": "Subscription Fee", amount: "-25.00" }),
	].join("\n");
};
const gzip = async (text: string) => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();

function fakeAmazon(docs: Record<string, string>) {
	const calls: string[] = [];
	const f = (async (url: string, init?: RequestInit) => {
		calls.push(url);
		if (url === "https://api.amazon.com/auth/o2/token") return json({ access_token: "Atza|a", token_type: "bearer", expires_in: 3600 });
		if (url.startsWith("https://sellingpartnerapi-eu.amazon.com/reports/2021-06-30/reports")) {
			expect((init!.headers as Record<string, string>)["x-amz-access-token"]).toBe("Atza|a");
			return json({ reports: Object.keys(docs).map((id, i) => ({ reportId: id, reportType: SETTLEMENT_REPORT, processingStatus: "DONE", reportDocumentId: `doc-${id}`, createdTime: `2027-01-2${i}T00:00:00Z` })) });
		}
		const doc = /\/documents\/doc-(\w+)$/.exec(url);
		if (doc) return json({ reportDocumentId: `doc-${doc[1]}`, url: `https://bucket.s3.eu-west-1.amazonaws.com/${doc[1]}`, compressionAlgorithm: "GZIP" });
		const s3 = /^https:\/\/bucket\.s3\.eu-west-1\.amazonaws\.com\/(\w+)$/.exec(url);
		if (s3) {
			expect(init?.headers).toBeUndefined(); // the presigned link never gets our token
			if (!docs[s3[1]]) return new Response("gone", { status: 403 });
			return new Response(await gzip(docs[s3[1]]));
		}
		throw new Error(`unexpected ${url}`);
	}) as unknown as typeof fetch;
	return { f, calls };
}

describe("Amazon sign-in", () => {
	it("swaps the refresh token for an access token, caches it, and explains a refused refresh token", async () => {
		const e = env();
		let body: URLSearchParams | null = null;
		const f = (async (_u: string, init: RequestInit) => ((body = init.body as URLSearchParams), json({ access_token: "Atza|a", expires_in: 3600 }))) as unknown as typeof fetch;
		expect(await getAmazonAccessToken(e, f, now.getTime())).toBe("Atza|a");
		expect(body!.get("grant_type")).toBe("refresh_token");
		expect(body!.get("client_id")).toBe("aid");
		const never = (async () => {
			throw new Error("cached, no call expected");
		}) as unknown as typeof fetch;
		expect(await getAmazonAccessToken(e, never, now.getTime())).toBe("Atza|a");
		expect((e.STATE as unknown as FakeKV).data.has(AMAZON_TOKEN_KEY)).toBe(true);

		const refused = (async () => json({ error: "invalid_grant", error_description: "secret-ish detail" }, 400)) as unknown as typeof fetch;
		await expect(getAmazonAccessToken(env(), refused, now.getTime())).rejects.toThrow(/invalid_grant\) \(authorise the app again/);
		await expect(getAmazonAccessToken(env({ AMAZON_REFRESH_TOKEN: "" }), refused)).rejects.toThrow(/isn't set up/);
	});
});

describe("Amazon in the daily run", () => {
	it("lists, downloads (gunzipping) and reads settlements; skips posted ones and those before SINCE", async () => {
		const { f, calls } = fakeAmazon({
			old: report("111", "2026-12-01T00:00:00+00:00", "2026-12-15T00:00:00+00:00"),
			posted: report("222", "2027-01-12T00:00:00+00:00", "2027-01-20T00:00:00+00:00"),
			fresh: report("333", "2027-01-20T00:00:00+00:00", "2027-01-27T00:00:00+00:00"),
		});
		const part = await readAmazon(env(), f, now, async (key) => key === "amazon:222");
		expect(part.found).toBe(2);
		expect(part.alreadyPosted).toBe(1);
		expect(part.settlements.map((s) => s.id)).toEqual(["333"]);
		expect(part.blocked).toEqual([]);
		expect(calls.filter((c) => c.includes("amazonaws.com"))).toHaveLength(3);
	});

	it("remembers which settlement each report held, so a posted one isn't downloaded again", async () => {
		const e = env();
		const { f, calls } = fakeAmazon({ fresh: report("333", "2027-01-20T00:00:00+00:00", "2027-01-27T00:00:00+00:00") });
		await readAmazon(e, f, now, async () => false);
		expect(JSON.parse((e.STATE as unknown as FakeKV).data.get(REPORT_SEEN_PREFIX + "fresh")!)).toEqual({ key: "amazon:333", start: "2027-01-20", end: "2027-01-27" });
		calls.length = 0;
		const part = await readAmazon(e, f, now, async (key) => key === "amazon:333");
		expect(part.alreadyPosted).toBe(1);
		expect(calls.some((c) => c.includes("/documents/") || c.includes("amazonaws.com"))).toBe(false);
	});

	it("doesn't download a report from before SINCE twice", async () => {
		const e = env();
		const { f, calls } = fakeAmazon({ old: report("111", "2026-12-01T00:00:00+00:00", "2026-12-15T00:00:00+00:00") });
		expect((await readAmazon(e, f, now, async () => false)).found).toBe(0);
		calls.length = 0;
		expect((await readAmazon(e, f, now, async () => false)).found).toBe(0);
		expect(calls.some((c) => c.includes("/documents/") || c.includes("amazonaws.com"))).toBe(false);
	});

	it("one report that can't be downloaded blocks only itself", async () => {
		const { f: ok } = fakeAmazon({
			bad: report("555", "2027-01-20T00:00:00+00:00", "2027-01-27T00:00:00+00:00"),
			good: report("666", "2027-01-20T00:00:00+00:00", "2027-01-27T00:00:00+00:00"),
		});
		const f = (async (url: string, init?: RequestInit) => (url.endsWith("amazonaws.com/bad") ? new Response("gone", { status: 403 }) : ok(url, init))) as unknown as typeof fetch;
		const part = await readAmazon(env(), f, now, async () => false);
		expect(part.settlements.map((s) => s.id)).toEqual(["666"]);
		expect(part.blocked[0]).toMatchObject({ key: "amazon:report-bad", result: "blocked", reasons: ["Report download failed (403)"] });
	});

	it("holds a settlement that straddles SINCE for a person (A2X may have posted it)", async () => {
		const { f } = fakeAmazon({ mid: report("444", "2027-01-05T00:00:00+00:00", "2027-01-19T00:00:00+00:00") });
		const part = await readAmazon(env(), f, now, async () => false);
		expect(part.settlements).toEqual([]);
		expect(part.blocked[0].result === "blocked" && part.blocked[0].reasons[0]).toMatch(/runs from 2027-01-05, before 2027-01-12: check whether A2X/);
	});

	it("moves a SINCE older than Amazon's 90 days up, and says so", () => {
		expect(amazonSince("2027-01-12", now)).toEqual({ since: "2027-01-12" });
		expect(amazonSince("2026-06-01", now)).toEqual({ since: "2026-11-04", note: "Amazon keeps reports for 90 days: settlements before 2026-11-04 can't be read here." });
	});
});
