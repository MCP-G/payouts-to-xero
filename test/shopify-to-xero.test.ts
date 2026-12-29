import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDocument, createXeroPoster, D1Ledger, PostedButWrong, runSettlements, toXeroPayload, type D1Like, type FetchLike, type Mapping } from "../core";
import { DEMO_MAPPING } from "../examples/uk-demo/mapping";
import { loadShopifyPayout, setRefundShippingVerified, splitFromOrder, type FetchedTransaction, type Gql, type OrderForSplit } from "../readers/shopify-fetch";
import type { ShopifyPayout } from "../readers/shopify";

// ---------- fixtures (made up; shapes copied from real Admin API answers, 15/12/2026) ----------
const m = (amount: string) => ({ shopMoney: { amount } });
const gbp = (amount: string) => ({ amount, currencyCode: "GBP" });

/** A retail order: prices include VAT. £40 of goods, £4.99 delivery, a £20 gift card; paid by card. */
const retail: OrderForSplit = {
	id: "gid://shopify/Order/1",
	name: "RETAIL-TEST-1",
	taxesIncluded: true,
	shippingLines: { nodes: [{ discountedPriceSet: m("4.99"), taxLines: [{ priceSet: m("0.83") }] }] },
	lineItems: {
		pageInfo: { hasNextPage: false },
		nodes: [
			{ isGiftCard: false, discountedTotalSet: m("40.0"), taxLines: [{ priceSet: m("6.67") }] },
			{ isGiftCard: true, discountedTotalSet: m("20.0"), taxLines: [] },
		],
	},
	transactions: [{ id: "gid://shopify/OrderTransaction/501", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: m("64.99") }],
	refunds: [
		{
			id: "gid://shopify/Refund/9",
			transactions: { nodes: [{ id: "gid://shopify/OrderTransaction/502", kind: "REFUND", status: "SUCCESS", gateway: "shopify_payments", amountSet: m("14.99") }] },
			refundShippingLines: { nodes: [{ subtotalAmountSet: m("4.99"), taxAmountSet: m("0.83") }] },
			refundLineItems: { pageInfo: { hasNextPage: false }, nodes: [{ lineItem: { isGiftCard: false }, subtotalSet: m("10.0"), totalTaxSet: m("1.67") }] },
		},
	],
};

/** A trade order (prices exclude VAT): £598.80 + £119.76 VAT, £50 + £10 VAT delivery. */
const trade: OrderForSplit = {
	id: "gid://shopify/Order/2",
	name: "TRADE-TEST-2",
	taxesIncluded: false,
	shippingLines: { nodes: [{ discountedPriceSet: m("50.0"), taxLines: [{ priceSet: m("10.0") }] }] },
	lineItems: { pageInfo: { hasNextPage: false }, nodes: [{ isGiftCard: false, discountedTotalSet: m("598.8"), taxLines: [{ priceSet: m("119.76") }] }] },
	transactions: [{ id: "gid://shopify/OrderTransaction/601", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: m("778.56") }],
	refunds: [],
};

const tx = (id: string, type: string, amount: string, fee: string, net: string, orderId: string | null, sourceId: string | null): FetchedTransaction => ({
	id,
	type,
	test: false,
	transactionDate: "2027-01-14T11:00:00Z",
	amount: gbp(amount),
	fee: gbp(fee),
	net: gbp(net),
	sourceOrderTransactionId: sourceId,
	associatedOrder: orderId ? { id: orderId, name: "x" } : null,
});

const payout: ShopifyPayout = {
	id: "gid://shopify/ShopifyPaymentsPayout/77",
	legacyResourceId: "77",
	issuedAt: "2027-01-15T09:00:00Z",
	status: "PAID",
	transactionType: "DEPOSIT",
	net: gbp("810.53"), // 64.99-1.27 + 778.56-16.76 - 14.99
};
const payoutTxs = [
	tx("bt1", "CHARGE", "64.99", "1.27", "63.72", retail.id, "501"),
	tx("bt2", "CHARGE", "778.56", "16.76", "761.80", trade.id, "601"),
	tx("bt3", "REFUND", "-14.99", "0.00", "-14.99", retail.id, "502"),
	tx("bt4", "TRANSFER", "-810.53", "0.00", "-810.53", null, null),
];

