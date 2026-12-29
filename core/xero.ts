// Posts a built document to Xero with plain fetch (no new dependency). The token and fetch are passed in;
// this file never reads or stores credentials. Invoices go to /Invoices, credit notes to /CreditNotes.
// After creating, it checks Xero's own total and VAT against ours: if they differ, it throws, so the
// ledger keeps the payout "pending" and a person checks the draft in Xero.

import { formatPounds, parsePence } from "./money";
import { PostedButWrong, type Poster } from "./run";
import type { XeroDocument } from "./types";

/** The slice of fetch this uses (the Worker's global fetch fits it). */
export type FetchLike = (
	url: string,
	init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface XeroPosterOptions {
	fetch: FetchLike;
	/** Returns a current access token. Where it comes from (refresh, secret store) is the caller's business. */
	getAccessToken: () => Promise<string>;
	tenantId: string;
	/** Optional Xero ContactID per contact name; without one, Xero matches the contact by name. */
	contactIds?: Record<string, string>;
	/** A stable key per document so a retried request can't create a second draft (Xero's Idempotency-Key). */
	idempotencyKey: (doc: XeroDocument) => string;
}

const API = "https://api.xero.com/api.xro/2.0";

/** The request body Xero expects. Amounts go as decimal numbers with 2 dp (exact for pence; the mapping fixes
 * the currency, e.g. GBP), and Xero's own total is checked against ours after it creates the draft. */
export function toXeroPayload(doc: XeroDocument, contactId?: string) {
	const isCredit = doc.type === "ACCRECCREDIT";
	const common = {
		Type: doc.type,
		Status: doc.status,
		Contact: contactId ? { ContactID: contactId } : { Name: doc.contact },
		Date: doc.date,
		Reference: doc.reference,
		CurrencyCode: doc.currency,
		LineAmountTypes: doc.lineAmountTypes,
		LineItems: doc.lines.map((l) => ({
			Description: l.description,
			Quantity: 1,
			UnitAmount: Number(formatPounds(l.amount)),
			LineAmount: Number(formatPounds(l.amount)),
			AccountCode: l.account,
			TaxType: l.taxType,
		})),
	};
	// The payout is already in the bank, so an invoice is due the day it's dated.
	return isCredit ? { CreditNotes: [common] } : { Invoices: [{ ...common, DueDate: doc.date }] };
}

/** Keep Xero's messages short: they end up in run reports, and can name accounts or contacts. */
const short = (s: string) => (s.length > 200 ? `${s.slice(0, 200)}…` : s);

export function createXeroPoster(opts: XeroPosterOptions): Poster {
	return {
		async create(doc) {
			const isCredit = doc.type === "ACCRECCREDIT";
			const endpoint = `${API}/${isCredit ? "CreditNotes" : "Invoices"}`;
			const headers = {
				Authorization: `Bearer ${await opts.getAccessToken()}`,
				"Xero-tenant-id": opts.tenantId,
				Accept: "application/json",
			};

			// Belt and braces beside the ledger and the Idempotency-Key (which Xero only honours for a while):
			// if a live document with this reference already exists, stop and let a person look.
			// References are ours (e.g. "SHOPIFY-77 (2027-01-14 to 2027-01-14)"); refuse anything else rather than escape it.
			if (!/^[A-Za-z0-9 ()._:\/-]{1,255}$/.test(doc.reference)) throw new Error(`Unexpected characters in reference "${short(doc.reference.slice(0, 60))}".`);
			const where = encodeURIComponent(`Reference=="${doc.reference}"`);
			const found = await opts.fetch(`${endpoint}?where=${where}`, { method: "GET", headers });
			// Any failure here (a 429 rate limit, a 401 expired token) blocks this payout and isn't retried here:
			// the scheduler retries on its next run, and getAccessToken is responsible for refreshing tokens.
			if (!found.ok) throw new Error(`Couldn't check Xero for an existing document (HTTP ${found.status}).`);
			const existing = ((await found.json()) as Record<string, { InvoiceID?: string; CreditNoteID?: string; Status: string }[]>)[isCredit ? "CreditNotes" : "Invoices"] ?? [];
			const live = existing.filter((d) => d.Status !== "DELETED" && d.Status !== "VOIDED");
			if (live.length) {
				const id = live[0].InvoiceID ?? live[0].CreditNoteID ?? "?";
				throw new PostedButWrong(`Xero already has ${doc.reference} (${id}). Not posted again: check it by hand.`, id);
			}

			const key = opts.idempotencyKey(doc);
			if (!/^[A-Za-z0-9 ()._:\/-]{1,128}$/.test(key)) throw new Error("Idempotency key must be 1-128 plain characters.");

			// PUT is Xero's create call. We never send an InvoiceID, so it can't touch an existing document.
			const res = await opts.fetch(endpoint, {
				method: "PUT",
				headers: { ...headers, "Idempotency-Key": key, "Content-Type": "application/json" },
				body: JSON.stringify(toXeroPayload(doc, opts.contactIds?.[doc.contact])),
			});
			// A refused request (not 2xx) creates nothing in Xero, so there is no id to keep.
			// A request lost in transit leaves the payout pending: the next run blocks it, and the reference check above finds it.
			if (!res.ok) {
				// Xero's error body can echo what we sent; keep only its own message.
				let detail = "";
				try {
					const body = (await res.json()) as { Message?: string; Elements?: { ValidationErrors?: { Message: string }[] }[] };
					detail = [body.Message, ...(body.Elements ?? []).flatMap((e) => (e.ValidationErrors ?? []).map((v) => v.Message))].filter(Boolean).join("; ");
				} catch {
					/* not JSON */
				}
				throw new Error(`Xero refused the ${isCredit ? "credit note" : "invoice"} (HTTP ${res.status})${detail ? `: ${short(detail)}` : "."}`);
			}
			const body = (await res.json()) as Record<string, { InvoiceID?: string; CreditNoteID?: string; Total: number | string; TotalTax: number | string }[]>;
			const made = body[isCredit ? "CreditNotes" : "Invoices"]?.[0];
			const id = made?.InvoiceID ?? made?.CreditNoteID;
			// No id means we can't name the draft: the payout stays pending, and the reference check stops a second one.
			if (!made || !id) throw new Error("Xero answered without a document id. Check Xero by hand.");
			// From here a draft exists, so every failure carries its id.
			let total: number, vat: number;
			try {
				total = parsePence(Number(made.Total).toFixed(2));
				vat = parsePence(Number(made.TotalTax).toFixed(2));
				if (Math.abs(Number(made.Total) * 100 - total) > 1e-6 || Math.abs(Number(made.TotalTax) * 100 - vat) > 1e-6) throw new Error("not whole pence");
			} catch {
				throw new PostedButWrong(`Xero made draft ${id} but its total couldn't be read. Check that draft by hand.`, id);
			}
			if (total !== doc.total || vat !== doc.vatTotal) {
				throw new PostedButWrong(
					`Xero made draft ${id} but its figures differ from ours: total £${formatPounds(total)} vs £${formatPounds(doc.total)}, ` +
						`VAT £${formatPounds(vat)} vs £${formatPounds(doc.vatTotal)}. Check that draft by hand.`,
					id,
				);
			}
			return { id };
		},
	};
}
