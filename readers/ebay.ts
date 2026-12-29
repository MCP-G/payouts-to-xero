// eBay reader: one Finances API payout, its transactions and their orders -> a Settlement. Pure.
//
// Facts used, from eBay's own OpenAPI specs (sell_finances_v1, sell_fulfillment_v1, read 15/12/2026):
//  - bookingEntry says whether a transaction is a CREDIT or a DEBIT to the seller.
//  - An order line's feeBasisAmount "equals what the buyer has paid", and includes the transaction amount,
//    totalFeeAmount, eBayCollectedTaxAmount and shipping. So for a sale: amount = paid - fees - eBay-collected tax.
//    The reader CHECKS that on every sale rather than assuming it.
//  - Postage isn't in the transaction: it comes from the order (pricingSummary.deliveryCost + deliveryDiscount,
//    the discount being negative).
//  - A payout's amount is net of any EXPRESS_PAYOUT_FEE (totalFee); totalAmount adds it back.
// Anything it can't account for exactly blocks the payout for a person. Unknown transaction types pass
// through under their own name, so the mapping blocks them rather than the reader guessing.

import { parsePence } from "../core/money";
import type { Settlement, SettlementLine } from "../core/types";
import { londonDate, type ReadResult } from "./shopify";

export interface EbayAmount {
	value: string;
	currency: string;
	convertedFromCurrency?: string;
}

export interface EbayPayout {
	payoutId: string;
	payoutStatus: string; // SUCCEEDED when paid
	payoutDate: string; // when it began processing
	amount: EbayAmount; // what reached the bank
	totalAmount?: EbayAmount; // amount + express payout fee
	totalFee?: EbayAmount; // the express payout fee, if any
}

export interface EbayTransaction {
	transactionId: string;
	transactionType: string; // SALE, REFUND, SHIPPING_LABEL, NON_SALE_CHARGE, DISPUTE, CREDIT, TRANSFER, ADJUSTMENT…
	bookingEntry: "CREDIT" | "DEBIT" | string;
	transactionDate: string;
	amount: EbayAmount;
	orderId?: string;
	totalFeeAmount?: EbayAmount;
	totalFeeBasisAmount?: EbayAmount;
	eBayCollectedTaxAmount?: EbayAmount;
}

export interface EbayOrderForSplit {
	orderId: string;
	pricingSummary: { deliveryCost?: EbayAmount; deliveryDiscount?: EbayAmount };
}

const money = (a: EbayAmount | undefined, currency: string, what: string): number => {
	if (!a) return 0;
	if (a.currency !== currency || a.convertedFromCurrency) throw new Error(`${what} is not in ${currency}.`);
	return parsePence(a.value);
};

export function readEbayPayout(payout: EbayPayout, transactions: EbayTransaction[], orders: Map<string, EbayOrderForSplit> = new Map()): ReadResult {
	const problems: string[] = [];
	const currency = payout.amount.currency;
	const lines: SettlementLine[] = [];
	const add = (code: string, amount: number) => {
		if (amount !== 0) lines.push({ code, amount });
	};
	if (payout.payoutStatus !== "SUCCEEDED") problems.push(`Payout ${payout.payoutId} is ${payout.payoutStatus}, not SUCCEEDED.`);

	let deposit = 0;
	try {
		deposit = Math.abs(money(payout.amount, currency, "The payout"));
		const fee = Math.abs(money(payout.totalFee, currency, "The express payout fee"));
		add("PAYOUT:express_fee", -fee);
		if (payout.totalAmount && Math.abs(money(payout.totalAmount, currency, "The payout total")) !== deposit + fee) {
			problems.push(`Payout ${payout.payoutId}: its total isn't its amount plus its fee.`);
		}
	} catch (e) {
		problems.push(`Payout ${payout.payoutId}: ${(e as Error).message}`);
	}

	const dates: string[] = [];
	for (const t of transactions) {
		const where = `Transaction ${t.transactionId} (${t.transactionType})`;
		try {
			if (t.bookingEntry !== "CREDIT" && t.bookingEntry !== "DEBIT") throw new Error(`unknown booking entry "${t.bookingEntry}".`);
			const sign = t.bookingEntry === "CREDIT" ? 1 : -1;
			const amount = sign * Math.abs(money(t.amount, currency, "Its amount"));
			dates.push(londonDate(t.transactionDate));

			if (t.transactionType === "SALE") {
				const paid = Math.abs(money(t.totalFeeBasisAmount, currency, "What the buyer paid"));
				const fees = money(t.totalFeeAmount, currency, "Its fees");
				const ebayTax = Math.abs(money(t.eBayCollectedTaxAmount, currency, "eBay-collected tax"));
				if (sign !== 1) throw new Error("a sale booked as a debit.");
				if (ebayTax !== 0) throw new Error("eBay collected tax on this sale; how to book it isn't settled yet.");
				// Fees are expected positive; a negative one fails this sum, so it blocks rather than flipping sign.
				if (paid - fees !== amount) throw new Error("what the buyer paid, less fees, isn't what eBay credited.");
				const order = t.orderId ? orders.get(t.orderId) : undefined;
				if (!order) throw new Error("its order wasn't found, so postage can't be split.");
				// eBay's spec says deliveryDiscount "should be a negative real number"; abs() makes the sign not matter,
				// and a discount bigger than the cost gives negative postage, which blocks below.
				const postage = Math.abs(money(order.pricingSummary.deliveryCost, currency, "Postage")) - Math.abs(money(order.pricingSummary.deliveryDiscount, currency, "Postage discount"));
				if (postage < 0 || postage > paid) throw new Error("its postage doesn't fit what the buyer paid.");
				add("SALE:item", paid - postage);
				add("SALE:postage", postage);
				add("SALE:fees", -fees);
			} else if (t.transactionType === "REFUND") {
				if (money(t.totalFeeAmount, currency, "Its fees") !== 0) throw new Error("a refund with a fee credit; check it by hand.");
				if (money(t.eBayCollectedTaxAmount, currency, "eBay-collected tax") !== 0) throw new Error("a refund of eBay-collected tax; check it by hand.");
				add("REFUND", amount);
			} else {
				add(t.transactionType, amount);
			}
		} catch (e) {
			problems.push(`${where}: ${(e as Error).message}`);
		}
	}
	if (problems.length) return { ok: false, problems };

	const depositDate = londonDate(payout.payoutDate);
	dates.sort();
	const settlement: Settlement = {
		channel: "ebay",
		id: payout.payoutId,
		currency,
		periodStart: dates[0] ?? depositDate,
		periodEnd: dates[dates.length - 1] ?? depositDate,
		depositDate,
		deposit,
		lines,
	};
	return { ok: true, settlement };
}