/** Replays Shopify: two pages of transactions, then orders by id. Counts calls. */
function fakeShopify(orders: OrderForSplit[] = [retail, trade]) {
	const calls: string[] = [];
	const gql: Gql = async (query, vars) => {
		if (query.includes("balanceTransactions")) {
			calls.push(`txs:${vars.query}:${vars.after ?? "start"}`);
			const first = !vars.after;
			return {
				shopifyPaymentsAccount: {
					balanceTransactions: {
						nodes: first ? payoutTxs.slice(0, 2) : payoutTxs.slice(2),
						pageInfo: { hasNextPage: first, endCursor: first ? "c1" : null },
					},
				},
			};
		}
		if (query.includes("order(id:")) {
			calls.push(`order:${vars.id}`);
			return { order: orders.find((o) => o.id === vars.id) ?? null };
		}
		throw new Error("unexpected query");
	};
	return { gql, calls };
}

// ---------- splitting ----------
describe("splitting a charge or refund by its order", () => {
	it("retail (VAT included): shipping and gift cards as charged", () => {
		expect(splitFromOrder(retail, payoutTxs[0])).toEqual({ split: { shipping: 4_99, giftCards: 20_00 } });
	});
	it("matches the order transaction whether Shopify gives a number or a gid", () => {
		const asGid = { ...payoutTxs[0], sourceOrderTransactionId: "gid://shopify/OrderTransaction/501" };
		expect(splitFromOrder(retail, asGid)).toEqual({ split: { shipping: 4_99, giftCards: 20_00 } });
	});
	it("trade (VAT excluded): adds the VAT back on", () => {
		expect(splitFromOrder(trade, payoutTxs[1])).toEqual({ split: { shipping: 60_00, giftCards: 0 } });
	});
	it("refunds that include delivery go to a person until the first one is checked", () => {
		expect(splitFromOrder(retail, payoutTxs[2])).toMatchObject({ problem: expect.stringMatching(/includes delivery/) });
		const noDelivery = { ...retail, refunds: [{ ...retail.refunds[0], refundShippingLines: { nodes: [] } }] };
		expect(splitFromOrder(noDelivery, payoutTxs[2])).toEqual({ split: { shipping: 0, giftCards: 0 } });
	});
	it("refunds (once verified): the refund's own shipping, signed negative", () => {
		setRefundShippingVerified(true);
		const r = splitFromOrder(retail, payoutTxs[2]);
		setRefundShippingVerified(false);
		expect(r).toEqual({ split: { shipping: -4_99, giftCards: 0 } });
		expect(Object.is((r as { split: { giftCards: number } }).split.giftCards, -0)).toBe(false);
	});
	it("blocks part payments (e.g. part gift card), mismatched amounts and huge orders", () => {
		const partPaid = { ...retail, transactions: [...retail.transactions, { id: "gid://shopify/OrderTransaction/503", kind: "SALE", status: "SUCCESS", gateway: "gift_card", amountSet: m("5.00") }] };
		expect(splitFromOrder(partPaid, payoutTxs[0])).toMatchObject({ problem: expect.stringMatching(/more than one part/) });
		expect(splitFromOrder(retail, { ...payoutTxs[0], amount: gbp("60.00") })).toMatchObject({ problem: expect.stringMatching(/doesn't match/) });
		expect(splitFromOrder(retail, { ...payoutTxs[0], sourceOrderTransactionId: "999" })).toMatchObject({ problem: expect.stringMatching(/isn't on the order/) });
		const huge = { ...retail, lineItems: { ...retail.lineItems, pageInfo: { hasNextPage: true } } };
		expect(splitFromOrder(huge, payoutTxs[0])).toMatchObject({ problem: expect.stringMatching(/too large/) });
		const manyShipping = { ...retail, shippingLines: { ...retail.shippingLines, pageInfo: { hasNextPage: true } } };
		expect(splitFromOrder(manyShipping, payoutTxs[0])).toMatchObject({ problem: expect.stringMatching(/too large/) });
		const manyRefunds = { ...retail, refunds: Array.from({ length: 50 }, () => retail.refunds[0]) };
		expect(splitFromOrder(manyRefunds, payoutTxs[2])).toMatchObject({ problem: expect.stringMatching(/too large/) });
	});
});

// ---------- fetching ----------
describe("loading a payout from Shopify", () => {
	beforeEach(() => setRefundShippingVerified(true));
	afterEach(() => setRefundShippingVerified(false));
	it("pages through transactions, fetches each order once, and balances", async () => {
		const { gql, calls } = fakeShopify();
		const r = await loadShopifyPayout(gql, payout);
		expect(r.ok).toBe(true);
		expect(calls).toEqual(["txs:payments_transfer_id:77:start", "txs:payments_transfer_id:77:c1", `order:${retail.id}`, `order:${trade.id}`]);
		if (!r.ok) return;
		const by = (code: string) => r.settlement.lines.filter((l) => l.code === code).reduce((t, l) => t + l.amount, 0);
		expect(by("charge:shipping")).toBe(4_99 + 60_00);
		expect(by("gift_card:sold")).toBe(20_00);
		expect(by("refund:shipping")).toBe(-4_99);
		expect(by("refund:products")).toBe(-10_00);
		expect(r.settlement.lines.reduce((t, l) => t + l.amount, 0)).toBe(81053);
	});
	it("blocks the payout if an order is missing", async () => {
		const { gql } = fakeShopify([retail]);
		const r = await loadShopifyPayout(gql, payout);
		expect(r).toMatchObject({ ok: false, problems: [`Order ${trade.id} not found.`] });
	});
});

// ---------- Xero ----------
const approved: Mapping = {
	...DEMO_MAPPING,
	status: "approved",
	approvedBy: "test",
	accountsToCreate: [],
	channels: {
		shopify: {
			...DEMO_MAPPING.channels.shopify,
			rules: Object.fromEntries(Object.entries(DEMO_MAPPING.channels.shopify.rules).filter(([, r]) => r.confidence !== "unclear")),
		},
	},
};

function fakeXero(answer: (body: any) => { ok: boolean; status: number; body: unknown }, existing: unknown[] = []) {
	const sent: { url: string; headers: Record<string, string>; body: any }[] = [];
	const fetch: FetchLike = async (url, init) => {
		if (init.method === "GET") {
			const key = url.includes("/CreditNotes") ? "CreditNotes" : "Invoices";
			return { ok: true, status: 200, json: async () => ({ [key]: existing }) };
		}
		const body = JSON.parse(init.body!);
		sent.push({ url, headers: init.headers, body });
		const a = answer(body);
		return { ok: a.ok, status: a.status, json: async () => a.body };
	};
	return { fetch, sent };
}
/** Xero echoing our totals back, as it does when its rounding matches ours. */
const echo = (body: any) => {
	const doc = (body.Invoices ?? body.CreditNotes)[0];
	const total = doc.LineItems.reduce((t: number, l: any) => t + Math.round(l.LineAmount * 100), 0);
	const vat = doc.LineItems.reduce((t: number, l: any) => t + (l.TaxType === "OUTPUT2" ? Math.round(l.LineAmount * 100) - Math.round((l.LineAmount * 100) / 1.2) : 0), 0);
	const key = body.Invoices ? "Invoices" : "CreditNotes";
	return { ok: true, status: 200, body: { [key]: [{ [key === "Invoices" ? "InvoiceID" : "CreditNoteID"]: "xero-1", Total: (total / 100).toFixed(2), TotalTax: (vat / 100).toFixed(2) }] } };
};

class FakeD1 implements D1Like {
	rows = new Map<string, { status: string; at: string; xero_id: string | null }>();
	prepare(sql: string) {
		return {
			bind: (...v: any[]) => ({
				first: async <T>() => (this.rows.has(v[0]) ? (this.rows.get(v[0]) as T) : null),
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

describe("Xero poster", () => {
	beforeEach(() => setRefundShippingVerified(true));
	afterEach(() => setRefundShippingVerified(false));
	it("builds Xero's request: drafts, tax inclusive, decimal pounds, credit notes to their own endpoint", () => {
		const built = buildDocument({ channel: "shopify", id: "1", currency: "GBP", periodStart: "2027-01-01", periodEnd: "2027-01-02", depositDate: "2027-01-03", deposit: -5_00, lines: [{ code: "refund:products", amount: -5_00 }] }, approved);
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		const payload = toXeroPayload(built.doc);
		expect(payload).toHaveProperty("CreditNotes");
		expect((payload as any).CreditNotes[0]).toMatchObject({ Type: "ACCRECCREDIT", Status: "DRAFT", LineAmountTypes: "Inclusive", Contact: { Name: "Shopify" }, LineItems: [{ LineAmount: 5, AccountCode: "D-SALES", TaxType: "OUTPUT2" }] });
	});

	it("a credit note with fees keeps the fee lines' own sign (as A2X posts fees on its invoices)", () => {
		// Refunds bigger than sales: the deposit is negative, so the document is a credit note with flipped signs.
		const built = buildDocument({ channel: "shopify", id: "8", currency: "GBP", periodStart: "2027-01-01", periodEnd: "2027-01-02", depositDate: "2027-01-03", deposit: -9_50, lines: [{ code: "refund:products", amount: -10_00 }, { code: "charge:fee", amount: 50 }] }, approved);
		if (!built.ok) throw new Error(built.problems.join(" "));
		const lines = (toXeroPayload(built.doc) as any).CreditNotes[0].LineItems.map((l: any) => l.LineAmount);
		expect([...lines].sort((a: number, b: number) => a - b)).toEqual([-0.5, 10]);
		expect(built.doc.total).toBe(9_50); // a positive credit note total, as Xero requires
	});

	it("refuses to call a mismatch a success: the payout stays pending for a person", async () => {
		const { fetch } = fakeXero(() => ({ ok: true, status: 200, body: { Invoices: [{ InvoiceID: "xero-9", Total: "1.00", TotalTax: "0.17" }] } }));
		const poster = createXeroPoster({ fetch, getAccessToken: async () => "t", tenantId: "tenant", idempotencyKey: () => "k" });
		const { gql } = fakeShopify();
		const r = await loadShopifyPayout(gql, payout);
		if (!r.ok) throw new Error("fixture");
		const ledger = new D1Ledger(new FakeD1());
		const out = await runSettlements([r.settlement], approved, ledger, { mode: "live", poster, now: () => "2027-01-16T07:00:00Z" });
		expect(out[0].result).toBe("blocked");
		expect(JSON.stringify(out[0])).toMatch(/xero-9 but its figures differ/);
		expect(await ledger.get("shopify:77")).toEqual({ status: "pending", at: "2027-01-16T07:00:00Z", xeroId: "xero-9" });
	});

	it("won't post if Xero already has a live document with the same reference", async () => {
		const { fetch, sent } = fakeXero(echo, [{ InvoiceID: "old-1", Status: "DRAFT" }]);
		const poster = createXeroPoster({ fetch, getAccessToken: async () => "t", tenantId: "tenant", idempotencyKey: () => "k" });
		const built = buildDocument({ channel: "shopify", id: "3", currency: "GBP", periodStart: "2027-01-01", periodEnd: "2027-01-02", depositDate: "2027-01-03", deposit: 1_00, lines: [{ code: "charge:products", amount: 1_00 }] }, approved);
		if (!built.ok) throw new Error("fixture");
		await expect(poster.create(built.doc)).rejects.toThrow(/already has SHOPIFY-3.*old-1/);
		expect(sent).toHaveLength(0);
		// A voided one doesn't count.
		const second = fakeXero(echo, [{ InvoiceID: "old-2", Status: "VOIDED" }]);
		const poster2 = createXeroPoster({ fetch: second.fetch, getAccessToken: async () => "t", tenantId: "tenant", idempotencyKey: () => "k" });
		await expect(poster2.create(built.doc)).resolves.toEqual({ id: "xero-1" });
	});

	it("refuses a reference with unexpected characters", async () => {
		const { fetch, sent } = fakeXero(echo);
		const poster = createXeroPoster({ fetch, getAccessToken: async () => "t", tenantId: "tenant", idempotencyKey: () => "k" });
		const built = buildDocument({ channel: "shopify", id: "5", currency: "GBP", periodStart: "2027-01-01", periodEnd: "2027-01-02", depositDate: "2027-01-03", deposit: 1_00, lines: [{ code: "charge:products", amount: 1_00 }] }, approved);
		if (!built.ok) throw new Error("fixture");
		await expect(poster.create({ ...built.doc, reference: 'X" OR 1==1' })).rejects.toThrow(/Unexpected characters/);
		expect(sent).toHaveLength(0);
	});

	it("a ledger failure while recording a bad draft doesn't stop the batch or lose the reason", async () => {
		const ledger = new D1Ledger(new FakeD1());
		ledger.put = async () => {
			throw new Error("D1 down");
		};
		const poster = { create: async () => { throw new PostedButWrong("figures differ", "xero-7"); } };
		const s = (id: string) => ({ channel: "shopify", id, currency: "GBP", periodStart: "2027-01-01", periodEnd: "2027-01-02", depositDate: "2027-01-03", deposit: 1_00, lines: [{ code: "charge:products", amount: 1_00 }] });
		const out = await runSettlements([s("a"), s("b")], approved, ledger, { mode: "live", poster, now: () => "now" });
		expect(out.map((o) => o.result)).toEqual(["blocked", "blocked"]);
		expect(JSON.stringify(out[0])).toMatch(/figures differ.*couldn't record Xero id xero-7.*D1 down/);
	});

	it("a draft whose total can't be read is still recorded by its id", async () => {
		const { fetch } = fakeXero(() => ({ ok: true, status: 200, body: { Invoices: [{ InvoiceID: "xero-5", Total: "1.005", TotalTax: "0.17" }] } }));
		const poster = createXeroPoster({ fetch, getAccessToken: async () => "t", tenantId: "tenant", idempotencyKey: () => "k" });
		const built = buildDocument({ channel: "shopify", id: "6", currency: "GBP", periodStart: "2027-01-01", periodEnd: "2027-01-02", depositDate: "2027-01-03", deposit: 1_00, lines: [{ code: "charge:products", amount: 1_00 }] }, approved);
		if (!built.ok) throw new Error("fixture");
		const err = await poster.create(built.doc).catch((e) => e);
		expect(err).toBeInstanceOf(PostedButWrong);
		expect(err).toMatchObject({ xeroId: "xero-5" });
	});

	it("refuses an idempotency key Xero wouldn't accept", async () => {
		const { fetch, sent } = fakeXero(echo);
		const poster = createXeroPoster({ fetch, getAccessToken: async () => "t", tenantId: "tenant", idempotencyKey: () => "k".repeat(129) });
		const built = buildDocument({ channel: "shopify", id: "7", currency: "GBP", periodStart: "2027-01-01", periodEnd: "2027-01-02", depositDate: "2027-01-03", deposit: 1_00, lines: [{ code: "charge:products", amount: 1_00 }] }, approved);
		if (!built.ok) throw new Error("fixture");
		await expect(poster.create(built.doc)).rejects.toThrow(/1-128/);
		expect(sent).toHaveLength(0);
	});

	it("keeps Xero's error messages short", async () => {
		const { fetch } = fakeXero(() => ({ ok: false, status: 400, body: { Message: "x".repeat(1000) } }));
		const poster = createXeroPoster({ fetch, getAccessToken: async () => "t", tenantId: "tenant", idempotencyKey: () => "k" });
		const built = buildDocument({ channel: "shopify", id: "4", currency: "GBP", periodStart: "2027-01-01", periodEnd: "2027-01-02", depositDate: "2027-01-03", deposit: 1_00, lines: [{ code: "charge:products", amount: 1_00 }] }, approved);
		if (!built.ok) throw new Error("fixture");
		const err = await poster.create(built.doc).catch((e: Error) => e);
		expect((err as Error).message.length).toBeLessThan(300);
	});

	it("passes on Xero's own error message", async () => {
		const { fetch } = fakeXero(() => ({ ok: false, status: 400, body: { Message: "A validation exception occurred", Elements: [{ ValidationErrors: [{ Message: "Account code 'TEST-SHOPFEES' is not a valid code" }] }] } }));
		const poster = createXeroPoster({ fetch, getAccessToken: async () => "t", tenantId: "tenant", idempotencyKey: () => "k" });
		const built = buildDocument({ channel: "shopify", id: "2", currency: "GBP", periodStart: "2027-01-01", periodEnd: "2027-01-02", depositDate: "2027-01-03", deposit: 1_00, lines: [{ code: "charge:products", amount: 1_00 }] }, approved);
		if (!built.ok) throw new Error("fixture");
		await expect(poster.create(built.doc)).rejects.toThrow(/HTTP 400.*not a valid code/);
	});
});

// ---------- the whole way through ----------
describe("Shopify payout to Xero draft, end to end", () => {
	beforeEach(() => setRefundShippingVerified(true));
	afterEach(() => setRefundShippingVerified(false));
	it("dry run with the demo (draft) mapping posts nothing and shows what it would post", async () => {
		const { gql } = fakeShopify();
		const r = await loadShopifyPayout(gql, payout);
		if (!r.ok) throw new Error(r.problems.join(" "));
		const out = await runSettlements([r.settlement], DEMO_MAPPING, new D1Ledger(new FakeD1()), { mode: "dry-run", now: () => "now" });
		expect(out[0]).toMatchObject({ result: "would-post", doc: { status: "DRAFT", total: 810_53 } });
	});

	it("live with the demo mapping is refused while it is still a draft", async () => {
		const poster = { create: vi.fn() };
		await expect(runSettlements([], DEMO_MAPPING, new D1Ledger(new FakeD1()), { mode: "live", poster, now: () => "now" })).rejects.toThrow(/approved mapping/);
		expect(poster.create).not.toHaveBeenCalled();
	});

	it("live with an approved mapping: one draft in Xero, recorded once, never posted twice", async () => {
		const { fetch, sent } = fakeXero(echo);
		const poster = createXeroPoster({ fetch, getAccessToken: async () => "token-x", tenantId: "tenant-1", idempotencyKey: (d) => `payouts:${d.reference}` });
		const { gql } = fakeShopify();
		const r = await loadShopifyPayout(gql, payout);
		if (!r.ok) throw new Error(r.problems.join(" "));
		const ledger = new D1Ledger(new FakeD1());
		const opts = { mode: "live" as const, poster, now: () => "2027-01-16T07:00:00Z" };

		const first = await runSettlements([r.settlement], approved, ledger, opts);
		expect(first[0]).toMatchObject({ result: "posted", xeroId: "xero-1", doc: { status: "DRAFT" } });
		expect(sent).toHaveLength(1);
		expect(sent[0].url).toBe("https://api.xero.com/api.xro/2.0/Invoices");
		expect(sent[0].headers).toMatchObject({ Authorization: "Bearer token-x", "Xero-tenant-id": "tenant-1" });
		expect(sent[0].headers["Idempotency-Key"]).toMatch(/^payouts:SHOPIFY-77/);
		expect(sent[0].body.Invoices[0]).toMatchObject({ Status: "DRAFT", DueDate: "2027-01-15" });

		const again = await runSettlements([r.settlement], approved, ledger, opts);
		expect(again[0].result).toBe("skipped");
		expect(sent).toHaveLength(1);
		expect(await ledger.get("shopify:77")).toEqual({ status: "posted", at: "2027-01-16T07:00:00Z", xeroId: "xero-1" });
	});
});
