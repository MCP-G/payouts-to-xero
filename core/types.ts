// The one shape every channel reader produces, and every rule the poster needs.
// Nothing here is specific to one business: keep it that way.

/** One kind of money movement inside a payout, already summed by the channel reader. */
export interface SettlementLine {
	/** The channel's own name for this kind of line, e.g. "Commission (Order ItemFees)". The mapping is keyed on it. */
	code: string;
	/** Signed pence, as it affects the payout: sales are positive, fees and refunds negative. */
	amount: number;
}

/** One payout (Shopify, eBay) or settlement (Amazon): money that lands in the bank as one deposit. */
export interface Settlement {
	channel: string;
	/** The channel's payout or settlement ID. Together with channel, it must never be posted twice. */
	id: string;
	currency: string;
	periodStart: string; // YYYY-MM-DD
	periodEnd: string; // YYYY-MM-DD
	depositDate: string; // YYYY-MM-DD
	/** Signed pence that reached (or left) the bank. Must equal the sum of the lines. */
	deposit: number;
	lines: SettlementLine[];
}

/** Xero tax types, with their rate. */
export const TAX_RATES = {
	OUTPUT2: 20, // 20% VAT on income
	INPUT2: 20, // 20% VAT on expenses
	RROUTPUT: 5, // 5% on income
	ZERORATEDOUTPUT: 0,
	ZERORATEDINPUT: 0,
	EXEMPTOUTPUT: 0,
	EXEMPTINPUT: 0,
	NONE: 0, // no VAT
} as const;
export type TaxType = keyof typeof TAX_RATES;

export interface MappingRule {
	account: string; // Xero account code
	taxType: TaxType;
	/** Line description on the Xero document, followed by the code. */
	label: string;
	/** "seen": copied from what is already posted (e.g. A2X). "proposed": a suggestion. "unclear": evidence conflicts. */
	confidence: "seen" | "proposed" | "unclear";
	/** Why: where the rule came from. */
	note?: string;
}

export interface ChannelMapping {
	/** Xero contact the payout is posted against (one per channel, never a shopper). */
	contact: string;
	currency: string;
	rules: Record<string, MappingRule>;
}

export interface Mapping {
	/** "draft" until the owner approves it. Live posting refuses a draft mapping. */
	status: "draft" | "approved";
	approvedBy: string | null;
	/** Date the accountant checked the mapping. Auto-approve refuses to run without it. */
	accountantCheckedOn: string | null;
	/** Account codes that must exist in Xero before the mapping can be approved. */
	accountsToCreate: string[];
	channels: Record<string, ChannelMapping>;
}

export interface XeroLine {
	description: string;
	account: string;
	taxType: TaxType;
	/** Tax-inclusive pence, signed as on the document. */
	amount: number;
	net: number;
	vat: number;
}

/** A Xero sales invoice (deposit >= 0) or credit note (deposit < 0), tax-inclusive. */
export interface XeroDocument {
	type: "ACCREC" | "ACCRECCREDIT";
	status: "DRAFT" | "AUTHORISED";
	contact: string;
	date: string;
	reference: string;
	currency: string;
	lineAmountTypes: "Inclusive";
	lines: XeroLine[];
	total: number;
	vatTotal: number;
}
