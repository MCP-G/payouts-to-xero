import { afterEach, describe, expect, it, vi } from "vitest";
import type { D1Like } from "../../core";
import { DEMO_MAPPING } from "../../examples/uk-demo/mapping";
import { REPORT_KEY, reportSummary, runPayouts as run, shopifyGql, type Env, type RunDeps } from "../run";

const CONFIG = { name: "Demo payouts", mapping: DEMO_MAPPING };
const runPayouts = (e: Env, deps: RunDeps) => run(e, CONFIG, deps);
import { getAccessToken, handleCallback, hmacHex, makeState, REQUIRED_SCOPES, TOKEN_KEY } from "../shopify-auth";
import { createPayoutsWorker } from "../index";
import { EBAY_SCOPES, EBAY_TOKEN_KEY, getEbayAccessToken, handleEbayCallback, handleEbayConnect } from "../ebay-auth";
import { getXeroAccessToken, handleXeroCallback, handleXeroConnect, XERO_TOKEN_KEY } from "../xero-auth";

// ---------- stand-ins ----------
class FakeKV {
	data = new Map<string, string>();
	failPut = false;
	async get(k: string, type?: "json") {
		const v = this.data.get(k);
		return v === undefined ? null : type === "json" ? JSON.parse(v) : v;
	}
	async put(k: string, v: string) {
		if (this.failPut) throw new Error("KV down");
		this.data.set(k, v);
	}
	async delete(k: string) {
		this.data.delete(k);
	}
}
class FakeD1 implements D1Like {
	rows = new Map<string, { status: string; at: string; xero_id: string | null }>();
	prepare(sql: string) {
		return {
			bind: (...v: any[]) => ({
				first: async <T>() => (this.rows.get(v[0]) ?? null) as T | null,
				run: async () => {
					if (sql.startsWith("INSERT")) {
						if (this.rows.has(v[0])) return { meta: { changes: 0 } };
						this.rows.set(v[0], { status: v[1], at: v[2], xero_id: v[3] });
						return { meta: { changes: 1 } };
					}
					if (!this.rows.has(v[3])) return { meta: { changes: 0 } };
					this.rows.set(v[3], { status: v[0], at: v[1], xero_id: v[2] });
					return { meta: { changes: 1 } };
				},
			}),
		};
	}
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const TENANT = "00000000-0000-4000-8000-000000000001";
function env(over: Partial<Env> = {}): Env & { STATE: FakeKV; DB: FakeD1 } {
	const kv = new FakeKV();
	kv.data.set(TOKEN_KEY, JSON.stringify({ access_token: "shp-token", refresh_token: "r", expires_at: Date.parse("2027-01-16T08:00:00Z"), refresh_expires_at: Date.parse("2027-03-01T00:00:00Z"), scope: REQUIRED_SCOPES.join(",") }));
	return {
		SHOPIFY_SHOP: "test-shop",
		SHOPIFY_CLIENT_ID: "sid",
		SHOPIFY_CLIENT_SECRET: "ssecret",
		XERO_AUTH: "code",
		XERO_CLIENT_ID: "xid",
		XERO_CLIENT_SECRET: "xsecret",
		XERO_TENANT_ID: TENANT,
		XERO_SCOPES: "offline_access some.scope",
		MODE: "dry-run",
		SINCE: "2027-01-12",
		SELF_URL: "https://payouts.example",
		STATE: kv as unknown as KVNamespace,
		DB: new FakeD1(),
		...over,
	} as Env & { STATE: FakeKV; DB: FakeD1 };
}

// One payout: a £30 card sale with £5 delivery, fee 75p.
const g = (a: string) => ({ amount: a, currencyCode: "GBP" });
const m = (a: string) => ({ shopMoney: { amount: a } });
function fakeShopifyFetch(opts: { throttleFirst?: boolean } = {}) {
	const seen: string[] = [];
	let throttled = !opts.throttleFirst;
	const f = (async (url: string, init: RequestInit) => {
		expect(url).toBe("https://test-shop.myshopify.com/admin/api/2026-10/graphql.json");
		expect((init.headers as Record<string, string>)["X-Shopify-Access-Token"]).toBe("shp-token");
		const { query, variables } = JSON.parse(String(init.body));
		if (!throttled) {
			throttled = true;
			return json({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] });
		}
		if (query.includes("payouts(")) {
			seen.push(`payouts:${variables.query}`);
			return json({ data: { shopifyPaymentsAccount: { payouts: { nodes: [{ id: "gid://shopify/ShopifyPaymentsPayout/5", legacyResourceId: "5", issuedAt: "2027-01-15T09:00:00Z", status: "PAID", transactionType: "DEPOSIT", net: g("29.25") }], pageInfo: { hasNextPage: false, endCursor: null } } } } });
		}
		if (query.includes("balanceTransactions")) {
			seen.push(`txs:${variables.query}`);
			return json({ data: { shopifyPaymentsAccount: { balanceTransactions: { nodes: [{ id: "bt1", type: "CHARGE", test: false, transactionDate: "2027-01-14T10:00:00Z", sourceOrderTransactionId: "11", amount: g("30.00"), fee: g("0.75"), net: g("29.25"), associatedOrder: { id: "gid://shopify/Order/1", name: "SHOP9001" } }], pageInfo: { hasNextPage: false, endCursor: null } } } } });
		}
		if (query.includes("order(id:")) {
			seen.push(`order:${variables.id}`);
			return json({ data: { order: { id: "gid://shopify/Order/1", name: "SHOP9001", taxesIncluded: true, shippingLines: { pageInfo: { hasNextPage: false }, nodes: [{ discountedPriceSet: m("5.0"), taxLines: [{ priceSet: m("0.83") }] }] }, lineItems: { pageInfo: { hasNextPage: false }, nodes: [{ isGiftCard: false, discountedTotalSet: m("25.0"), taxLines: [{ priceSet: m("4.17") }] }] }, transactions: [{ id: "gid://shopify/OrderTransaction/11", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: m("30.00") }], refunds: [] } } });
		}
		throw new Error("unexpected query");
	}) as unknown as typeof fetch;
	return { f, seen };
}

