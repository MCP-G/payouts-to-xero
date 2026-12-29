// Core engine tests. Made-up data only.
import { describe, expect, it, vi } from "vitest";
import {
	assertRunAllowed,
	buildDocument,
	describeDocument,
	divRoundHalfAway,
	formatPounds,
	parsePence,
	runSettlements,
	splitInclusive,
	type Ledger,
	type LedgerEntry,
	type Mapping,
	type Settlement,
	type XeroDocument,
} from "../core";

class MemLedger implements Ledger {
	data = new Map<string, LedgerEntry>();
	async get(k: string) {
		return this.data.get(k) ?? null;
	}
	async claim(k: string, e: LedgerEntry) {
		if (this.data.has(k)) return false;
		this.data.set(k, e);
		return true;
	}
	async put(k: string, e: LedgerEntry) {
		this.data.set(k, e);
	}
}

function mapping(over: Partial<Mapping> = {}): Mapping {
	return {
		status: "approved",
		approvedBy: "Test",
		accountantCheckedOn: null,
		accountsToCreate: [],
		channels: {
			shop: {
				contact: "Test Shop",
				currency: "GBP",
				rules: {
					sale: { account: "400", taxType: "OUTPUT2", label: "Sales", confidence: "seen" },
					shipping: { account: "410", taxType: "OUTPUT2", label: "Shipping", confidence: "seen" },
					fee: { account: "500", taxType: "NONE", label: "Fees", confidence: "seen" },
					refund: { account: "400", taxType: "OUTPUT2", label: "Refunds", confidence: "seen" },
				},
			},
		},
		...over,
	};
}

function settlement(over: Partial<Settlement> = {}): Settlement {
	return {
		channel: "shop",
		id: "P1",
		currency: "GBP",
		periodStart: "2027-01-12",
		periodEnd: "2027-01-14",
		depositDate: "2027-01-15",
		deposit: 11000 + 500 - 320 - 1200, // 99.80
		lines: [
			{ code: "sale", amount: 11000 },
			{ code: "shipping", amount: 500 },
			{ code: "fee", amount: -320 },
			{ code: "refund", amount: -1200 },
		],
		...over,
	};
}

const now = () => "2027-01-15T10:00:00Z";

describe("money", () => {
	it("parses pounds into whole pence", () => {
		expect(parsePence("1,234.56")).toBe(123456);
		expect(parsePence("-0.63")).toBe(-63);
		expect(parsePence("12")).toBe(1200);
		expect(parsePence("12.5")).toBe(1250);
		expect(() => parsePence("12.345")).toThrow();
		expect(() => parsePence("£12")).toThrow();
		expect(() => parsePence("")).toThrow();
		expect(() => parsePence("12345678901234")).toThrow(); // too many digits to stay exact
	});
	it("formats pence", () => {
		expect(formatPounds(123456)).toBe("1234.56");
		expect(formatPounds(-5)).toBe("-0.05");
		expect(formatPounds(0)).toBe("0.00");
	});
	it("rounds halves away from zero", () => {
		expect(divRoundHalfAway(5, 2)).toBe(3);
		expect(divRoundHalfAway(-5, 2)).toBe(-3);
		expect(divRoundHalfAway(4, 3)).toBe(1);
		expect(divRoundHalfAway(-4, 3)).toBe(-1);
	});
	it("splits VAT-inclusive amounts the way Xero does", () => {
		// net = gross / 1.2 rounded half away from zero; VAT = the rest
		expect(splitInclusive(120, 20)).toEqual({ net: 100, vat: 20 });
		expect(splitInclusive(63, 20)).toEqual({ net: 53, vat: 10 }); // 52.5 -> 53
		expect(splitInclusive(-63, 20)).toEqual({ net: -53, vat: -10 });
		expect(splitInclusive(999, 0)).toEqual({ net: 999, vat: 0 });
		expect(splitInclusive(105, 5)).toEqual({ net: 100, vat: 5 });
	});
});

