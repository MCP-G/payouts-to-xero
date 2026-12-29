// Fetches Shopify Payments payouts, their transactions and the orders behind them, and works out how much
// of each sale or refund was shipping or gift cards. The Admin API call is passed in (`gql`), so this file
// makes no network calls itself and tests can replay recorded answers.
//
// The app needs the Admin API scopes read_shopify_payments (Shopify names it in its access error) and read_orders.
// Rule: if a split can't be worked out exactly, the payout is blocked for a person. Never apportioned.

import { parsePence } from "../core/money";
import { readShopifyPayout, type ReadResult, type ShopifyBalanceTransaction, type ShopifyPayout, type TransactionSplit } from "./shopify";

/** Runs one Admin GraphQL query and returns `data`. Must throw if the response has errors. */
export type Gql = (query: string, variables: Record<string, unknown>) => Promise<any>;

const PAGE = 100;

export const PAYOUTS_QUERY = `query Payouts($first: Int!, $after: String, $query: String!) {
  shopifyPaymentsAccount {
    payouts(first: $first, after: $after, query: $query, sortKey: ISSUED_AT) {
      nodes { id legacyResourceId issuedAt status transactionType net { amount currencyCode } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export const TRANSACTIONS_QUERY = `query PayoutTransactions($first: Int!, $after: String, $query: String!) {
  shopifyPaymentsAccount {
    balanceTransactions(first: $first, after: $after, query: $query, hideTransfers: false) {
      nodes {
        id type test transactionDate sourceOrderTransactionId
        amount { amount currencyCode } fee { amount currencyCode } net { amount currencyCode }
        associatedOrder { id name }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export const ORDER_QUERY = `query OrderSplit($id: ID!) {
  order(id: $id) {
    id name taxesIncluded
    shippingLines(first: 20) { pageInfo { hasNextPage } nodes { discountedPriceSet { shopMoney { amount } } taxLines { priceSet { shopMoney { amount } } } } }
    lineItems(first: 100) { pageInfo { hasNextPage } nodes { isGiftCard discountedTotalSet { shopMoney { amount } } taxLines { priceSet { shopMoney { amount } } } } }
    transactions(first: 100) { id kind status gateway amountSet { shopMoney { amount } } }
    refunds(first: 50) {
      id
      transactions(first: 50) { pageInfo { hasNextPage } nodes { id kind status gateway amountSet { shopMoney { amount } } } }
      refundShippingLines(first: 20) { pageInfo { hasNextPage } nodes { subtotalAmountSet { shopMoney { amount } } taxAmountSet { shopMoney { amount } } } }
      refundLineItems(first: 100) { pageInfo { hasNextPage } nodes { lineItem { isGiftCard } subtotalSet { shopMoney { amount } } totalTaxSet { shopMoney { amount } } } }
    }
  }
}`;

// ---- Shapes of the order answer (only what we read) ----
type Amt = { shopMoney: { amount: string } };
interface OrderTx { id: string; kind: string; status: string; gateway: string; amountSet: Amt }
export interface OrderForSplit {
	id: string;
	name: string;
	taxesIncluded: boolean;
	shippingLines: { pageInfo?: { hasNextPage: boolean }; nodes: { discountedPriceSet: Amt; taxLines: { priceSet: Amt }[] }[] };
	lineItems: { pageInfo?: { hasNextPage: boolean }; nodes: { isGiftCard: boolean; discountedTotalSet: Amt; taxLines: { priceSet: Amt }[] }[] };
	transactions: OrderTx[];
	refunds: {
		id: string;
		transactions: { pageInfo?: { hasNextPage: boolean }; nodes: OrderTx[] };
		refundShippingLines: { pageInfo?: { hasNextPage: boolean }; nodes: { subtotalAmountSet: Amt; taxAmountSet: Amt }[] };
		refundLineItems: { pageInfo?: { hasNextPage: boolean }; nodes: { lineItem: { isGiftCard: boolean }; subtotalSet: Amt; totalTaxSet: Amt }[] };
	}[];
}

export interface FetchedTransaction extends ShopifyBalanceTransaction {
	sourceOrderTransactionId?: string | null;
	associatedOrder?: { id: string; name: string } | null;
}

const p = (a: Amt) => parsePence(a.shopMoney.amount);
const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);
/** Numeric id from a gid, e.g. gid://shopify/OrderTransaction/123 -> "123". */
const legacy = (gid: string) => gid.slice(gid.lastIndexOf("/") + 1);
const PAYMENT = new Set(["SALE", "CAPTURE"]);
/** Flip to true once the first real refund with delivery has been checked against Shopify. */
export let REFUND_SHIPPING_VERIFIED = false;
/** For tests only. */
export function setRefundShippingVerified(v: boolean) {
	REFUND_SHIPPING_VERIFIED = v;
}
const SHOPIFY_PAYMENTS = "shopify_payments";

/**
 * How much of one Shopify Payments charge or refund was shipping and gift cards, VAT-inclusive.
 * Line amounts exclude VAT when the order's prices did (trade) and include it when they did (retail),
 * so VAT is added back only when taxesIncluded is false.
 */
export function splitFromOrder(order: OrderForSplit, tx: FetchedTransaction): { split: TransactionSplit } | { problem: string } {
	const where = `${order.name} (transaction ${tx.id})`;
	const gross = (amount: number, taxes: number) => (order.taxesIncluded ? amount : amount + taxes);
	const amount = parsePence(tx.amount.amount);
	const sourceId = tx.sourceOrderTransactionId ? legacy(String(tx.sourceOrderTransactionId)) : "";
	if (!sourceId) return { problem: `${where}: no order transaction to match.` };
	// Every list must have arrived whole; a cut-off list would split wrongly without anyone noticing.
	const cut =
		order.lineItems.pageInfo?.hasNextPage ||
		order.shippingLines.pageInfo?.hasNextPage ||
		order.transactions.length >= 100 || // a plain list in the schema (no pageInfo): a full page may be cut, so block it
		order.refunds.length >= 50 ||
		order.refunds.some((r) => r.refundLineItems.pageInfo?.hasNextPage || r.refundShippingLines.pageInfo?.hasNextPage || r.transactions.pageInfo?.hasNextPage);
	if (cut) return { problem: `${where}: the order is too large to read in one go (over 100 lines, transactions or 50 refunds); split it by hand.` };

	if (tx.type === "CHARGE") {
		const paid = order.transactions.filter((t) => PAYMENT.has(t.kind) && t.status === "SUCCESS");
		const mine = paid.find((t) => legacy(t.id) === sourceId);
		if (!mine) return { problem: `${where}: the charge isn't on the order.` };
		if (paid.length !== 1 || mine.gateway !== SHOPIFY_PAYMENTS) {
			return { problem: `${where}: the order was paid in more than one part (e.g. part gift card), so its shipping can't be split exactly.` };
		}
		if (p(mine.amountSet) !== amount) return { problem: `${where}: the charge doesn't match the order's payment.` };
		const shipping = sum(order.shippingLines.nodes.map((s) => gross(p(s.discountedPriceSet), sum(s.taxLines.map((t) => p(t.priceSet))))));
		const giftCards = sum(order.lineItems.nodes.filter((l) => l.isGiftCard).map((l) => gross(p(l.discountedTotalSet), sum(l.taxLines.map((t) => p(t.priceSet))))));
		return { split: { shipping, giftCards } };
	}

	if (tx.type === "REFUND") {
		const refund = order.refunds.find((r) => r.transactions.nodes.some((t) => legacy(t.id) === sourceId));
		if (!refund) return { problem: `${where}: the refund isn't on the order.` };
		const paidBack = refund.transactions.nodes.filter((t) => t.kind === "REFUND" && t.status === "SUCCESS");
		if (paidBack.length !== 1 || paidBack[0].gateway !== SHOPIFY_PAYMENTS) {
			return { problem: `${where}: the refund was paid back in more than one part, so it can't be split exactly.` };
		}
		if (-p(paidBack[0].amountSet) !== amount) return { problem: `${where}: the refund doesn't match the order's refund.` };
		// Not yet proven on a real refund: whether a refund's delivery line includes VAT the way its product
		// lines do. Until one is checked against Shopify, refunds of delivery go to a person.
		if (!REFUND_SHIPPING_VERIFIED && refund.refundShippingLines.nodes.some((s) => p(s.subtotalAmountSet) !== 0 || p(s.taxAmountSet) !== 0)) {
			return { problem: `${where}: the refund includes delivery; split it by hand until the first one has been checked.` };
		}
		const shipping = sum(refund.refundShippingLines.nodes.map((s) => gross(p(s.subtotalAmountSet), p(s.taxAmountSet))));
		const giftCards = sum(refund.refundLineItems.nodes.filter((l) => l.lineItem.isGiftCard).map((l) => gross(p(l.subtotalSet), p(l.totalTaxSet))));
		return { split: { shipping: 0 - shipping, giftCards: 0 - giftCards } }; // 0 - x, never -0
	}

	return { problem: `${where}: only charges and refunds are split.` };
}

async function allPages<T>(gql: Gql, query: string, query_: string, pick: (data: any) => { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }): Promise<T[]> {
	const out: T[] = [];
	let after: string | null = null;
	for (let page = 0; page < 1000; page++) {
		const data = await gql(query, { first: PAGE, after, query: query_ });
		const conn = pick(data);
		out.push(...conn.nodes);
		if (!conn.pageInfo.hasNextPage) return out;
		after = conn.pageInfo.endCursor;
	}
	throw new Error("Too many pages: stopping rather than looping.");
}

/** Paid payouts issued on or after a date (YYYY-MM-DD), oldest first. */
export function listPaidPayouts(gql: Gql, since: string): Promise<ShopifyPayout[]> {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error(`Bad date: ${since}`);
	return allPages<ShopifyPayout>(gql, PAYOUTS_QUERY, `status:paid issued_at:>=${since}`, (d) => d.shopifyPaymentsAccount.payouts);
}

/** Everything that went into one payout, the payout's own transfer included (the reader skips it). */
export function listPayoutTransactions(gql: Gql, payout: ShopifyPayout): Promise<FetchedTransaction[]> {
	if (!/^\d+$/.test(payout.legacyResourceId)) throw new Error(`Bad payout id: ${payout.legacyResourceId}`);
	return allPages<FetchedTransaction>(gql, TRANSACTIONS_QUERY, `payments_transfer_id:${payout.legacyResourceId}`, (d) => d.shopifyPaymentsAccount.balanceTransactions);
}

/** Fetch one payout's transactions and orders, split them, and read it into a Settlement. */
export async function loadShopifyPayout(gql: Gql, payout: ShopifyPayout): Promise<ReadResult> {
	const txs = await listPayoutTransactions(gql, payout);
	const orders = new Map<string, OrderForSplit>();
	const splits = new Map<string, TransactionSplit>();
	const problems: string[] = [];
	for (const tx of txs) {
		if (tx.type !== "CHARGE" && tx.type !== "REFUND") continue;
		const orderId = tx.associatedOrder?.id;
		if (!orderId) {
			problems.push(`Transaction ${tx.id} (${tx.type}) has no order.`);
			continue;
		}
		let order = orders.get(orderId);
		if (!order) {
			const data = await gql(ORDER_QUERY, { id: orderId });
			if (!data.order) {
				problems.push(`Order ${orderId} not found.`);
				continue;
			}
			order = data.order as OrderForSplit;
			orders.set(orderId, order);
		}
		const r = splitFromOrder(order, tx);
		if ("problem" in r) problems.push(r.problem);
		else splits.set(tx.id, r.split);
	}
	if (problems.length) return { ok: false, problems };
	return readShopifyPayout(payout, txs, splits);
}