// ---------- the daily run ----------
describe("daily run", () => {
	const now = () => new Date("2027-01-16T06:00:00Z");

	it("dry run: reads Shopify, posts nothing, and leaves a plain-English report", async () => {
		const e = env();
		const { f, seen } = fakeShopifyFetch();
		const report = await runPayouts(e, { fetch: f, now });
		expect(seen).toEqual(["payouts:status:paid issued_at:>=2027-01-12", "txs:payments_transfer_id:5", "order:gid://shopify/Order/1"]);
		expect(report).toContain("dry run (nothing sent to Xero)");
		expect(report).toContain("1 found, 0 already in Xero");
		expect(report).toMatch(/WOULD POST SHOPIFY-5 \(2027-01-14 to 2027-01-14\): invoice £29\.25/);
		expect(report).toMatch(/D-SALES\s+OUTPUT2\s+£25\.00/);
		expect(report).toMatch(/D-SHIP\s+OUTPUT2\s+£5\.00/);
		expect(report).toMatch(/D-FEES\s+NONE\s+£-0\.75/);
		expect(await e.STATE.get(REPORT_KEY)).toBe(report);
		expect(e.DB.rows.size).toBe(0); // a dry run claims nothing
	});

	it("skips payouts already in Xero without fetching them again", async () => {
		const e = env();
		e.DB.rows.set("shopify:5", { status: "posted", at: "earlier", xero_id: "x" });
		const { f, seen } = fakeShopifyFetch();
		const report = await runPayouts(e, { fetch: f, now });
		expect(seen).toEqual(["payouts:status:paid issued_at:>=2027-01-12"]);
		expect(report).toContain("1 found, 1 already in Xero");
	});

	it("waits and retries when Shopify says it's throttled", async () => {
		const waits: number[] = [];
		const { f } = fakeShopifyFetch({ throttleFirst: true });
		await runPayouts(env(), { fetch: f, now, wait: async (ms) => void waits.push(ms) });
		expect(waits).toEqual([2000]);
	});

	it("live is refused while the mapping is a draft, before anything is claimed or sent", async () => {
		const e = env({ MODE: "live" });
		const { f, seen } = fakeShopifyFetch();
		await expect(runPayouts(e, { fetch: f, now })).rejects.toThrow(/approved mapping/);
		expect(e.DB.rows.size).toBe(0);
		expect(seen).toEqual([]); // refused before even reading Shopify
	});

	it("retries Shopify's 429 (honouring Retry-After) and 5xx answers", async () => {
		const waits: number[] = [];
		const { f: ok } = fakeShopifyFetch();
		let n = 0;
		const f = (async (url: string, init: RequestInit) => {
			n++;
			if (n === 1) return new Response("busy", { status: 429, headers: { "Retry-After": "3" } });
			if (n === 2) return new Response("oops", { status: 502 });
			return ok(url, init);
		}) as unknown as typeof fetch;
		await runPayouts(env(), { fetch: f, now, wait: async (ms) => void waits.push(ms) });
		expect(waits).toEqual([3000, 4000]);
	});

	it("logs only the counts, never payout ids or amounts", async () => {
		const { f } = fakeShopifyFetch();
		const summary = reportSummary(await runPayouts(env(), { fetch: f, now }));
		expect(summary.split("\n")).toHaveLength(3);
		expect(summary).toContain("Would post 1");
		expect(summary).not.toMatch(/SHOPIFY-5|SHOP9001|£/);
	});

	it("refuses a bad MODE, SINCE or SELF_URL", async () => {
		const { f: f2 } = fakeShopifyFetch();
		await expect(runPayouts(env({ SELF_URL: "" }), { fetch: f2, now })).rejects.toThrow(/SELF_URL/);
		await expect(runPayouts(env({ SELF_URL: "https://w.example/" }), { fetch: f2, now })).rejects.toThrow(/SELF_URL/);
		const { f } = fakeShopifyFetch();
		await expect(runPayouts(env({ MODE: "Live" }), { fetch: f, now })).rejects.toThrow(/MODE/);
		await expect(runPayouts(env({ SINCE: "12/01/2027" }), { fetch: f, now })).rejects.toThrow(/SINCE/);
	});

	it("passes on Shopify's error messages but nothing else", async () => {
		const f = (async () => json({ errors: [{ message: "Access denied for shopifyPaymentsAccount field." }], data: { secret: "x" } })) as unknown as typeof fetch;
		await expect(shopifyGql("s", "t", f)({ toString: () => "" } as unknown as string, {})).rejects.toThrow(/Access denied/);
	});
});