describe("buildDocument", () => {
	it("blocks a settlement whose ID isn't plain letters, digits and hyphens", () => {
		const why = (id: string) => {
			const r = buildDocument(settlement({ id }), mapping());
			return r.ok ? "" : r.problems.join(" ");
		};
		for (const ok of ["P1", "123456789", "1-ABC-2", "x".repeat(64)]) expect(why(ok), ok).toBe("");
		for (const bad of ['1" OR 1==1', "a b", "1/2", "x".repeat(65), "é1"]) expect(why(bad), bad).toMatch(/isn't letters, digits and hyphens/);
		expect(why(" ")).toMatch(/no ID/);
	});

	it("posts one tax-inclusive line per kind of money, totalling the deposit", () => {
		const r = buildDocument(settlement(), mapping());
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.doc.type).toBe("ACCREC");
		expect(r.doc.status).toBe("DRAFT");
		expect(r.doc.total).toBe(9980);
		expect(r.doc.lines.map((l) => [l.description, l.amount, l.vat])).toEqual([
			["Fees (fee)", -320, 0],
			["Refunds (refund)", -1200, -200],
			["Sales (sale)", 11000, 1833],
			["Shipping (shipping)", 500, 83],
		]);
		expect(r.doc.vatTotal).toBe(1716);
		expect(r.doc.reference).toBe("SHOP-P1 (2027-01-12 to 2027-01-14)");
		expect(describeDocument(r.doc)).toContain("Total £99.80 (VAT £17.16)");
	});

	it("sums repeated codes into one line", () => {
		const s = settlement({ deposit: 300, lines: [{ code: "sale", amount: 100 }, { code: "sale", amount: 200 }] });
		const r = buildDocument(s, mapping());
		expect(r.ok && r.doc.lines).toEqual([{ description: "Sales (sale)", account: "400", taxType: "OUTPUT2", amount: 300, net: 250, vat: 50 }]);
	});

	it("refuses a settlement that doesn't add up to the deposit, saying by how much", () => {
		const r = buildDocument(settlement({ deposit: 9981 }), mapping());
		expect(r).toEqual({ ok: false, problems: ["Does not balance: lines total £99.80, deposit £99.81, off by £-0.01."] });
	});

	it("refuses unmapped codes instead of guessing", () => {
		const s = settlement({ deposit: 100, lines: [{ code: "mystery", amount: 100 }] });
		const r = buildDocument(s, mapping());
		expect(r.ok).toBe(false);
		expect(!r.ok && r.problems).toContain('No mapping for: "mystery".');
	});

	it("refuses fractions of a penny, bad dates, other currencies and unknown channels", () => {
		expect(buildDocument(settlement({ deposit: 0.5, lines: [{ code: "sale", amount: 0.5 }] }), mapping()).ok).toBe(false);
		expect(buildDocument(settlement({ depositDate: "15/01/2027" }), mapping()).ok).toBe(false);
		expect(buildDocument(settlement({ depositDate: "2027-02-30" }), mapping()).ok).toBe(false);
		expect(buildDocument(settlement({ periodStart: "2027-01-20" }), mapping()).ok).toBe(false);
		expect(buildDocument(settlement({ currency: "EUR" }), mapping()).ok).toBe(false);
		expect(buildDocument(settlement({ channel: "other" }), mapping()).ok).toBe(false);
		expect(buildDocument(settlement({ id: " " }), mapping()).ok).toBe(false);
	});

	it("turns a negative payout into a credit note with the signs flipped", () => {
		const s = settlement({ deposit: -900, lines: [{ code: "sale", amount: 300 }, { code: "refund", amount: -1200 }] });
		const r = buildDocument(s, mapping());
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.doc.type).toBe("ACCRECCREDIT");
		expect(r.doc.total).toBe(900);
		expect(r.doc.lines.map((l) => l.amount)).toEqual([1200, -300]);
	});

	it("refuses a payout where everything nets to zero", () => {
		const s = settlement({ deposit: 0, lines: [{ code: "sale", amount: 100 }, { code: "sale", amount: -100 }] });
		expect(buildDocument(s, mapping())).toEqual({ ok: false, problems: ["Nothing to post: every line nets to zero."] });
	});

	it("warns when an unclear rule is used", () => {
		const m = mapping();
		m.channels.shop.rules.fee = { ...m.channels.shop.rules.fee, confidence: "unclear", note: "VAT unknown" };
		const r = buildDocument(settlement(), m);
		expect(r.ok && r.warnings).toEqual(['Unclear rule used for "fee": VAT unknown.']);
	});
});

describe("run gates", () => {
	const poster = { create: vi.fn(async () => ({ id: "X1" })) };

	it("dry run never needs an approved mapping", () => {
		expect(() => assertRunAllowed(mapping({ status: "draft", approvedBy: null }), { mode: "dry-run", now })).not.toThrow();
	});
	it("live needs an approved mapping, created accounts and no unclear rules", () => {
		expect(() => assertRunAllowed(mapping({ status: "draft", approvedBy: null }), { mode: "live", poster, now })).toThrow(/approved mapping/);
		expect(() => assertRunAllowed(mapping({ accountsToCreate: ["NEW-1"] }), { mode: "live", poster, now })).toThrow(/NEW-1/);
		const m = mapping();
		m.channels.shop.rules.fee = { ...m.channels.shop.rules.fee, confidence: "unclear" };
		expect(() => assertRunAllowed(m, { mode: "live", poster, now })).toThrow(/shop: fee/);
		expect(() => assertRunAllowed(mapping(), { mode: "live", now })).toThrow(/poster/);
	});
	it("auto-approve needs the accountant's check (hard gate)", () => {
		expect(() => assertRunAllowed(mapping(), { mode: "live", autoApprove: true, poster, now })).toThrow(/accountant/);
		expect(() => assertRunAllowed(mapping({ accountantCheckedOn: "2027-03-01" }), { mode: "live", autoApprove: true, poster, now })).not.toThrow();
	});
});

