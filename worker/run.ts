// The daily run: Shopify (and, once connected, eBay and Amazon) payouts since SINCE -> the engine -> Xero drafts (live) or a report only (dry run).
// The mapping's own gates still apply: live posting is refused while the business's mapping is a draft.

import { assertRunAllowed, createXeroPoster, D1Ledger, formatPounds, runSettlements, type D1Like, type Mapping, type Outcome, type Settlement } from "../core";
import { listSucceededPayouts, loadEbayPayout, type EbayGet } from "../readers/ebay-fetch";
import { listPaidPayouts, loadShopifyPayout, type Gql } from "../readers/shopify-fetch";
import type { ReadResult } from "../readers/shopify";
import type { AmazonAuthEnv } from "./amazon-auth";
import { readAmazon } from "./amazon-run";
import type { ConnectGateEnv } from "./connect-gate";
import { ebayApprovalDaysLeft, getEbayAccessToken, type EbayAuthEnv } from "./ebay-auth";
import { getAccessToken, type ShopifyAuthEnv } from "./shopify-auth";
import { getXeroAccessToken, type XeroAuthEnv } from "./xero-auth";

export interface Env extends ShopifyAuthEnv, XeroAuthEnv, EbayAuthEnv, AmazonAuthEnv, ConnectGateEnv {
	/** "yes" once the Amazon app is self-authorised and its secrets are set; anything else leaves Amazon out. */
	AMAZON_ENABLED?: string;
	/** "yes" once eBay is connected at /ebay/connect; anything else leaves eBay out of the run. */
	EBAY_ENABLED?: string;
	/** eBay's marketplace header for ebay.co.uk; confirm on the first real call. */
	EBAY_MARKETPLACE?: string;
	/** "dry-run": report only. "live": create Xero drafts (still refused while the mapping is a draft). */
	MODE: string;
	/** First payout date to consider, YYYY-MM-DD. Nothing before it is ever read or posted. */
	SINCE: string;
	SELF_URL: string;
	DB: D1Like;
}

/** What one business brings: its own mapping (in its own private code, never in this repo) and a name for its reports. */
export interface PayoutsConfig {
	/** The report's first words, e.g. "Acme payouts". */
	name: string;
	mapping: Mapping;
	/** Prefix for Xero's Idempotency-Key, so a retried post can't make a second draft. Default "payouts". */
	idempotencyPrefix?: string;
}

// A supported Admin API version (checked 09/12/2026). Bump when Shopify retires it.
export const API_VERSION = "2026-10";
export const REPORT_KEY = "report:latest";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Admin GraphQL over fetch. Waits and retries (up to 5 times) when Shopify says THROTTLED, answers 429
 * (honouring Retry-After, capped at 60s) or has a 5xx hiccup. Only error messages are kept.
 */
