// A dry run on made-up payouts, with no accounts, keys or network: `npm run demo`.
import { formatPounds, runSettlements, type Ledger } from "../../core";
import { readShopifyPayout, type ShopifyBalanceTransaction, type ShopifyPayout } from "../../readers/shopify";
import { renderReport } from "../../worker/run";
import { DEMO_MAPPING } from "./mapping";

const gbp = (pence: number) => ({ amount: formatPounds(pence), currencyCode: "GBP" });
const payout = (id: string, day: string, net: number): ShopifyPayout => ({
	id: `gid://shopify/ShopifyPaymentsPayout/${id}`,
	legacyResourceId: id,
	issuedAt: `${day}T06:00:00Z`,
	status: "PAID",
	transactionType: "DEPOSIT",
	net: gbp(net),
});
const tx = (id: string, type: string, day: string, amount: number, fee: number): ShopifyBalanceTransaction => ({
	id,
	type,
	test: false,
	transactionDate: `${day}T12:00:00Z`,
	amount: gbp(amount),
	fee: gbp(fee),
	net: gbp(amount - fee),
});

const read = [
	// Two sales and a refund. The first sale includes £4.99 delivery.
	readShopifyPayout(
		payout("1001", "2027-01-14", 86_44),
		[tx("a", "CHARGE", "2027-01-12", 64_99, 1_22), tx("b", "CHARGE", "2027-01-13", 48_00, 97), tx("c", "REFUND", "2027-01-13", -24_36, 0)],
		new Map([["a", { shipping: 4_99, giftCards: 0 }]]),
	),
	// Same idea, but the bank got a penny less than the lines add up to.
	readShopifyPayout(payout("1002", "2027-01-15", 29_24), [tx("d", "CHARGE", "2027-01-14", 30_00, 75)]),
	// Shopify sent a kind of line the mapping has no rule for.
	readShopifyPayout(payout("1003", "2027-01-16", 12_00), [tx("e", "CHARGE", "2027-01-15", 20_00, 0), tx("f", "RESERVED_FUNDS", "2027-01-15", -8_00, 0)]),
];

const settlements = read.flatMap((r) => {
	if (!r.ok) throw new Error(r.problems.join(" "));
	return [r.settlement];
});
const emptyLedger: Ledger = { get: async () => null, claim: async () => false, put: async () => {} };
const at = new Date("2027-01-17T06:00:00Z");
const outcomes = await runSettlements(settlements, DEMO_MAPPING, emptyLedger, { mode: "dry-run", now: () => at.toISOString() });
console.log(renderReport({ name: "Demo payouts", mode: "dry-run", since: "2027-01-12", at, channels: [{ name: "Shopify", found: settlements.length, alreadyPosted: 0 }], outcomes }));
