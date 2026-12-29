// Fetches eBay payouts, their transactions and the orders behind sales. The HTTP call is passed in
// (`EbayGet`), so this makes no network calls itself and tests replay recorded answers.
//
// From eBay's OpenAPI specs (15/12/2026): Finances is on apiz.ebay.com (scope sell.finances), filters look like
// payoutDate:[from..to], payoutStatus:{SUCCEEDED}, payoutId:{id}; page sizes are at most 200 payouts and 1000
// transactions, paged by offset. Orders are on api.ebay.com (scope sell.fulfillment.readonly).
// Every Finances call needs the X-EBAY-C-MARKETPLACE-ID header (EBAY_GB for ebay.co.uk): the caller adds it.

import { readEbayPayout, type EbayOrderForSplit, type EbayPayout, type EbayTransaction } from "./ebay";
import type { ReadResult } from "./shopify";

/** GET a full eBay API URL and return its JSON. Must throw on a non-2xx answer. */
export type EbayGet = (url: string) => Promise<any>;

export const FINANCES = "https://apiz.ebay.com/sell/finances/v1";
export const FULFILLMENT = "https://api.ebay.com/sell/fulfillment/v1";

// No URL APIs here: readers stay platform-free (the core typecheck has no DOM or Workers types).
const query = (params: Record<string, string>) =>
	Object.entries(params)
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
		.join("&");

async function pages<T>(get: EbayGet, base: string, params: Record<string, string>, limit: number, pick: (body: any) => { items: T[]; total: number | undefined }): Promise<T[]> {
	const out: T[] = [];
	for (let offset = 0, page = 0; page < 1000; page++) {
		const { items, total } = pick(await get(`${base}?${query({ ...params, limit: String(limit), offset: String(offset) })}`));
		// Without a total we can't tell a last page from a full one, so refuse rather than drop pages.
		if (typeof total !== "number") throw new Error(`eBay gave no total for ${base}: stopping rather than missing pages.`);
		out.push(...items);
		offset += items.length;
		if (items.length === 0 || offset >= total) return out;
	}
	throw new Error(`Too many pages from ${base}: stopping rather than looping.`);
}

/** Succeeded payouts from a date (YYYY-MM-DD) up to now. eBay caps one date range at 36 months. */
export function listSucceededPayouts(get: EbayGet, since: string, until: Date): Promise<EbayPayout[]> {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || Number.isNaN(until.getTime())) throw new Error(`Bad date range: ${since} to ${until}`);
	const filter = `payoutDate:[${since}T00:00:00.000Z..${until.toISOString()}],payoutStatus:{SUCCEEDED}`;
	return pages<EbayPayout>(get, `${FINANCES}/payout`, { filter, sort: "payoutDate" }, 200, (b) => ({ items: b.payouts ?? [], total: b.total }));
}

export function listPayoutTransactions(get: EbayGet, payoutId: string): Promise<EbayTransaction[]> {
	if (!/^[A-Za-z0-9-]+$/.test(payoutId)) throw new Error(`Bad payout id: ${payoutId}`);
	return pages<EbayTransaction>(get, `${FINANCES}/transaction`, { filter: `payoutId:{${payoutId}}` }, 1000, (b) => ({ items: b.transactions ?? [], total: b.total }));
}

/**
 * Fetch one payout's transactions and the orders behind its sales, then read it. Orders are fetched one by
 * one: fine for a small seller's eBay volume, but each is a Worker subrequest, so a payout with hundreds of sales
 * would need batching (check eBay's getOrders orderIds limit first).
 */
export async function loadEbayPayout(get: EbayGet, payout: EbayPayout): Promise<ReadResult> {
	const txs = await listPayoutTransactions(get, payout.payoutId);
	const orders = new Map<string, EbayOrderForSplit>();
	const problems: string[] = [];
	for (const t of txs) {
		if (t.transactionType !== "SALE" || !t.orderId || orders.has(t.orderId)) continue;
		if (!/^[A-Za-z0-9-]+$/.test(t.orderId)) {
			problems.push(`Transaction ${t.transactionId}: bad order id.`);
			continue;
		}
		try {
			orders.set(t.orderId, (await get(`${FULFILLMENT}/order/${t.orderId}`)) as EbayOrderForSplit);
		} catch (e) {
			problems.push(`Order ${t.orderId}: ${(e as Error).message}`);
		}
	}
	if (problems.length) return { ok: false, problems };
	return readEbayPayout(payout, txs, orders);
}