export function shopifyGql(shop: string, token: string, f: typeof fetch = fetch, wait = sleep): Gql {
	return async (query, variables) => {
		for (let attempt = 0; ; attempt++) {
			const res = await f(`https://${shop}.myshopify.com/admin/api/${API_VERSION}/graphql.json`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
				body: JSON.stringify({ query, variables }),
			});
			if ((res.status === 429 || res.status >= 500) && attempt < 5) {
				const after = Number(res.headers.get("Retry-After"));
				await wait(after > 0 ? Math.min(after, 60) * 1000 : 2000 * (attempt + 1));
				continue;
			}
			if (!res.ok) throw new Error(`Shopify GraphQL failed (${res.status})`);
			const body = (await res.json()) as { data?: unknown; errors?: { message?: string; extensions?: { code?: string } }[] };
			if (body.errors?.some((e) => e.extensions?.code === "THROTTLED") && attempt < 5) {
				await wait(2000 * (attempt + 1));
				continue;
			}
			if (body.errors?.length) throw new Error(`Shopify GraphQL errors: ${body.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
			return body.data;
		}
	};
}

/** eBay REST GET with the user token and marketplace header; only eBay's short error ids are kept. */
export function ebayGet(token: string, marketplace: string, f: typeof fetch = fetch): EbayGet {
	return async (url) => {
		const u = new URL(url);
		if (u.protocol !== "https:" || u.username || u.password || !["api.ebay.com", "apiz.ebay.com"].includes(u.hostname)) throw new Error("Refusing a non-eBay URL.");
		const res = await f(url, { headers: { Authorization: `Bearer ${token}`, "X-EBAY-C-MARKETPLACE-ID": marketplace, Accept: "application/json" } });
		if (!res.ok) {
			let ids = "";
			try {
				const b = (await res.json()) as { errors?: { errorId?: number }[] };
				ids = (b.errors ?? []).map((e) => e.errorId).filter((n) => Number.isInteger(n)).slice(0, 5).join(",");
			} catch {}
			throw new Error(`eBay call failed (${res.status}${ids ? `, error ${ids}` : ""})`);
		}
		return res.json();
	};
}

interface Channel {
	name: string;
	found: number;
	alreadyPosted: number;
	note?: string;
}

export interface RunDeps {
	fetch: typeof fetch;
	now: () => Date;
	wait?: (ms: number) => Promise<void>;
}

export async function runPayouts(env: Env, config: PayoutsConfig, deps: RunDeps = { fetch, now: () => new Date() }): Promise<string> {
	if (!config.name.trim()) throw new Error("PayoutsConfig.name is empty.");
	if (env.MODE !== "dry-run" && env.MODE !== "live") throw new Error('MODE must be "dry-run" or "live".');
	if (!/^\d{4}-\d{2}-\d{2}$/.test(env.SINCE)) throw new Error("SINCE must be a YYYY-MM-DD date.");
	if (!/^https:\/\/[A-Za-z0-9.-]+$/.test(env.SELF_URL)) throw new Error("SELF_URL must be the Worker's https:// address, with no path or trailing slash.");
	const startedAt = deps.now();
	const ledger = new D1Ledger(env.DB);
	const poster =
		env.MODE === "live"
			? createXeroPoster({
					fetch: deps.fetch,
					getAccessToken: () => getXeroAccessToken(env, `${env.SELF_URL}/xero/connect`, deps.fetch),
					tenantId: env.XERO_TENANT_ID,
					idempotencyKey: (d) => `${config.idempotencyPrefix ?? "payouts"}:${d.reference}`,
				})
			: undefined;
	// Refuse a live run before reading anything if the mapping isn't approved (runSettlements checks again).
	assertRunAllowed(config.mapping, { mode: env.MODE, poster, now: () => startedAt.toISOString() });

	const settlements: Settlement[] = [];
	const early: Outcome[] = [];
	const channels: Channel[] = [];
	// Shared by every channel: skip what's already posted without refetching it, read the rest.
	async function collect<P>(name: string, list: P[], key: (p: P) => string, load: (p: P) => Promise<ReadResult>) {
		const ch: Channel = { name, found: list.length, alreadyPosted: 0 };
		channels.push(ch);
		for (const p of list) {
			if ((await ledger.get(key(p)))?.status === "posted") {
				ch.alreadyPosted++;
				continue;
			}
			// One payout that can't be fetched blocks only itself, not the rest of the channel.
			let r: ReadResult;
			try {
				r = await load(p);
			} catch (e) {
				r = { ok: false, problems: [(e instanceof Error ? e.message : String(e)).slice(0, 300)] };
			}
			if (r.ok) settlements.push(r.settlement);
			else early.push({ key: key(p), result: "blocked", reasons: r.problems });
		}
		return ch;
	}

	// Shopify: required. A failure here fails the whole run, so the cron shows it.
	const shopifyToken = await getAccessToken(env, `${env.SELF_URL}/shopify/connect`, startedAt.getTime());
	const gql = shopifyGql(env.SHOPIFY_SHOP, shopifyToken, deps.fetch, deps.wait);
	await collect("Shopify", await listPaidPayouts(gql, env.SINCE), (p) => `shopify:${p.legacyResourceId}`, (p) => loadShopifyPayout(gql, p));

	// eBay: only once it's connected. A failure here is reported but doesn't stop Shopify.
	if (env.EBAY_ENABLED === "yes") {
		try {
			const token = await getEbayAccessToken(env, `${env.SELF_URL}/ebay/connect`, deps.fetch, startedAt.getTime());
			const get = ebayGet(token, env.EBAY_MARKETPLACE || "EBAY_GB", deps.fetch);
			const ch = await collect("eBay", await listSucceededPayouts(get, env.SINCE, startedAt), (p) => `ebay:${p.payoutId}`, (p) => loadEbayPayout(get, p));
			const days = await ebayApprovalDaysLeft(env, startedAt.getTime());
			if (days !== null && days <= 30) ch.note = `eBay approval runs out in ${days} days: open ${env.SELF_URL}/ebay/connect`;
		} catch (e) {
			if (!channels.some((c) => c.name === "eBay")) channels.push({ name: "eBay", found: 0, alreadyPosted: 0 });
			early.push({ key: "ebay", result: "blocked", reasons: [(e instanceof Error ? e.message : String(e)).slice(0, 300)] });
		}
	}

	// Amazon: only once set up. Like eBay, a failure is reported but doesn't stop the others.
	if (env.AMAZON_ENABLED === "yes") {
		try {
			const part = await readAmazon(env, deps.fetch, startedAt, async (key) => (await ledger.get(key))?.status === "posted");
			channels.push({ name: "Amazon", found: part.found, alreadyPosted: part.alreadyPosted, note: part.note });
			settlements.push(...part.settlements);
			early.push(...part.blocked);
		} catch (e) {
			channels.push({ name: "Amazon", found: 0, alreadyPosted: 0 });
			early.push({ key: "amazon", result: "blocked", reasons: [(e instanceof Error ? e.message : String(e)).slice(0, 300)] });
		}
	}

	const outcomes = [
		...early,
		...(await runSettlements(settlements, config.mapping, ledger, { mode: env.MODE, poster, now: () => deps.now().toISOString() })),
	];

	const report = renderReport({ name: config.name, mode: env.MODE, since: env.SINCE, at: startedAt, channels, outcomes });
	await env.STATE.put(REPORT_KEY, report);
	return report;
}

/** How many payouts the report says need a person (blocked, including any a crashed run left half-posted). */
export function needAPersonCount(report: string): number {
	const m = /need a person (\d+)/.exec(report);
	if (!m) throw new Error("Report has no 'need a person' count.");
	return Number(m[1]);
}

/** The report's first three lines: mode, time and counts. No payout ids, order numbers or amounts. */
export const reportSummary = (report: string) => report.split("\n").slice(0, 3).join("\n");

/** Plain English, for the owner. No customer details: payout ids, order numbers, accounts and amounts only. */
export function renderReport(r: { name: string; mode: string; since: string; at: Date; channels: Channel[]; outcomes: Outcome[] }): string {
	const out: string[] = [];
	out.push(`${r.name}: ${r.mode === "live" ? "LIVE (Xero drafts)" : "dry run (nothing sent to Xero)"}, ${r.at.toISOString().slice(0, 16).replace("T", " ")} UTC`);
	out.push(`Payouts since ${r.since}: ${r.channels.map((c) => `${c.name} ${c.found} found, ${c.alreadyPosted} already in Xero`).join("; ")}.`);
	const count = (k: Outcome["result"]) => r.outcomes.filter((o) => o.result === k).length;
	out.push(`Would post ${count("would-post")} · posted ${count("posted")} · skipped ${count("skipped")} · need a person ${count("blocked")}`);
	for (const c of r.channels) if (c.note) out.push("", `! ${c.note}`);
	for (const o of r.outcomes) {
		out.push("");
		if (o.result === "would-post" || o.result === "posted") {
			const d = o.doc;
			out.push(`${o.result === "posted" ? "POSTED" : "WOULD POST"} ${d.reference}: ${d.type === "ACCRECCREDIT" ? "credit note" : "invoice"} £${formatPounds(d.total)} (VAT £${formatPounds(d.vatTotal)})${o.result === "posted" ? `, Xero ${o.xeroId}` : ""}`);
			for (const l of d.lines) out.push(`    ${l.account.padEnd(14)} ${l.taxType.padEnd(8)} ${("£" + formatPounds(l.amount)).padStart(12)}  ${l.description}`);
			for (const w of o.warnings) out.push(`    ! ${w}`);
		} else if (o.result === "blocked") {
			out.push(`NEEDS A PERSON ${o.key}:`);
			for (const why of o.reasons) out.push(`    - ${why}`);
		} else {
			out.push(`SKIPPED ${o.key}: ${o.reason}`);
		}
	}
	return out.join("\n");
}