describe("runSettlements", () => {
	it("a dry run reports what it would post and never calls the poster", async () => {
		const poster = { create: vi.fn(async () => ({ id: "X1" })) };
		const ledger = new MemLedger();
		const out = await runSettlements([settlement()], mapping(), ledger, { mode: "dry-run", poster, now });
		expect(out[0].result).toBe("would-post");
		expect(poster.create).not.toHaveBeenCalled();
		expect(ledger.data.size).toBe(0);
	});

	it("posts once, then skips on the next run", async () => {
		const poster = { create: vi.fn(async () => ({ id: "X1" })) };
		const ledger = new MemLedger();
		const first = await runSettlements([settlement()], mapping(), ledger, { mode: "live", poster, now });
		expect(first[0]).toMatchObject({ result: "posted", xeroId: "X1" });
		const second = await runSettlements([settlement()], mapping(), ledger, { mode: "live", poster, now });
		expect(second[0].result).toBe("skipped");
		expect(poster.create).toHaveBeenCalledTimes(1);
	});

	it("blocks the same payout appearing twice in one batch", async () => {
		const poster = { create: vi.fn(async () => ({ id: "X1" })) };
		const out = await runSettlements([settlement(), settlement()], mapping(), new MemLedger(), { mode: "live", poster, now });
		expect(out.map((o) => o.result)).toEqual(["posted", "blocked"]);
		expect(poster.create).toHaveBeenCalledTimes(1);
	});

	it("after a failed post, leaves it pending and blocks every later run (never risks a second copy)", async () => {
		const ledger = new MemLedger();
		const failing = { create: vi.fn(async () => { throw new Error("timeout"); }) };
		const first = await runSettlements([settlement()], mapping(), ledger, { mode: "live", poster: failing, now });
		expect(first[0]).toMatchObject({ result: "blocked" });
		expect(ledger.data.get("shop:P1")?.status).toBe("pending");

		const working = { create: vi.fn(async () => ({ id: "X2" })) };
		const second = await runSettlements([settlement()], mapping(), ledger, { mode: "live", poster: working, now });
		expect(second[0].result).toBe("blocked");
		expect(working.create).not.toHaveBeenCalled();
	});

	it("when two runs overlap, only the one that claims the payout posts it", async () => {
		const ledger = new MemLedger();
		// Simulate another run claiming between our read and our claim.
		const realGet = ledger.get.bind(ledger);
		ledger.get = async (k: string) => {
			const r = await realGet(k);
			await ledger.claim(k, { status: "pending", at: "other-run" });
			return r;
		};
		const poster = { create: vi.fn(async () => ({ id: "X1" })) };
		const out = await runSettlements([settlement()], mapping(), ledger, { mode: "live", poster, now });
		expect(out[0]).toMatchObject({ result: "blocked", reasons: ["Another run claimed this payout first. Check Xero by hand."] });
		expect(poster.create).not.toHaveBeenCalled();
	});

	it("posts drafts unless auto-approve is on", async () => {
		const poster = { create: vi.fn(async (_doc: XeroDocument) => ({ id: "X1" })) };
		await runSettlements([settlement()], mapping({ accountantCheckedOn: "2027-03-01" }), new MemLedger(), { mode: "live", autoApprove: true, poster, now });
		expect(poster.create.mock.calls[0][0].status).toBe("AUTHORISED");
		await runSettlements([settlement({ id: "P2" })], mapping(), new MemLedger(), { mode: "live", poster, now });
		expect(poster.create.mock.calls[1][0].status).toBe("DRAFT");
	});

	it("does nothing at all when the run isn't allowed", async () => {
		const poster = { create: vi.fn(async () => ({ id: "X1" })) };
		await expect(
			runSettlements([settlement()], mapping({ status: "draft", approvedBy: null }), new MemLedger(), { mode: "live", poster, now }),
		).rejects.toThrow();
		expect(poster.create).not.toHaveBeenCalled();
	});
});
