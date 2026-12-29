// Amazon's part of the daily run: find settlement reports, download each, skip what's already posted.
// Kept apart from run.ts so the HTTP details (SP-API calls, presigned downloads, gzip) are tested on their own.

import { ledgerKey, type Outcome, type Settlement } from "../core";
import { listSettlementReports, loadAmazonSettlement, SP_API, type Download, type SpGet } from "../readers/amazon-fetch";
import { getAmazonAccessToken, type AmazonAuthEnv } from "./amazon-auth";

const DAY = 86_400_000;
const MAX_REPORT_BYTES = 50 * 1024 * 1024; // settlement reports are far smaller; this only stops a runaway
/** Which settlement each report held, so a posted one isn't downloaded again (report documents don't change). */
export const REPORT_SEEN_PREFIX = "amazon:report-seen:";

/** SP-API GET with the access token; only Amazon's short error codes are kept. */
export function spGet(token: string, f: typeof fetch = fetch): SpGet {
	return async (path) => {
		if (!path.startsWith("/reports/2021-06-30/")) throw new Error("Refusing an unexpected SP-API path.");
		const res = await f(`${SP_API}${path}`, { headers: { "x-amz-access-token": token, Accept: "application/json" } });
		if (!res.ok) {
			let codes = "";
			try {
				const b = (await res.json()) as { errors?: { code?: unknown }[] };
				codes = (b.errors ?? []).map((e) => e.code).filter((c): c is string => typeof c === "string" && /^[A-Za-z]{1,40}$/.test(c)).slice(0, 3).join(",");
			} catch {}
			throw new Error(`Amazon call failed (${res.status}${codes ? `: ${codes}` : ""})`);
		}
		return res.json();
	};
}

/** Fetch a presigned report link (never with our token), gunzipping when Amazon says GZIP. */
export function downloadReport(f: typeof fetch = fetch): Download {
	return async (url, gzip) => {
		const res = await f(url, { signal: AbortSignal.timeout(60_000) });
		if (!res.ok || !res.body) throw new Error(`Report download failed (${res.status})`);
		let seen = 0;
		const cap = new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, out) {
				seen += chunk.byteLength;
				if (seen > MAX_REPORT_BYTES) throw new Error("Report is larger than 50 MB: stopping.");
				out.enqueue(chunk);
			},
		});
		const body = gzip ? res.body.pipeThrough(new DecompressionStream("gzip")) : res.body;
		return new Response(body.pipeThrough(cap)).text();
	};
}

/**
 * Amazon keeps reports for 90 days, so a SINCE older than that is moved up to 89 days ago, and the report
 * says so. Older settlements must already be in Xero (A2X or by hand).
 */
export function amazonSince(since: string, now: Date): { since: string; note?: string } {
	const earliest = new Date(now.getTime() - 89 * DAY).toISOString().slice(0, 10);
	return since >= earliest ? { since } : { since: earliest, note: `Amazon keeps reports for 90 days: settlements before ${earliest} can't be read here.` };
}

export interface AmazonPart {
	found: number;
	alreadyPosted: number;
	settlements: Settlement[];
	blocked: Outcome[];
	note?: string;
}

export async function readAmazon(env: AmazonAuthEnv & { SINCE: string }, f: typeof fetch, now: Date, isPosted: (key: string) => Promise<boolean>): Promise<AmazonPart> {
	const kv = env.STATE;
	const get = spGet(await getAmazonAccessToken(env, f, now.getTime()), f);
	const { since, note } = amazonSince(env.SINCE, now);
	const refs = await listSettlementReports(get, since);
	const part: AmazonPart = { found: refs.length, alreadyPosted: 0, settlements: [], blocked: [], note };
	for (const ref of refs) {
		// The settlement id is inside the report: remembered after the first read, so a posted settlement
		// isn't downloaded again.
		const known = await kv.get<{ key: string; start: string; end: string }>(REPORT_SEEN_PREFIX + ref.reportId, "json");
		// SINCE itself (not the 90-day-clamped date) decides what's ours: the clamp only limits what Amazon lists.
		if (known?.end && known.end < env.SINCE) {
			part.found--; // settled before SINCE: never ours, and no need to download it again
			continue;
		}
		if (known?.key && (await isPosted(known.key))) {
			part.alreadyPosted++;
			continue;
		}
		let r: Awaited<ReturnType<typeof loadAmazonSettlement>>;
		try {
			r = await loadAmazonSettlement(get, downloadReport(f), ref);
		} catch (e) {
			// One report that can't be fetched blocks only itself.
			r = { ok: false, problems: [(e instanceof Error ? e.message : String(e)).slice(0, 300)] };
		}
		if (!r.ok) {
			part.blocked.push({ key: `amazon:report-${ref.reportId}`, result: "blocked", reasons: r.problems });
			continue;
		}
		try {
			const seen = { key: ledgerKey(r.settlement), start: r.settlement.periodStart, end: r.settlement.periodEnd };
			await kv.put(REPORT_SEEN_PREFIX + ref.reportId, JSON.stringify(seen), { expirationTtl: 100 * 86_400 });
		} catch (e) {
			console.log(`Amazon: couldn't remember report ${ref.reportId} (${e instanceof Error ? e.message : "KV error"}); it will be downloaded again.`);
		}
		if (r.settlement.periodEnd < env.SINCE) {
			part.found--; // settled before SINCE: never ours to post
			continue;
		}
		if (r.settlement.periodStart < env.SINCE) {
			part.blocked.push({ key: ledgerKey(r.settlement), result: "blocked", reasons: [`Settlement ${r.settlement.id} runs from ${r.settlement.periodStart}, before ${env.SINCE}: check whether A2X already posted it.`] });
			continue;
		}
		if (await isPosted(ledgerKey(r.settlement))) part.alreadyPosted++;
		else part.settlements.push(r.settlement);
	}
	return part;
}
