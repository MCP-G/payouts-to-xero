import { describe, expect, it } from "vitest";
import { buildOrderInvoice, exclusiveLine, type InvoiceRules, type Order } from "../core";

// Made-up trade invoices. The expected totals were worked out separately (Python, Decimal, round half up
// per line), not by this code. Rounding each line, then adding up, is how Xero totals a tax-exclusive invoice.
const RULES: InvoiceRules = { salesAccount: "D-SALES", shippingAccount: "D-SHIP", taxType: "OUTPUT2" };
const ten = (description: string, quantity: number, unitPrice: number) => ({ description, quantity, unitPrice, discountPercent: 10 });

// A: 10% off every line, including a line that lands exactly on a half penny (112.5p).
const invoiceA: Order = {
	orderName: "TEST-A",
	customer: "Trade customer A",
	date: "2027-01-10",
	dueDate: "2027-02-28",
	currency: "GBP",
	references: ["PO-1001"],
	expectedTotal: 169_42,
	lines: [ten("Widget, pack of 3", 3, 12_34), ten("Gadget", 1, 9_99), ten("Sprocket, pack of 4", 4, 27_15), ten("Washer", 1, 1_25)],
};
// B: no discount, large quantities.
const invoiceB: Order = {
	orderName: "TEST-B",
	customer: "Trade customer B",
	date: "2027-01-08",
	dueDate: "2027-02-08",
	currency: "GBP",
	references: ["PO-2002"],
	expectedTotal: 6597_90,
	lines: [
		{ description: "Crate", quantity: 150, unitPrice: 19_99 },
		{ description: "Pallet", quantity: 75, unitPrice: 33_33 },
	],
};

describe("trade invoices", () => {
	it("rounds each line half away from zero", () => {
		expect(exclusiveLine(3, 12_34, 10, 20)).toEqual({ net: 33_32, vat: 6_66 }); // 3331.8 -> 3332
		expect(exclusiveLine(1, 1_25, 10, 20)).toEqual({ net: 1_13, vat: 23 }); // 112.5 -> 113, VAT 22.6 -> 23
		expect(exclusiveLine(1, 1000, 12.5, 20)).toEqual({ net: 875, vat: 175 });
	});

	it("builds invoice A to the penny (10% discount on every line)", () => {
		const r = buildOrderInvoice(invoiceA, RULES);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.invoice).toMatchObject({ net: 141_18, vatTotal: 28_24, total: 169_42, status: "DRAFT", lineAmountTypes: "Exclusive", reference: "PO-1001" });
		expect(r.invoice.lines.every((l) => l.account === "D-SALES" && l.taxType === "OUTPUT2")).toBe(true);
	});

	it("builds invoice B to the penny (large quantities)", () => {
		const r = buildOrderInvoice(invoiceB, RULES);
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.invoice).toMatchObject({ net: 5498_25, vatTotal: 1099_65, total: 6597_90 });
	});

	it("refuses when the shop's total and Xero's would differ by even a penny", () => {
		const r = buildOrderInvoice({ ...invoiceA, expectedTotal: 169_43 }, RULES);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.problems[0]).toMatch(/off by £-0\.01/);
	});

	it("adds delivery on its own line and account", () => {
		const r = buildOrderInvoice({ ...invoiceB, shipping: { description: "Pallet delivery", amount: 45_00 }, expectedTotal: 6597_90 + 54_00 }, RULES);
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.invoice.lines.at(-1)).toMatchObject({ account: "D-SHIP", net: 45_00, vat: 9_00 });
	});

	it("refuses bad input rather than guessing", () => {
		const bad = (o: Partial<Order>) => {
			const r = buildOrderInvoice({ ...invoiceB, ...o }, RULES);
			return r.ok ? "" : r.problems.join(" ");
		};
		expect(bad({ dueDate: "" })).toMatch(/payment terms/);
		expect(bad({ lines: [] })).toMatch(/no lines/);
		expect(bad({ lines: [{ description: "x", quantity: 1.5, unitPrice: 100 }] })).toMatch(/whole number/);
		expect(bad({ lines: [{ description: "x", quantity: 1, unitPrice: 10.5 }] })).toMatch(/whole pence/);
		expect(bad({ lines: [{ description: "x", quantity: 1, unitPrice: 100, discountPercent: 12.25 }] })).toMatch(/one decimal place/);
		expect(bad({ shipping: { description: "x", amount: -500 } })).toMatch(/negative/);
		for (const d of [0.3, 1.1, 4.3, 12.5]) {
			expect(bad({ lines: [{ description: "x", quantity: 1, unitPrice: 100, discountPercent: d }] })).not.toMatch(/one decimal place/);
		}
	});

	it("joins the references with a slash and leaves out empty ones", () => {
		const r = buildOrderInvoice({ ...invoiceB, references: ["", "ORDER-77"] }, RULES);
		if (r.ok) expect(r.invoice.reference).toBe("ORDER-77");
		const r2 = buildOrderInvoice({ ...invoiceB, references: ["PO-9", "ORDER-77"] }, RULES);
		if (r2.ok) expect(r2.invoice.reference).toBe("PO-9 / ORDER-77");
	});
});