// ---------- Xero sign-in ----------
describe("Xero sign-in", () => {
	const tokenReply = (extra: Record<string, unknown> = {}) => json({ access_token: "xa", refresh_token: "xr2", expires_in: 1800, ...extra });

	it("uses the stored token while it's fresh, and refreshes (rotating) when it's about to expire", async () => {
		const e = env();
		e.STATE.data.set(XERO_TOKEN_KEY, JSON.stringify({ access_token: "old", refresh_token: "xr1", expires_at: Date.now() + 3_600_000 }));
		const never = (async () => {
			throw new Error("no call expected");
		}) as unknown as typeof fetch;
		expect(await getXeroAccessToken(e, "c", never)).toBe("old");

		e.STATE.data.set(XERO_TOKEN_KEY, JSON.stringify({ access_token: "old", refresh_token: "xr1", expires_at: Date.now() + 60_000 }));
		let sent: URLSearchParams | null = null;
		let auth = "";
		const f = (async (_u: string, init: RequestInit) => {
			sent = init.body as URLSearchParams;
			auth = (init.headers as Record<string, string>).Authorization;
			return tokenReply();
		}) as unknown as typeof fetch;
		expect(await getXeroAccessToken(e, "c", f)).toBe("xa");
		expect(sent!.get("grant_type")).toBe("refresh_token");
		expect(sent!.get("refresh_token")).toBe("xr1");
		expect(auth).toBe(`Basic ${btoa("xid:xsecret")}`);
		expect(JSON.parse(e.STATE.data.get(XERO_TOKEN_KEY)!).refresh_token).toBe("xr2");
	});

	it("asks for a reconnect when there's no token or Xero refuses the refresh", async () => {
		await expect(getXeroAccessToken(env(), "https://w/xero/connect", fetch)).rejects.toThrow(/open https:\/\/w\/xero\/connect/);
		const e = env();
		e.STATE.data.set(XERO_TOKEN_KEY, JSON.stringify({ access_token: "old", refresh_token: "xr1", expires_at: 0 }));
		const f = (async () => json({ error: "invalid_grant" }, 400)) as unknown as typeof fetch;
		await expect(getXeroAccessToken(e, "c", f)).rejects.toThrow(/refresh refused/);
	});

	it("fails closed if the rotated token can't be saved", async () => {
		const e = env();
		e.STATE.data.set(XERO_TOKEN_KEY, JSON.stringify({ access_token: "old", refresh_token: "xr1", expires_at: 0 }));
		e.STATE.failPut = true;
		await expect(getXeroAccessToken(e, "c", (async () => tokenReply()) as unknown as typeof fetch)).rejects.toThrow(/nothing done this run/);
	});

	it("custom connection: client credentials with the configured scopes", async () => {
		let sent: URLSearchParams | null = null;
		const f = (async (_u: string, init: RequestInit) => {
			sent = init.body as URLSearchParams;
			return json({ access_token: "cc", expires_in: 1800 });
		}) as unknown as typeof fetch;
		expect(await getXeroAccessToken(env({ XERO_AUTH: "client_credentials" }), "c", f)).toBe("cc");
		expect(sent!.get("grant_type")).toBe("client_credentials");
		expect(sent!.get("scope")).toBe("offline_access some.scope");
	});

	it("won't start without scopes, a known auth mode or the tenant", async () => {
		await expect(getXeroAccessToken(env({ XERO_SCOPES: " " }), "c")).rejects.toThrow(/XERO_SCOPES is empty/);
		await expect(getXeroAccessToken(env({ XERO_AUTH: "magic" }), "c")).rejects.toThrow(/XERO_AUTH/);
		await expect(getXeroAccessToken(env({ XERO_TENANT_ID: "" }), "c")).rejects.toThrow(/XERO_TENANT_ID/);
	});

	it("connect page sends the owner to Xero with a signed state", async () => {
		const res = await handleXeroConnect(new Request("https://w.example/xero/connect"), env());
		expect(res.status).toBe(302);
		const to = new URL(res.headers.get("Location")!);
		expect(to.origin + to.pathname).toBe("https://login.xero.com/identity/connect/authorize");
		expect(to.searchParams.get("redirect_uri")).toBe("https://w.example/xero/callback");
		expect(to.searchParams.get("state")).toMatch(/^\d{13}\.[0-9a-f-]{36}\.[0-9a-f]{64}$/);
	});

	it("callback: saves the token only for our organisation, and each approval link works once", async () => {
		const e = env();
		const state = await makeState("xsecret", Date.now());
		const ok = (async (url: string) => (url.includes("/connections") ? json([{ tenantId: TENANT }]) : tokenReply())) as unknown as typeof fetch;
		const url = `https://w.example/xero/callback?code=abc&state=${encodeURIComponent(state)}`;
		expect((await handleXeroCallback(new Request(url), e, ok)).status).toBe(200);
		expect(JSON.parse(e.STATE.data.get(XERO_TOKEN_KEY)!).access_token).toBe("xa");
		expect((await handleXeroCallback(new Request(url), e, ok)).status).toBe(400); // replay

		const e2 = env();
		const state2 = await makeState("xsecret", Date.now());
		const other = (async (u: string) => (u.includes("/connections") ? json([{ tenantId: "00000000-0000-0000-0000-000000000000" }]) : tokenReply())) as unknown as typeof fetch;
		const res = await handleXeroCallback(new Request(`https://w.example/xero/callback?code=abc&state=${encodeURIComponent(state2)}`), e2, other);
		expect(res.status).toBe(400);
		expect(await res.text()).toMatch(/organisation in XERO_TENANT_ID/);
		expect(e2.STATE.data.has(XERO_TOKEN_KEY)).toBe(false);
	});

	it("first approval, with no tenant id yet: shows the organisations' ids and saves no token", async () => {
		const e = env({ XERO_TENANT_ID: "" });
		const to = new URL((await handleXeroConnect(new Request("https://w.example/xero/connect"), e)).headers.get("Location")!);
		const f = (async (u: string) => (u.includes("/connections") ? json([{ tenantId: TENANT, tenantName: "Demo <Co>" }]) : tokenReply())) as unknown as typeof fetch;
		const res = await handleXeroCallback(new Request(`https://w.example/xero/callback?code=abc&state=${encodeURIComponent(to.searchParams.get("state")!)}`), e, f);
		expect(res.status).toBe(200);
		expect(await res.text()).toContain(`Demo &lt;Co&gt;: ${TENANT}`);
		expect(e.STATE.data.has(XERO_TOKEN_KEY)).toBe(false);
		// A malformed id is still refused, rather than treated as "not set yet".
		expect((await handleXeroConnect(new Request("https://w.example/xero/connect"), env({ XERO_TENANT_ID: "nope" }))).status).toBe(500);
	});

	it("callback refuses a forged state", async () => {
		const res = await handleXeroCallback(new Request("https://w.example/xero/callback?code=abc&state=1.2.3"), env(), fetch);
		expect(res.status).toBe(400);
	});
});

