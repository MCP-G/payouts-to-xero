// Money is held as whole pence (integers) everywhere in the core. Never floats.

/** Parse "1,234.56", "-0.63", "12" or "12.5" into pence. Throws on anything else. */
export function parsePence(input: string): number {
	const s = input.trim().replace(/,/g, "");
	const m = /^([+-])?(\d{1,13})(?:\.(\d{1,2}))?$/.exec(s); // 13 digits keeps pence exact
	if (!m) throw new Error(`Not a money amount: "${input}"`);
	const [, sign, whole, frac = ""] = m;
	const pence = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
	if (!Number.isSafeInteger(pence)) throw new Error(`Amount too large: "${input}"`);
	return sign === "-" ? -pence : pence;
}

/** 123456 -> "1234.56", -5 -> "-0.05". For APIs and logs. */
export function formatPounds(pence: number): string {
	assertPence(pence);
	const sign = pence < 0 ? "-" : "";
	const a = Math.abs(pence);
	return `${sign}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`;
}

export function assertPence(pence: number): void {
	if (!Number.isSafeInteger(pence)) throw new Error(`Not whole pence: ${pence}`);
}

/** Integer division of n by d (d > 0), rounding halves away from zero. */
export function divRoundHalfAway(n: number, d: number): number {
	const a = Math.abs(n);
	const q = Math.floor((2 * a + d) / (2 * d));
	return n < 0 ? -q : q;
}

/**
 * Split a VAT-inclusive amount the way Xero does for "tax inclusive" lines:
 * net = gross / (1 + rate), rounded half away from zero; VAT = gross - net.
 * After posting, core/xero.ts checks Xero's own total and VAT against these.
 */
export function splitInclusive(grossPence: number, ratePercent: number): { net: number; vat: number } {
	assertPence(grossPence);
	if (!Number.isInteger(ratePercent) || ratePercent < 0) throw new Error(`Bad VAT rate: ${ratePercent}`);
	if (ratePercent === 0) return { net: grossPence, vat: 0 };
	const net = divRoundHalfAway(grossPence * 100, 100 + ratePercent);
	return { net, vat: grossPence - net };
}
