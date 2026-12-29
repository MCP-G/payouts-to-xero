import { describe, expect, it } from "vitest";
import { buildDocument } from "../core";
import { DEMO_MAPPING } from "../examples/uk-demo/mapping";
import { readEbayPayout, type EbayOrderForSplit, type EbayPayout, type EbayTransaction } from "../readers/ebay";
import { FINANCES, FULFILLMENT, listSucceededPayouts, loadEbayPayout, type EbayGet } from "../readers/ebay-fetch";

// Made up, in the shapes of eBay's OpenAPI specs. Two sales (one with postage, one with a postage discount),
// a refund and a postage label.
const gbp = (value: string) => ({ value, currency: "GBP" });
const payout = (over: Partial<EbayPayout> = {}): EbayPayout => ({
	payoutId: "6000123",
	payoutStatus: "SUCCEEDED",
	payoutDate: "2027-01-20T09:00:00.000Z",
	amount: gbp("47.26"),
	...over,
});
const sale = (id: string, orderId: string, paid: string, fees: string, amount: string): EbayTransaction => ({
	transactionId: id,
	transactionType: "SALE",
	bookingEntry: "CREDIT",
	transactionDate: "2027-01-15T12:00:00.000Z",
	amount: gbp(amount),
	orderId,
	totalFeeBasisAmount: gbp(paid),
	totalFeeAmount: gbp(fees),
	eBayCollectedTaxAmount: gbp("0.0"),
});
const txs = (): EbayTransaction[] => [
	sale("t1", "01-1111-1111", "34.99", "4.61", "30.38"),
	sale("t2", "02-2222-2222", "24.50", "3.12", "21.38"),
	{ transactionId: "t3", transactionType: "REFUND", bookingEntry: "DEBIT", transactionDate: "2027-01-17T12:00:00.000Z", amount: gbp("2.50"), orderId: "02-2222-2222", totalFeeAmount: gbp("0.0") },
	{ transactionId: "t4", transactionType: "SHIPPING_LABEL", bookingEntry: "DEBIT", transactionDate: "2027-01-16T12:00:00.000Z", amount: gbp("2.00") },
];
const orders = () =>
	new Map<string, EbayOrderForSplit>([
		["01-1111-1111", { orderId: "01-1111-1111", pricingSummary: { deliveryCost: gbp("4.99") } }],
		["02-2222-2222", { orderId: "02-2222-2222", pricingSummary: { deliveryCost: gbp("3.50"), deliveryDiscount: gbp("-3.50") } }],
	]);
const by = (lines: { code: string; amount: number }[], code: string) => lines.filter((l) => l.code === code).reduce((t, l) => t + l.amount, 0);