// ---------- Shopify sign-in (its token calls use the global fetch, so it's stubbed here) ----------
describe("Shopify sign-in", () => {
	afterEach(() => vi.unstubAllGlobals());
	const shop = "test-shop.myshopify.com";
	const reply = (scope = REQUIRED_SCOPES.join(",")) => json({ access_token: "new", refresh_token: "r2", expires_in: 3600, refresh_token_expires_in: 7_776_000, scope });
	async function callbackUrl(over: Record<string, string> = {}, secret = "ssecret") {
		const p = new URLSearchParams({ code: "c0de", shop, state: await makeState("ssecret", Date.now()), timestamp: "1", ...over });
		const sorted = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
		p.set("hmac", await hmacHex(secret, sorted.map(([k, v]) => `${k}=${v}`).join("&")));
		return `https://w.example/shopify/callback?${p}`;
	}

	it("saves the token after a correctly signed approval, and each approval link works once", async () => {
		vi.stubGlobal("fetch", async () => reply());
		const e = env();
		e.STATE.data.delete(TOKEN_KEY);
		const url = await callbackUrl();
		expect((await handleCallback(new Request(url), e)).status).toBe(200);
		expect(JSON.parse(e.STATE.data.get(TOKEN_KEY)!).access_token).toBe("new");
		expect((await handleCallback(new Request(url), e)).status).toBe(400);
	});

	it("refuses a bad signature, the wrong shop or an approval missing a permission", async () => {
		vi.stubGlobal("fetch", async () => reply("read_orders"));
		const e = env();
		e.STATE.data.delete(TOKEN_KEY);
		expect((await handleCallback(new Request(await callbackUrl({}, "not-the-secret")), e)).status).toBe(400);
		expect((await handleCallback(new Request(await callbackUrl({ shop: "other.myshopify.com" })), e)).status).toBe(400);
		const res = await handleCallback(new Request(await callbackUrl()), e);
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("read_shopify_payments");
		expect(e.STATE.data.has(TOKEN_KEY)).toBe(false);
	});

	it("refreshes an expiring token, and asks for a reconnect when the approval lacks a permission", async () => {
		let sent: URLSearchParams | null = null;
		vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
			sent = init.body as URLSearchParams;
			return reply();
		});
		const e = env();
		const t = Date.now();
		e.STATE.data.set(TOKEN_KEY, JSON.stringify({ access_token: "old", refresh_token: "r1", expires_at: t + 60_000, refresh_expires_at: t + 86_400_000, scope: REQUIRED_SCOPES.join(",") }));
		expect(await getAccessToken(e, "c", t)).toBe("new");
		expect(sent!.get("grant_type")).toBe("refresh_token");
		expect(sent!.get("refresh_token")).toBe("r1");
		e.STATE.data.set(TOKEN_KEY, JSON.stringify({ access_token: "old", refresh_token: "r1", expires_at: t + 3_600_000, refresh_expires_at: t + 86_400_000, scope: "read_orders" }));
		await expect(getAccessToken(e, "https://w/shopify/connect", t)).rejects.toThrow(/read_shopify_payments/);
	});
});

