// Shopify Payments reader: turns one payout and its balance transactions into a Settlement.
// Pure: the January fetcher passes in what it read from the Admin API (ShopifyPaymentsPayout,
// ShopifyPaymentsBalanceTransaction). Anything it doesn't recognise blocks the payout; it never guesses.

import { parsePence } from "../core/money";
import type { Settlement, SettlementLine } from "../core/types";

export interface ShopifyMoney {
	amount: string; // Decimal string, e.g. "12.50"
	currencyCode: string;
}

export interface ShopifyPayout {
	id: string; // gid://shopify/ShopifyPaymentsPayout/123
	legacyResourceId: string;
	issuedAt: string; // DateTime
	status: string; // SCHEDULED | IN_TRANSIT | PAID | FAILED | CANCELED
	transactionType: string; // DEPOSIT | WITHDRAWAL
	net: ShopifyMoney;
}

export interface ShopifyBalanceTransaction {
	id: string;
	type: string; // ShopifyPaymentsTransactionType
	test: boolean;
	transactionDate: string; // DateTime
	amount: ShopifyMoney; // gross, signed as it affects the balance
	fee: ShopifyMoney; // positive when Shopify takes a fee
	net: ShopifyMoney; // amount - fee
}

/** How much of a charge or refund was shipping or gift cards, read from its order (VAT-inclusive, same sign as the amount). */
export interface TransactionSplit {
	shipping: number; // pence
	giftCards: number; // pence
}

export type ReadResult = { ok: true; settlement: Settlement } | { ok: false; problems: string[] };

const DISPUTE_AMOUNT = new Set(["CHARGEBACK_HOLD", "CHARGEBACK_HOLD_RELEASE", "DISPUTE_REVERSAL", "DISPUTE_WITHDRAWAL"]);
const DISPUTE_FEE = new Set(["CHARGEBACK_FEE", "CHARGEBACK_FEE_REFUND"]);
const ADJUSTMENT = new Set(["ADJUSTMENT", "CHARGE_ADJUSTMENT", "REFUND_ADJUSTMENT"]);
/** The payout itself shows up as a transaction moving money to the bank: not part of what it's made of. */
const PAYOUT_ITSELF = new Set(["TRANSFER"]);

/** The calendar date in London for a timestamp: a payout issued at 00:30 BST belongs to that UK day. */
export function londonDate(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) throw new Error(`Bad timestamp: ${iso}`);
	return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export function readShopifyPayout(
	payout: ShopifyPayout,
	transactions: ShopifyBalanceTransaction[],
	splits: Map<string, TransactionSplit> = new Map(),
): ReadResult {
	const problems: string[] = [];
	const currency = payout.net.currencyCode;
	const lines: SettlementLine[] = [];
	const add = (code: string, amount: number) => {
		if (amount !== 0) lines.push({ code, amount });
	};

	if (payout.status !== "PAID") problems.push(`Payout ${payout.legacyResourceId} is ${payout.status}, not PAID yet.`);
	if (payout.transactionType !== "DEPOSIT" && payout.transactionType !== "WITHDRAWAL") {
		problems.push(`Unknown payout type ${payout.transactionType}.`);
	}

	const dates: string[] = [];
	for (const t of transactions) {
		if (PAYOUT_ITSELF.has(t.type)) continue;
		if (t.test) {
			problems.push(`Transaction ${t.id} is a test transaction.`);
			continue;
		}
		if ([t.amount, t.fee, t.net].some((m) => m.currencyCode !== currency)) {
			problems.push(`Transaction ${t.id} is not in ${currency}.`);
			continue;
		}
		let amount: number, fee: number, net: number;
		try {
			[amount, fee, net] = [parsePence(t.amount.amount), parsePence(t.fee.amount), parsePence(t.net.amount)];
		} catch (e) {
			problems.push(`Transaction ${t.id}: ${(e as Error).message}`);
			continue;
		}
		if (amount - fee !== net) {
			problems.push(`Transaction ${t.id}: amount minus fee is not its net.`);
			continue;
		}
		try {
			dates.push(londonDate(t.transactionDate));
		} catch (e) {
			problems.push(`Transaction ${t.id}: ${(e as Error).message}`);
			continue;
		}

		if (t.type === "CHARGE" || t.type === "REFUND") {
			const kind = t.type === "CHARGE" ? "charge" : "refund";
			const split = splits.get(t.id) ?? { shipping: 0, giftCards: 0 };
			const sign = Math.sign(amount);
			const parts = [split.shipping, split.giftCards];
			if (parts.some((p) => p !== 0 && Math.sign(p) !== sign) || Math.abs(split.shipping + split.giftCards) > Math.abs(amount)) {
				problems.push(`Transaction ${t.id}: its shipping and gift-card split doesn't fit its amount.`);
				continue;
			}
			add(`${kind}:products`, amount - split.shipping - split.giftCards);
			add(`${kind}:shipping`, split.shipping);
			add(kind === "charge" ? "gift_card:sold" : "gift_card:refunded", split.giftCards);
			add(`${kind}:fee`, -fee);
		} else if (DISPUTE_AMOUNT.has(t.type)) {
			add("dispute:amount", amount);
			add("dispute:fee", -fee);
		} else if (DISPUTE_FEE.has(t.type)) {
			add("dispute:fee", net);
		} else if (ADJUSTMENT.has(t.type)) {
			add("adjustment", net);
		} else {
			// Every other type (reserves, lending, shipping labels…) has no rule yet: the mapping blocks it.
			add(`other:${t.type}`, net);
		}
	}

	let deposit = 0;
	try {
		const net = parsePence(payout.net.amount);
		deposit = payout.transactionType === "WITHDRAWAL" ? -Math.abs(net) : net;
	} catch (e) {
		problems.push(`Payout net: ${(e as Error).message}`);
	}
	if (problems.length) return { ok: false, problems };

	let depositDate: string;
	try {
		depositDate = londonDate(payout.issuedAt);
	} catch (e) {
		return { ok: false, problems: [`Payout: ${(e as Error).message}`] };
	}
	dates.sort();
	return {
		ok: true,
		settlement: {
			channel: "shopify",
			id: payout.legacyResourceId,
			currency,
			periodStart: dates[0] ?? depositDate,
			periodEnd: dates[dates.length - 1] ?? depositDate,
			depositDate,
			deposit,
			lines,
		},
	};
}
