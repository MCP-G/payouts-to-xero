// Amazon reader: one settlement report (GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2) -> a Settlement. Pure.
//
// Facts used, from Amazon's SP-API docs ("Settlement Reports", read 15/12/2026):
//  - Tab-delimited, with these columns: settlement-id, settlement-start-date, settlement-end-date,
//    deposit-date, total-amount, currency, transaction-type, order-id, merchant-order-id, adjustment-id,
//    shipment-id, marketplace-name, amount-type, amount-description, amount, fulfillment-id, posted-date,
//    posted-date-time, order-item-code, merchant-order-item-id, merchant-adjustment-item-id, sku,
//    quantity-purchased, promotion-id.
//  - Every amount is in one "amount" column, typed by amount-type and amount-description.
//  - Amounts use local formats ("95,00" in the EU): anything but a plain 95.00 is refused here, because
//    the shared money parser drops commas and would read "95,00" as £9,500.
// Not yet confirmed from a real report: the date format and the summary row. The reader accepts only
// ISO dates (2027-01-12 or 2027-01-12T10:00:00+00:00) and blocks anything else for a person, rather than
// guessing day/month order.
//
// Line codes follow A2X's pattern, "<amount-description> (<transaction-type> <amount-type>)", written once
// when the two types are the same, e.g. "Commission (Order ItemFees)", "Subscription Fee (other-transaction)".
// A2X also adds tags the report doesn't carry ("Principal GB", "... MFV"); those lines won't match the
// mapping until a real report has been compared with an A2X invoice, so they block rather than guess.

import { parsePence } from "../core/money";
import type { Settlement, SettlementLine } from "../core/types";
import type { ReadResult } from "./shopify";

export const SETTLEMENT_COLUMNS = [
	"settlement-id", "settlement-start-date", "settlement-end-date", "deposit-date", "total-amount", "currency",
	"transaction-type", "order-id", "merchant-order-id", "adjustment-id", "shipment-id", "marketplace-name",
	"amount-type", "amount-description", "amount", "fulfillment-id", "posted-date", "posted-date-time",
	"order-item-code", "merchant-order-item-id", "merchant-adjustment-item-id", "sku", "quantity-purchased", "promotion-id",
] as const;
type Column = (typeof SETTLEMENT_COLUMNS)[number];
type Row = Record<Column, string>;

const money = (s: string): number => {
	if (!/^-?\d+(\.\d{1,2})?$/.test(s.trim())) throw new Error(`amount "${s}" isn't in the 1234.56 form.`);
	return parsePence(s);
};
const isoDay = (s: string): string => {
	const m = /^(\d{4}-\d{2}-\d{2})(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2}| UTC)?)?$/.exec(s.trim());
	if (!m) throw new Error(`date "${s}" isn't in a format confirmed yet.`);
	return m[1];
};
export const amazonCode = (r: Pick<Row, "transaction-type" | "amount-type" | "amount-description">): string => {
	const tt = r["transaction-type"].trim();
	const at = r["amount-type"].trim();
	const what = r["amount-description"].trim() || at;
	return `${what} (${at && at !== tt ? `${tt} ${at}` : tt})`;
};

export function parseSettlementFile(text: string): { rows: Row[] } | { problems: string[] } {
	const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
	if (lines.length === 0) return { problems: ["The settlement file is empty."] };
	const header = lines[0].split("\t").map((h) => h.trim());
	const missing = SETTLEMENT_COLUMNS.filter((c) => !header.includes(c));
	if (missing.length) return { problems: [`The settlement file is missing columns: ${missing.join(", ")}.`] };
	// Strict: a row with a different number of cells than the header is refused, not read with gaps.
	// (Amazon's flat files are plain tab-separated; a quoted tab would show up here as a wrong count.)
	const short = lines.slice(1).findIndex((l) => l.split("\t").length !== header.length);
	if (short >= 0) return { problems: [`Row ${short + 2} has a different number of columns than the header.`] };
	const rows = lines.slice(1).map((l) => {
		const cells = l.split("\t");
		return Object.fromEntries(SETTLEMENT_COLUMNS.map((c) => [c, (cells[header.indexOf(c)] ?? "").trim()])) as Row;
	});
	return { rows };
}

export function readAmazonSettlement(text: string): ReadResult {
	const parsed = parseSettlementFile(text);
	if ("problems" in parsed) return { ok: false, problems: parsed.problems };
	const problems: string[] = [];

	// The summary: the row(s) carrying total-amount. Exactly one, and every row must share its settlement id.
	const summaries = parsed.rows.filter((r) => r["total-amount"] !== "");
	if (summaries.length !== 1) return { ok: false, problems: [`Expected one summary row with a total, found ${summaries.length}.`] };
	const sum = summaries[0];
	if (sum.amount !== "" || sum["transaction-type"] !== "") problems.push("The summary row also carries a line: check this report's layout by hand.");
	const id = sum["settlement-id"];
	if (!/^\d+$/.test(id)) problems.push(`Settlement id "${id}" isn't a number.`);
	if (parsed.rows.some((r) => r["settlement-id"] !== id)) problems.push("The file mixes more than one settlement.");
	if (sum.currency !== "GBP") problems.push(`Settlement ${id} is in ${sum.currency || "no currency"}, not GBP.`);

	let deposit = 0;
	let periodStart = "";
	let periodEnd = "";
	let depositDate = "";
	try {
		deposit = money(sum["total-amount"]);
		periodStart = isoDay(sum["settlement-start-date"]);
		periodEnd = isoDay(sum["settlement-end-date"]);
		depositDate = isoDay(sum["deposit-date"]);
	} catch (e) {
		problems.push(`Settlement ${id}: ${(e as Error).message}`);
	}

	const byCode = new Map<string, number>();
	parsed.rows.forEach((r, i) => {
		if (r === sum) return; // the summary row itself (checked above to carry no line)
		try {
			if (!r["transaction-type"]) throw new Error("no transaction type.");
			if (r["amount"] === "") throw new Error("no amount.");
			const code = amazonCode(r);
			byCode.set(code, (byCode.get(code) ?? 0) + money(r["amount"]));
		} catch (e) {
			problems.push(`Row ${i + 2}: ${(e as Error).message}`);
		}
	});
	if (problems.length) return { ok: false, problems };

	// Lines that net to zero are kept: the engine still checks their names against the mapping (so an
	// unknown type can't vanish), then leaves zero lines off the Xero document.
	const lines: SettlementLine[] = [...byCode].map(([code, amount]) => ({ code, amount }));
	const total = lines.reduce((t, l) => t + l.amount, 0);
	if (total !== deposit) return { ok: false, problems: [`Settlement ${id}: its rows add up to ${total}p, but its total is ${deposit}p.`] };

	const settlement: Settlement = { channel: "amazon", id, currency: "GBP", periodStart, periodEnd, depositDate, deposit, lines };
	return { ok: true, settlement };
}