// ---------- who may start an approval ----------
describe("connect pages", () => {
	const worker = createPayoutsWorker(CONFIG);
	const PASSWORD = "a-long-test-password-£";
	const basic = (text: string) => ({ Authorization: `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(text)))}` });
	const all = (over: Partial<Env> = {}) => env({ EBAY_CLIENT_ID: "eid", EBAY_CLIENT_SECRET: "esecret", EBAY_RUNAME: "Example-RuName", CONNECT_PASSWORD: PASSWORD, ...over });
	const open = (path: string, e: Env, headers: Record<string, string> = {}) => worker.fetch(new Request(`https://w.example${path}`, { headers }), e);

	it.each(["/shopify/connect", "/xero/connect", "/ebay/connect"])("%s hands out nothing without the password", async (path) => {
		for (const headers of [{}, basic("owner:wrong-password-here"), basic(PASSWORD), { Authorization: "Basic !!!" }]) {
			const res = await open(path, all(), headers);
			expect(res.status).toBe(401);
			expect(res.headers.get("WWW-Authenticate")).toMatch(/^Basic /);
			expect(res.headers.has("Location")).toBe(false);
		}
		expect((await open(path, all(), basic(`anyone:${PASSWORD}`))).status).toBe(302);
	});

	it("stays shut when the password is missing or short", async () => {
		expect((await open("/ebay/connect", all({ CONNECT_PASSWORD: undefined }), basic("x:"))).status).toBe(503);
		expect((await open("/ebay/connect", all({ CONNECT_PASSWORD: "short" }), basic("x:short"))).status).toBe(503);
	});

	it("a callback without a state from a connect page is refused, and other paths are 404", async () => {
		expect((await open("/ebay/callback?code=c&state=1.2.3", all())).status).toBe(400);
		expect((await open("/ebay/connect/", all())).status).toBe(404);
		expect((await open("/", all())).status).toBe(404);
	});
});

