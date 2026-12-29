// Turns one settlement into one Xero document, or explains exactly why it can't.
// Pure: no network, no clock, no storage. Every rule that touches money fails closed.

import { assertPence, formatPounds, splitInclusive } from "./money";
import { TAX_RATES, type Mapping, type Settlement, type XeroDocument, type XeroLine } from "./types";

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isRealDate(v: string): boolean {
	const m = DATE.exec(v);
	if (!m) return false;
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
	const t = new Date(Date.UTC(y, mo - 1, d));
	return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

export type BuildResult =
	| { ok: true; doc: XeroDocument; warnings: string[] }
	| { ok: false; problems: string[] };

const SETTLEMENT_ID = /^[A-Za-z0-9-]{1,64}$/;

/** Every reason a settlement must not be posted. Empty means it may be. */
export function checkSettlement(s: Settlement, mapping: Mapping): string[] {
	const problems: string[] = [];
	const ch = mapping.channels[s.channel];
	if (!ch) return [`No mapping for channel "${s.channel}".`];
	// The id goes into the ledger key and the Xero reference (which Xero is searched by), so only plain ids
	// pass: Shopify's and Amazon's are digits, eBay's letters, digits and hyphens. Anything else needs a person.
	if (!s.id.trim()) {
		problems.push("Settlement has no ID.");
	} else if (!SETTLEMENT_ID.test(s.id)) {
		problems.push(`Settlement ID "${s.id.slice(0, 40)}" isn't letters, digits and hyphens (64 at most).`);
	}
	if (s.currency !== ch.currency) problems.push(`Currency ${s.currency} is not ${ch.currency}.`);
	for (const [k, v] of Object.entries({ periodStart: s.periodStart, periodEnd: s.periodEnd, depositDate: s.depositDate })) {
		if (!isRealDate(v)) problems.push(`${k} "${v}" is not a real YYYY-MM-DD date.`);
	}
	if (isRealDate(s.periodStart) && isRealDate(s.periodEnd) && s.periodStart > s.periodEnd) {
		problems.push(`Period starts (${s.periodStart}) after it ends (${s.periodEnd}).`);
	}
	if (s.lines.length === 0) problems.push("Settlement has no lines.");

	let sum = 0;
	let amountsOk = true;
	for (const line of s.lines) {
		try {
			assertPence(line.amount);
		} catch {
			problems.push(`Line "${line.code}" amount ${line.amount} is not whole pence.`);
			amountsOk = false;
			continue;
		}
		sum += line.amount;
	}
	try {
		assertPence(s.deposit);
		if (amountsOk && sum !== s.deposit) {
			problems.push(
				`Does not balance: lines total £${formatPounds(sum)}, deposit £${formatPounds(s.deposit)}, ` +
					`off by £${formatPounds(sum - s.deposit)}.`,
			);
		}
	} catch {
		problems.push(`Deposit ${s.deposit} is not whole pence.`);
	}

	const unmapped = [...new Set(s.lines.map((l) => l.code).filter((c) => !ch.rules[c]))];
	if (unmapped.length) problems.push(`No mapping for: ${unmapped.map((c) => `"${c}"`).join(", ")}.`);
	return problems;
}

/**
 * Build the Xero document for a settlement: one line per kind of money (per code), never one per order.
 * A negative deposit becomes a credit note with the signs flipped, because Xero refuses invoices below zero.
 */
export function buildDocument(s: Settlement, mapping: Mapping, opts: { autoApprove?: boolean } = {}): BuildResult {
	const problems = checkSettlement(s, mapping);
	if (problems.length) return { ok: false, problems };

	const ch = mapping.channels[s.channel];
	const warnings: string[] = [];
	const groups = new Map<string, { description: string; account: string; taxType: XeroLine["taxType"]; amount: number }>();
	for (const line of s.lines) {
		const rule = ch.rules[line.code];
		if (rule.confidence === "unclear") warnings.push(`Unclear rule used for "${line.code}": ${rule.note ?? "check it"}.`);
		// One Xero line per kind of money, as A2X does. Xero rounds VAT per line, so merging lines
		// would move the VAT by pennies against what A2X (and the channel) reports.
		const key = line.code;
		const g = groups.get(key) ?? { description: `${rule.label} (${line.code})`, account: rule.account, taxType: rule.taxType, amount: 0 };
		g.amount += line.amount;
		groups.set(key, g);
	}

	const credit = s.deposit < 0;
	const lines: XeroLine[] = [];
	for (const g of groups.values()) {
		if (g.amount === 0) continue;
		const amount = credit ? -g.amount : g.amount;
		const { net, vat } = splitInclusive(amount, TAX_RATES[g.taxType]);
		lines.push({ description: g.description, account: g.account, taxType: g.taxType, amount, net, vat });
	}
	lines.sort((a, b) => a.description.localeCompare(b.description));
	if (lines.length === 0) return { ok: false, problems: ["Nothing to post: every line nets to zero."] };

	const total = lines.reduce((t, l) => t + l.amount, 0);
	const expected = Math.abs(s.deposit);
	if (total !== expected) {
		// Can't happen if checkSettlement passed; kept as a last guard on money.
		return { ok: false, problems: [`Internal: document total £${formatPounds(total)} is not £${formatPounds(expected)}.`] };
	}

	return {
		ok: true,
		warnings,
		doc: {
			type: credit ? "ACCRECCREDIT" : "ACCREC",
			status: opts.autoApprove ? "AUTHORISED" : "DRAFT",
			contact: ch.contact,
			date: s.depositDate,
			reference: `${s.channel.toUpperCase()}-${s.id} (${s.periodStart} to ${s.periodEnd})`,
			currency: s.currency,
			lineAmountTypes: "Inclusive",
			lines,
			total,
			vatTotal: lines.reduce((t, l) => t + l.vat, 0),
		},
	};
}

/** A plain-English summary of a document, for dry-run reports. */
export function describeDocument(doc: XeroDocument): string {
	const kind = doc.type === "ACCREC" ? "invoice" : "credit note";
	const rows = doc.lines.map(
		(l) => `  ${l.description.padEnd(40)} ${l.account.padEnd(12)} ${l.taxType.padEnd(15)} ${formatPounds(l.amount).padStart(10)}`,
	);
	return [
		`${doc.status} ${kind} to ${doc.contact}, ${doc.date}, ref ${doc.reference}`,
		...rows,
		`  Total £${formatPounds(doc.total)} (VAT £${formatPounds(doc.vatTotal)})`,
	].join("\n");
}
