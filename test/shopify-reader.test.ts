import { describe, expect, it } from "vitest";
import { buildDocument } from "../core";
import { DEMO_MAPPING } from "../examples/uk-demo/mapping";
import { londonDate, readShopifyPayout, type ShopifyBalanceTransaction, type ShopifyPayout } from "../readers/shopify";

// Made-up payout: two sales (one with shipping, one buying a gift card), a refund and a chargeback fee.
const gbp = (amount: string) => ({ amount, currencyCode: "GBP" });
const payout = (over: Partial<ShopifyPayout> = {}): ShopifyPayout => ({
	id: "gid://shopify/ShopifyPaymentsPayout/9001",
	legacyResourceId: "9001",
	issuedAt: "2027-01-19T23:30:00Z", // 23:30 UTC = 23:30 GMT on the 19th
	status: "PAID",
	transactionType: "DEPOSIT",
	net: gbp("152.33"),
	...over,
});
const tx = (id: string, type: string, amount: string, fee: string, net: string, date = "2027-01-15T10:00:00Z"): ShopifyBalanceTransaction => ({
	id,
	type,
	test: false,
	transactionDate: date,
	amount: gbp(amount),
	fee: gbp(fee),
	net: gbp(net),
});
const txs = (): ShopifyBalanceTransaction[] => [
	tx("t1", "CHARGE", "120.00", "2.30", "117.70", "2027-01-15T10:00:00Z"),
	tx("t2", "CHARGE", "50.00", "1.05", "48.95", "2027-01-16T10:00:00Z"),
	tx("t3", "REFUND", "-12.00", "0.00", "-12.00", "2027-01-17T10:00:00Z"),
	tx("t4", "CHARGEBACK_FEE", "-2.32", "0.00", "-2.32", "2027-01-18T10:00:00Z"),
	tx("t5", "TRANSFER", "-152.33", "0.00", "-152.33", "2027-01-19T10:00:00Z"), // the payout itself
];
const splits = () =>
	new Map([
		["t1", { shipping: 6_95, giftCards: 0 }],
		["t2", { shipping: 0, giftCards: 20_00 }],
	]);

describe("Shopify reader", () => {
	it("splits a payout into the codes the mapping knows", () => {
		const r = readShopifyPayout(payout(), txs(), splits());
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const s = r.settlement;
		expect(s).toMatchObject({ channel: "shopify", id: "9001", periodStart: "2027-01-15", periodEnd: "2027-01-18", depositDate: "2027-01-19", deposit: 152_33 });
		const by = (code: string) => s.lines.filter((l) => l.code === code).reduce((t, l) => t + l.amount, 0);
		expect(by("charge:products")).toBe(120_00 - 6_95 + 30_00);
		expect(by("charge:shipping")).toBe(6_95);
		expect(by("gift_card:sold")).toBe(20_00);
		expect(by("charge:fee")).toBe(-3_35);
		expect(by("refund:products")).toBe(-12_00);
		expect(by("dispute:fee")).toBe(-2_32);
		// It balances, and every code has a rule in the demo mapping.
		expect(s.lines.reduce((t, l) => t + l.amount, 0)).toBe(s.deposit);
		const built = buildDocument(s, DEMO_MAPPING);
		expect(built.ok).toBe(true);
	});

	it("uses the London date, so a payout just after midnight in summer is the next day", () => {
		expect(londonDate("2027-06-30T23:30:00Z")).toBe("2027-07-01"); // 00:30 BST
		expect(londonDate("2027-01-31T23:30:00Z")).toBe("2027-01-31"); // 23:30 GMT
	});

	it("blocks payouts that aren't paid, test transactions, other currencies and bad splits", () => {
		const not = (r: ReturnType<typeof readShopifyPayout>) => (r.ok ? [] : r.problems.join(" "));
		expect(not(readShopifyPayout(payout({ status: "IN_TRANSIT" }), txs(), splits()))).toMatch(/not PAID/);
		expect(not(readShopifyPayout(payout(), [{ ...tx("x", "CHARGE", "1.00", "0.00", "1.00"), test: true }]))).toMatch(/test transaction/);
		expect(not(readShopifyPayout(payout(), [{ ...tx("x", "CHARGE", "1.00", "0.00", "1.00"), amount: { amount: "1.00", currencyCode: "EUR" } }]))).toMatch(/not in GBP/);
		expect(not(readShopifyPayout(payout(), [tx("x", "CHARGE", "1.00", "0.10", "0.80")]))).toMatch(/not its net/);
		expect(not(readShopifyPayout(payout(), [tx("x", "CHARGE", "5.00", "0.00", "5.00")], new Map([["x", { shipping: 6_00, giftCards: 0 }]])))).toMatch(/doesn't fit/);
		expect(not(readShopifyPayout(payout(), [tx("x", "CHARGE", "1.00", "0.00", "1.00", "not a date")]))).toMatch(/Bad timestamp/);
		expect(not(readShopifyPayout(payout({ issuedAt: "nope" }), []))).toMatch(/Bad timestamp/);
	});

	it("passes unknown transaction types through, so the mapping blocks them instead of guessing", () => {
		const r = readShopifyPayout(payout({ net: gbp("-4.00"), transactionType: "WITHDRAWAL" }), [tx("x", "SHIPPING_LABEL", "-4.00", "0.00", "-4.00")]);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.settlement.lines).toEqual([{ code: "other:SHIPPING_LABEL", amount: -4_00 }]);
		const built = buildDocument(r.settlement, DEMO_MAPPING);
		expect(built.ok).toBe(false);
		if (!built.ok) expect(built.problems.join(" ")).toMatch(/No mapping for: "other:SHIPPING_LABEL"/);
	});
});