// ---------- eBay in the daily run ----------
describe("eBay", () => {
	const now = () => new Date("2027-01-16T06:00:00Z");
	const T = now().getTime();
	const ebayToken = (over: Record<string, number> = {}) => JSON.stringify({ access_token: "ebay-token", refresh_token: "er1", expires_at: T + 3_600_000, refresh_expires_at: T + 400 * 86_400_000, ...over });
	const ebayEnv = (over: Partial<Env> = {}) => {
		const e = env({ EBAY_ENABLED: "yes", EBAY_CLIENT_ID: "eid", EBAY_CLIENT_SECRET: "esecret", EBAY_RUNAME: "Example_Shop-ExampleS-payout-abcde", ...over });
		e.STATE.data.set(EBAY_TOKEN_KEY, ebayToken());
		return e;
	};
	const gbp = (value: string) => ({ value, currency: "GBP" });
	function bothFetch() {
		const { f: shop } = fakeShopifyFetch();
		const headers: Record<string, string>[] = [];
		const f = (async (url: string, init: RequestInit) => {
			if (!url.includes("ebay.com")) return shop(url, init);
			headers.push(init.headers as Record<string, string>);
			if (url.includes("/payout?")) return json({ payouts: [{ payoutId: "6000123", payoutStatus: "SUCCEEDED", payoutDate: "2027-01-15T09:00:00.000Z", amount: gbp("30.38") }], total: 1 });
			if (url.includes("/transaction?")) return json({ transactions: [{ transactionId: "t1", transactionType: "SALE", bookingEntry: "CREDIT", transactionDate: "2027-01-14T12:00:00.000Z", amount: gbp("30.38"), orderId: "01-1111-1111", totalFeeBasisAmount: gbp("34.99"), totalFeeAmount: gbp("4.61"), eBayCollectedTaxAmount: gbp("0.0") }], total: 1 });
			if (url.includes("/order/01-1111-1111")) return json({ orderId: "01-1111-1111", pricingSummary: { deliveryCost: gbp("4.99") } });
			return json({ errors: [{ errorId: 1001 }] }, 404);
		}) as unknown as typeof fetch;
		return { f, headers };
	}

	it("left out entirely until EBAY_ENABLED is yes", async () => {
		const { f, headers } = bothFetch();
		const report = await runPayouts(env(), { fetch: f, now });
		expect(headers).toHaveLength(0);
		expect(report).not.toContain("eBay");
	});

	it("once connected, reads eBay payouts with the token and marketplace header, alongside Shopify", async () => {
		const { f, headers } = bothFetch();
		const report = await runPayouts(ebayEnv(), { fetch: f, now });
		expect(report).toContain("Shopify 1 found, 0 already in Xero; eBay 1 found, 0 already in Xero");
		expect(report).toContain("Would post 2");
		expect(headers.every((h) => h.Authorization === "Bearer ebay-token" && h["X-EBAY-C-MARKETPLACE-ID"] === "EBAY_GB")).toBe(true);
	});

	it("an eBay problem needs a person but doesn't stop Shopify", async () => {
		const e = ebayEnv();
		e.STATE.data.delete(EBAY_TOKEN_KEY);
		const { f } = bothFetch();
		const report = await runPayouts(e, { fetch: f, now });
		expect(report).toContain("Would post 1");
		expect(report).toMatch(/NEEDS A PERSON ebay:\n\s+- eBay not connected \(no token yet\): open https:\/\/payouts.example\/ebay\/connect/);
	});

	it("an eBay payout that can't be fetched blocks only itself, and eBay is listed once", async () => {
		const { f: ok } = bothFetch();
		const f = (async (url: string, init: RequestInit) => (url.includes("/transaction?") ? json({ errors: [{ errorId: 135000 }] }, 500) : ok(url, init))) as unknown as typeof fetch;
		const report = await runPayouts(ebayEnv(), { fetch: f, now });
		expect(report).toContain("Shopify 1 found, 0 already in Xero; eBay 1 found, 0 already in Xero.");
		expect(report).toMatch(/NEEDS A PERSON ebay:6000123:\n\s+- eBay call failed \(500, error 135000\)/);
	});

	it("a failed code exchange frees the approval link for a retry", async () => {
		const e = ebayEnv();
		const to = new URL((await handleEbayConnect(new Request("https://w.example/ebay/connect"), e)).headers.get("Location")!);
		const url = `https://w.example/ebay/callback?code=c&state=${encodeURIComponent(to.searchParams.get("state")!)}`;
		const down = (async () => json({ error: "server_error" }, 503)) as unknown as typeof fetch;
		expect((await handleEbayCallback(new Request(url), e, down)).status).toBe(400);
		const up = (async () => json({ access_token: "a", expires_in: 7200, refresh_token: "r", refresh_token_expires_in: 47_304_000 })) as unknown as typeof fetch;
		expect((await handleEbayCallback(new Request(url), e, up)).status).toBe(200);
	});

	it("warns 30 days before the 18-month approval runs out", async () => {
		const e = ebayEnv();
		e.STATE.data.set(EBAY_TOKEN_KEY, ebayToken({ refresh_expires_at: T + 20 * 86_400_000 }));
		const { f } = bothFetch();
		expect(await runPayouts(e, { fetch: f, now })).toContain("eBay approval runs out in 20 days");
	});

	it("refreshes with the same scopes and keeps the refresh token eBay doesn't resend", async () => {
		const e = ebayEnv();
		e.STATE.data.set(EBAY_TOKEN_KEY, ebayToken({ expires_at: T + 60_000 }));
		let sent: URLSearchParams | null = null;
		const f = (async (url: string, init: RequestInit) => {
			expect(url).toBe("https://api.ebay.com/identity/v1/oauth2/token");
			sent = init.body as URLSearchParams;
			return json({ access_token: "ebay-new", expires_in: 7200 });
		}) as unknown as typeof fetch;
		expect(await getEbayAccessToken(e, "c", f, T)).toBe("ebay-new");
		expect(sent!.get("grant_type")).toBe("refresh_token");
		expect(sent!.get("scope")).toBe(EBAY_SCOPES);
		expect(JSON.parse(e.STATE.data.get(EBAY_TOKEN_KEY)!).refresh_token).toBe("er1");
		e.STATE.data.set(EBAY_TOKEN_KEY, ebayToken({ expires_at: 0, refresh_expires_at: T - 1 }));
		await expect(getEbayAccessToken(e, "c", f, T)).rejects.toThrow(/18-month approval has run out/);
	});

	it("connect sends the owner to eBay with the RuName; the callback saves once and refuses a forged state", async () => {
		const e = ebayEnv();
		e.STATE.data.delete(EBAY_TOKEN_KEY);
		const to = new URL((await handleEbayConnect(new Request("https://w.example/ebay/connect"), e)).headers.get("Location")!);
		expect(to.origin + to.pathname).toBe("https://auth.ebay.com/oauth2/authorize");
		expect(to.searchParams.get("redirect_uri")).toBe("Example_Shop-ExampleS-payout-abcde");
		expect(to.searchParams.get("scope")).toBe(EBAY_SCOPES);
		const reply = (async () => json({ access_token: "a", expires_in: 7200, refresh_token: "r", refresh_token_expires_in: 47_304_000 })) as unknown as typeof fetch;
		const url = `https://w.example/ebay/callback?code=v%5E1.1&state=${encodeURIComponent(to.searchParams.get("state")!)}`;
		expect((await handleEbayCallback(new Request(url), e, reply)).status).toBe(200);
		expect(JSON.parse(e.STATE.data.get(EBAY_TOKEN_KEY)!).refresh_token).toBe("r");
		expect((await handleEbayCallback(new Request(url), e, reply)).status).toBe(400);
		expect((await handleEbayCallback(new Request("https://w.example/ebay/callback?code=x&state=1.2.3"), e, reply)).status).toBe(400);
	});
});