describe("eBay reader", () => {
	it("splits sales into item, postage and fees, and balances to the deposit", () => {
		const r = readEbayPayout(payout(), txs(), orders());
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const s = r.settlement;
		expect(s).toMatchObject({ channel: "ebay", id: "6000123", periodStart: "2027-01-15", periodEnd: "2027-01-17", depositDate: "2027-01-20", deposit: 47_26 });
		expect(by(s.lines, "SALE:item")).toBe(30_00 + 24_50); // 34.99 - 4.99 postage; free postage on the second
		expect(by(s.lines, "SALE:postage")).toBe(4_99);
		expect(by(s.lines, "SALE:fees")).toBe(-(4_61 + 3_12));
		expect(by(s.lines, "REFUND")).toBe(-2_50);
		expect(by(s.lines, "SHIPPING_LABEL")).toBe(-2_00);
		expect(s.lines.reduce((t, l) => t + l.amount, 0)).toBe(s.deposit);
		const built = buildDocument(s, DEMO_MAPPING);
		expect(built.ok).toBe(true); // every code has a rule (some still "unclear", so live is blocked)
	});

	it("checks every sale's sum instead of assuming it", () => {
		const bad = txs();
		bad[0] = sale("t1", "01-1111-1111", "34.99", "4.61", "30.00");
		const r = readEbayPayout(payout(), bad, orders());
		expect(r.ok ? "" : r.problems.join(" ")).toMatch(/less fees, isn't what eBay credited/);
	});

	it("blocks what isn't settled yet: eBay-collected tax, fee credits on refunds, missing orders", () => {
		const t = txs();
		const msg = (list: EbayTransaction[], o = orders()) => {
			const r = readEbayPayout(payout(), list, o);
			return r.ok ? "" : r.problems.join(" ");
		};
		expect(msg([{ ...t[0], eBayCollectedTaxAmount: gbp("5.83") }])).toMatch(/eBay collected tax/);
		expect(msg([{ ...t[2], totalFeeAmount: gbp("-0.30") }])).toMatch(/fee credit/);
		expect(msg([t[0]], new Map())).toMatch(/order wasn't found/);
		expect(msg([{ ...t[0], bookingEntry: "PENDING" }])).toMatch(/unknown booking entry/);
		expect(msg([{ ...t[0], amount: { value: "30.38", currency: "EUR" } }])).toMatch(/not in GBP/);
		expect(msg([{ ...t[0], amount: { value: "30.38", currency: "GBP", convertedFromCurrency: "USD" } }])).toMatch(/not in GBP/);
	});

	it("blocks unpaid payouts and books an express payout fee on its own line", () => {
		const unpaid = readEbayPayout(payout({ payoutStatus: "RETRYABLE_FAILED" }), [], new Map());
		expect(unpaid.ok ? "" : unpaid.problems.join(" ")).toMatch(/not SUCCEEDED/);
		const express = readEbayPayout(payout({ amount: gbp("46.26"), totalFee: gbp("1.00"), totalAmount: gbp("47.26") }), txs(), orders());
		expect(express.ok).toBe(true);
		if (express.ok) {
			expect(by(express.settlement.lines, "PAYOUT:express_fee")).toBe(-1_00);
			expect(express.settlement.lines.reduce((t, l) => t + l.amount, 0)).toBe(46_26);
		}
		const wrong = readEbayPayout(payout({ amount: gbp("46.26"), totalFee: gbp("1.00"), totalAmount: gbp("50.00") }), txs(), orders());
		expect(wrong.ok ? "" : wrong.problems.join(" ")).toMatch(/total isn't its amount plus its fee/);
	});

	it("passes unknown types through so the mapping blocks them", () => {
		const r = readEbayPayout(payout({ amount: gbp("1.00") }), [{ transactionId: "x", transactionType: "LOAN_REPAYMENT", bookingEntry: "CREDIT", transactionDate: "2027-01-15T12:00:00.000Z", amount: gbp("1.00") }]);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const built = buildDocument(r.settlement, DEMO_MAPPING);
		expect(built.ok ? "" : built.problems.join(" ")).toMatch(/No mapping for: "LOAN_REPAYMENT"/);
	});
});

describe("eBay fetcher", () => {
	function fakeEbay() {
		const calls: string[] = [];
		const get: EbayGet = async (url) => {
			const [path, qs = ""] = url.split("?");
			const q = new Map(qs.split("&").filter(Boolean).map((kv) => kv.split("=").map(decodeURIComponent) as [string, string]));
			calls.push(path + (q.has("offset") ? `@${q.get("offset")}` : ""));
			if (path.endsWith("/payout")) {
				expect(q.get("filter")).toBe("payoutDate:[2027-01-12T00:00:00.000Z..2027-01-21T06:00:00.000Z],payoutStatus:{SUCCEEDED}");
				return { payouts: [payout()], total: 1 };
			}
			if (path.endsWith("/transaction")) {
				expect(q.get("filter")).toBe("payoutId:{6000123}");
				expect(q.get("limit")).toBe("1000");
				const offset = Number(q.get("offset"));
				return { transactions: offset === 0 ? txs().slice(0, 2) : txs().slice(2), total: 4 };
			}
			const id = path.split("/").pop()!;
			const o = orders().get(id);
			if (!o) throw new Error("404");
			return o;
		};
		return { get, calls };
	}

	it("lists payouts, pages transactions by offset, fetches each sale's order once", async () => {
		const { get, calls } = fakeEbay();
		const [p] = await listSucceededPayouts(get, "2027-01-12", new Date("2027-01-21T06:00:00Z"));
		const r = await loadEbayPayout(get, p);
		expect(r.ok).toBe(true);
		expect(calls).toEqual([
			`${FINANCES}/payout@0`,
			`${FINANCES}/transaction@0`,
			`${FINANCES}/transaction@2`,
			`${FULFILLMENT}/order/01-1111-1111`,
			`${FULFILLMENT}/order/02-2222-2222`,
		]);
	});

	it("blocks the payout if an order can't be fetched", async () => {
		const { get } = fakeEbay();
		const r = await loadEbayPayout(get, payout());
		expect(r.ok).toBe(true);
		const failing: EbayGet = async (url) => (url.includes("/order/") ? Promise.reject(new Error("eBay said 404")) : get(url));
		const r2 = await loadEbayPayout(failing, payout());
		expect(r2.ok ? "" : r2.problems.join(" ")).toMatch(/Order 01-1111-1111: eBay said 404/);
	});

	it("refuses an answer with no total rather than dropping later pages", async () => {
		const get: EbayGet = async () => ({ transactions: txs() });
		await expect(loadEbayPayout(get, payout())).rejects.toThrow(/no total/);
	});

	it("refuses odd ids rather than putting them in a URL", async () => {
		const { get } = fakeEbay();
		await expect(loadEbayPayout(get, payout({ payoutId: "1/../x" }))).rejects.toThrow(/Bad payout id/);
	});
});
