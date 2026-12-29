// Runs a batch of settlements: never posts twice, never posts in a dry run, stops on anything odd.

import { buildDocument } from "./build";
import type { Mapping, Settlement, XeroDocument } from "./types";

/** Where we remember what was posted. A Worker would back this with D1; tests use memory. */
export interface Ledger {
	get(key: string): Promise<LedgerEntry | null>;
	/**
	 * Atomically record the key as pending only if it has no entry yet; true if this call won.
	 * Must be a single atomic step (in D1: INSERT ... ON CONFLICT DO NOTHING on a primary key),
	 * so two overlapping runs can never both post the same payout.
	 */
	claim(key: string, entry: LedgerEntry): Promise<boolean>;
	/** Update an entry this run already claimed (pending -> posted). */
	put(key: string, entry: LedgerEntry): Promise<void>;
}
export interface LedgerEntry {
	status: "pending" | "posted";
	at: string;
	xeroId?: string;
}

/** Thrown by a Poster when Xero made the document but something about it is wrong. */
export class PostedButWrong extends Error {
	constructor(message: string, readonly xeroId: string) {
		super(message);
		this.name = "PostedButWrong";
	}
}

/** Posts one document to Xero. The real one is createXeroPoster (./xero.ts). */
export interface Poster {
	create(doc: XeroDocument): Promise<{ id: string }>;
}

export interface RunOptions {
	mode: "dry-run" | "live";
	autoApprove?: boolean;
	poster?: Poster;
	now: () => string;
}

export type Outcome =
	| { key: string; result: "would-post"; doc: XeroDocument; warnings: string[] }
	| { key: string; result: "posted"; doc: XeroDocument; xeroId: string; warnings: string[] }
	| { key: string; result: "skipped"; reason: string }
	| { key: string; result: "blocked"; reasons: string[] };

export const ledgerKey = (s: Settlement) => `${s.channel}:${s.id}`;

/**
 * The hard gates, checked before anything else. They throw: a misconfigured run does nothing at all.
 * - Live posting needs a mapping the owner approved, with every new account created and no unclear rule.
 * - Auto-approve needs the accountant's check as well (a rule of this project, not a setting).
 */
export function assertRunAllowed(mapping: Mapping, opts: RunOptions): void {
	if (opts.mode === "live") {
		if (mapping.status !== "approved" || !mapping.approvedBy) throw new Error("Live posting needs an approved mapping.");
		if (mapping.accountsToCreate.length) {
			throw new Error(`Create these Xero accounts first: ${mapping.accountsToCreate.join(", ")}.`);
		}
		const unclear = Object.entries(mapping.channels).flatMap(([c, ch]) =>
			Object.entries(ch.rules)
				.filter(([, r]) => r.confidence === "unclear")
				.map(([code]) => `${c}: ${code}`),
		);
		if (unclear.length) throw new Error(`Settle these unclear rules first: ${unclear.join("; ")}.`);
		if (!opts.poster) throw new Error("Live posting needs a poster.");
	}
	if (opts.autoApprove) {
		if (opts.mode !== "live") throw new Error("Auto-approve only applies to live posting.");
		if (!mapping.accountantCheckedOn) throw new Error("Auto-approve needs the accountant's check of the mapping.");
	}
}

export async function runSettlements(
	settlements: Settlement[],
	mapping: Mapping,
	ledger: Ledger,
	opts: RunOptions,
): Promise<Outcome[]> {
	assertRunAllowed(mapping, opts);
	const out: Outcome[] = [];
	const seen = new Set<string>();

	for (const s of settlements) {
		const key = ledgerKey(s);
		if (seen.has(key)) {
			out.push({ key, result: "blocked", reasons: ["The same settlement appears twice in this batch."] });
			continue;
		}
		seen.add(key);

		const prior = await ledger.get(key);
		if (prior?.status === "posted") {
			out.push({ key, result: "skipped", reason: `Already posted (${prior.xeroId ?? "no id"}, ${prior.at}).` });
			continue;
		}
		if (prior?.status === "pending") {
			// An earlier run started posting and never confirmed. It may be in Xero already: a person checks.
			out.push({ key, result: "blocked", reasons: [`An earlier run started posting this at ${prior.at} and never finished. Check Xero by hand.`] });
			continue;
		}

		const built = buildDocument(s, mapping, { autoApprove: opts.autoApprove });
		if (!built.ok) {
			out.push({ key, result: "blocked", reasons: built.problems });
			continue;
		}
		if (opts.mode === "dry-run") {
			out.push({ key, result: "would-post", doc: built.doc, warnings: built.warnings });
			continue;
		}

		if (!(await ledger.claim(key, { status: "pending", at: opts.now() }))) {
			out.push({ key, result: "blocked", reasons: ["Another run claimed this payout first. Check Xero by hand."] });
			continue;
		}
		try {
			const { id } = await opts.poster!.create(built.doc);
			await ledger.put(key, { status: "posted", at: opts.now(), xeroId: id });
			out.push({ key, result: "posted", doc: built.doc, xeroId: id, warnings: built.warnings });
		} catch (e) {
			// Stays "pending": the next run blocks it rather than risk a second copy in Xero.
			// If Xero did make a document, record its id so a person can find it.
			// Name the reference, so a person can find any draft even if Xero's id never came back.
			const reasons = [`Posting failed: ${e instanceof Error ? e.message : String(e)}. Check Xero by hand for reference "${built.doc.reference}".`];
			if (e instanceof PostedButWrong) {
				try {
					await ledger.put(key, { status: "pending", at: opts.now(), xeroId: e.xeroId });
				} catch (le) {
					reasons.push(`Also couldn't record Xero id ${e.xeroId} in the ledger: ${le instanceof Error ? le.message : String(le)}.`);
				}
			}
			out.push({ key, result: "blocked", reasons });
		}
	}
	return out;
}