// ---------- Amazon in the daily run ----------
describe("Amazon switch", () => {
	const now = () => new Date("2027-01-16T06:00:00Z");
	it("left out until AMAZON_ENABLED is yes; once on, a problem needs a person but doesn't stop Shopify", async () => {
		const { f } = fakeShopifyFetch();
		expect(await runPayouts(env(), { fetch: f, now })).not.toContain("Amazon");
		const { f: f2 } = fakeShopifyFetch();
		const report = await runPayouts(env({ AMAZON_ENABLED: "yes", AMAZON_CLIENT_ID: "", AMAZON_CLIENT_SECRET: "", AMAZON_REFRESH_TOKEN: "" }), { fetch: f2, now });
		expect(report).toContain("Shopify 1 found, 0 already in Xero; Amazon 0 found, 0 already in Xero");
		expect(report).toContain("Would post 1");
		expect(report).toMatch(/NEEDS A PERSON amazon:\n\s+- Amazon isn't set up/);
	});
});

describe("needs-a-person count", () => {
	it("reads the count from the report, and refuses a report without one", async () => {
		const { needAPersonCount, renderReport } = await import("../run");
		const report = renderReport({
			name: "Demo payouts",
			mode: "live",
			since: "2027-01-01",
			at: new Date("2027-01-20T06:00:00Z"),
			channels: [{ name: "Shopify", found: 1, alreadyPosted: 0 }],
			outcomes: [{ key: "shopify:1", result: "blocked", reasons: ["An earlier run started posting this at x and never finished. Check Xero by hand."] }],
		});
		expect(needAPersonCount(report)).toBe(1);
		expect(() => needAPersonCount("nothing here")).toThrow(/need a person/);
	});
});
