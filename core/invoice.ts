// Draft a Xero sales invoice for an order sold on account (trade): prices ex VAT, per-line discounts.
// Pure. It predicts Xero's figures exactly and refuses if they don't match the order's own total,
// so a rounding difference is caught before anything reaches Xero.

import { assertPence, divRoundHalfAway, formatPounds } from "./money";
import { TAX_RATES, type TaxType } from "./types";

export interface OrderLine {
	itemCode?: string; // Xero item code, if the item exists in Xero
	description: string;
	quantity: number; // whole units
	unitPrice: number; // pence, ex VAT
	discountPercent?: number; // 0-100, whole or one decimal place
}

export interface Order {
	/** The shop's own order name, e.g. SHOP-1003. With the channel, it must never be invoiced twice. */
	orderName: string;
	customer: string; // the business being invoiced (a company, never a consumer)
	date: string; // YYYY-MM-DD
	/** Comes from the customer's payment terms in the shop; never guessed. */
	dueDate: string;
	currency: string;
	/** Shown as the Xero reference, joined with " / ", e.g. the customer's PO and your own order number. */
	references: string[];
	lines: OrderLine[];
	shipping?: { description: string; amount: number }; // pence, ex VAT
	/** The order's total including VAT, as the shop calculated it. The invoice must match it exactly. */
	expectedTotal: number;
}

export interface InvoiceRules {
	salesAccount: string;
	shippingAccount: string;
	taxType: TaxType;
}

export interface XeroInvoiceLine {
	itemCode?: string;
	description: string;
	quantity: number;
	unitAmount: number; // pence ex VAT
	discountRate?: number;
	account: string;
	taxType: TaxType;
	net: number; // pence, after discount
	vat: number;
}

export interface XeroInvoice {
	type: "ACCREC";
	status: "DRAFT";
	contact: string;
	date: string;
	dueDate: string;
	reference: string;
	currency: string;
	lineAmountTypes: "Exclusive";
	lines: XeroInvoiceLine[];
	net: number;
	vatTotal: number;
	total: number;
}

export type InvoiceResult = { ok: true; invoice: XeroInvoice } | { ok: false; problems: string[] };

/** Xero, tax exclusive: line net = qty x price x (1 - discount), rounded half away from zero; VAT = net x rate, rounded the same way. */
export function exclusiveLine(quantity: number, unitPrice: number, discountPercent: number, ratePercent: number) {
	// Work in thousandths of a percent so a discount like 12.5% stays exact.
	const discountMilli = Math.round(discountPercent * 1000);
	const net = divRoundHalfAway(quantity * unitPrice * (100_000 - discountMilli), 100_000);
	const vat = divRoundHalfAway(net * ratePercent, 100);
	return { net, vat };
}

export function buildOrderInvoice(order: Order, rules: InvoiceRules): InvoiceResult {
	const problems: string[] = [];
	if (!order.orderName.trim()) problems.push("Order has no name.");
	if (!order.customer.trim()) problems.push("Order has no customer.");
	if (!order.dueDate) problems.push("Order has no due date: take it from the customer's payment terms.");
	if (order.lines.length === 0) problems.push("Order has no lines.");
	if (order.shipping) {
		try {
			assertPence(order.shipping.amount);
			if (order.shipping.amount < 0) problems.push("Delivery charge can't be negative.");
		} catch {
			problems.push("Delivery charge is not whole pence.");
		}
	}
	order.lines.forEach((l, i) => {
		const where = `Line ${i + 1} (${l.description})`;
		if (!Number.isInteger(l.quantity) || l.quantity <= 0) problems.push(`${where}: quantity must be a whole number above 0.`);
		try {
			assertPence(l.unitPrice);
		} catch {
			problems.push(`${where}: price is not whole pence.`);
		}
		const d = l.discountPercent ?? 0;
		// Every 0.0-100.0 value multiplies to an exact whole number today; the tolerance is belt and braces.
		const oneDecimal = Number.isFinite(d) && Math.abs(d * 10 - Math.round(d * 10)) < 1e-9;
		if (!oneDecimal || d < 0 || d > 100) problems.push(`${where}: discount must be 0-100% to one decimal place.`);
	});
	if (problems.length) return { ok: false, problems };

	const rate = TAX_RATES[rules.taxType];
	const lines: XeroInvoiceLine[] = order.lines.map((l) => {
		const { net, vat } = exclusiveLine(l.quantity, l.unitPrice, l.discountPercent ?? 0, rate);
		return {
			itemCode: l.itemCode,
			description: l.description,
			quantity: l.quantity,
			unitAmount: l.unitPrice,
			discountRate: l.discountPercent || undefined,
			account: rules.salesAccount,
			taxType: rules.taxType,
			net,
			vat,
		};
	});
	if (order.shipping && order.shipping.amount !== 0) {
		const { net, vat } = exclusiveLine(1, order.shipping.amount, 0, rate);
		lines.push({ description: order.shipping.description, quantity: 1, unitAmount: order.shipping.amount, account: rules.shippingAccount, taxType: rules.taxType, net, vat });
	}

	const net = lines.reduce((t, l) => t + l.net, 0);
	const vatTotal = lines.reduce((t, l) => t + l.vat, 0);
	const total = net + vatTotal;
	if (total !== order.expectedTotal) {
		return {
			ok: false,
			problems: [
				`Xero would total £${formatPounds(total)} but the order says £${formatPounds(order.expectedTotal)} ` +
					`(off by £${formatPounds(total - order.expectedTotal)}). Not drafted: check how the shop rounded the VAT.`,
			],
		};
	}

	return {
		ok: true,
		invoice: {
			type: "ACCREC",
			status: "DRAFT",
			contact: order.customer,
			date: order.date,
			dueDate: order.dueDate,
			reference: order.references.filter((r) => r.trim()).join(" / ") || order.orderName,
			currency: order.currency,
			lineAmountTypes: "Exclusive",
			lines,
			net,
			vatTotal,
			total,
		},
	};
}
