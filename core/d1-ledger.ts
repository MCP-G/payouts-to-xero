// The ledger in Cloudflare D1. claim() is one INSERT ... ON CONFLICT DO NOTHING on the primary key,
// so two overlapping runs can never both claim (and post) the same payout. Schema: ../migrations/.

import type { Ledger, LedgerEntry } from "./run";

/** The slice of Cloudflare's D1Database this uses, so tests can supply a stand-in. */
export interface D1Like {
	prepare(sql: string): {
		bind(...values: unknown[]): {
			first<T = unknown>(): Promise<T | null>;
			run(): Promise<{ meta: { changes: number } }>;
		};
	};
}

export class D1Ledger implements Ledger {
	constructor(private db: D1Like) {}

	async get(key: string): Promise<LedgerEntry | null> {
		const row = await this.db
			.prepare("SELECT status, at, xero_id FROM payout_ledger WHERE key = ?")
			.bind(key)
			.first<{ status: LedgerEntry["status"]; at: string; xero_id: string | null }>();
		return row ? { status: row.status, at: row.at, ...(row.xero_id ? { xeroId: row.xero_id } : {}) } : null;
	}

	async claim(key: string, entry: LedgerEntry): Promise<boolean> {
		const r = await this.db
			.prepare("INSERT INTO payout_ledger (key, status, at, xero_id) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO NOTHING")
			.bind(key, entry.status, entry.at, entry.xeroId ?? null)
			.run();
		return r.meta.changes === 1;
	}

	async put(key: string, entry: LedgerEntry): Promise<void> {
		const r = await this.db
			.prepare("UPDATE payout_ledger SET status = ?, at = ?, xero_id = ? WHERE key = ?")
			.bind(entry.status, entry.at, entry.xeroId ?? null, key)
			.run();
		if (r.meta.changes !== 1) throw new Error(`Ledger has no claimed entry for ${key}.`);
	}
}
