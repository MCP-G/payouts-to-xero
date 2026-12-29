// Finds and downloads Amazon settlement reports. The HTTP calls are passed in, so this makes no network
// calls itself and tests replay recorded answers.
//
// From Amazon's SP-API docs (read 15/12/2026):
//  - UK sellers use the Europe endpoint, sellingpartnerapi-eu.amazon.com.
//  - getReports: GET /reports/2021-06-30/reports?reportTypes=...&processingStatuses=DONE&createdSince=...&pageSize<=100.
//    A nextToken must be sent as the ONLY parameter. Reports are kept for 90 days at most.
//  - getReportDocument: GET /reports/2021-06-30/documents/{id} -> { url (expires in 5 minutes), compressionAlgorithm? }.
//    If compressionAlgorithm is GZIP the download must be decompressed.
//  - Settlement reports can't be requested; Amazon makes them on its own schedule.

import { readAmazonSettlement } from "./amazon";
import type { ReadResult } from "./shopify";

export const SP_API = "https://sellingpartnerapi-eu.amazon.com";
export const SETTLEMENT_REPORT = "GET_V2_SETTLEMENT_REPORT_DATA_FLAT_FILE_V2";

/** GET an SP-API path (adding the access token) and return its JSON. Must throw on a non-2xx answer. */
export type SpGet = (path: string) => Promise<any>;
/** Download a report document's presigned URL as text, gunzipping it when `gzip` is true. */
export type Download = (url: string, gzip: boolean) => Promise<string>;

export interface SettlementReportRef {
	reportId: string;
	reportDocumentId: string;
	createdTime: string;
}

const enc = encodeURIComponent;

/** Settlement reports created since a date (YYYY-MM-DD, within the last 90 days), oldest first. */
export async function listSettlementReports(get: SpGet, since: string): Promise<SettlementReportRef[]> {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error(`Bad date: ${since}`);
	const out: SettlementReportRef[] = [];
	let path = `/reports/2021-06-30/reports?reportTypes=${SETTLEMENT_REPORT}&processingStatuses=DONE&pageSize=100&createdSince=${enc(`${since}T00:00:00Z`)}`;
	for (let page = 0; page < 100; page++) {
		const body = await get(path);
		for (const r of body.reports ?? []) {
			if (r.reportType !== SETTLEMENT_REPORT || r.processingStatus !== "DONE") continue;
			if (!r.reportDocumentId) throw new Error(`Report ${r.reportId} is DONE but has no document.`);
			out.push({ reportId: r.reportId, reportDocumentId: r.reportDocumentId, createdTime: r.createdTime });
		}
		if (!body.nextToken) return out.sort((a, b) => a.createdTime.localeCompare(b.createdTime) || a.reportId.localeCompare(b.reportId));
		path = `/reports/2021-06-30/reports?nextToken=${enc(body.nextToken)}`; // the only parameter allowed
	}
	throw new Error("Too many pages: stopping rather than looping.");
}

/** Download one settlement report and read it. */
export async function loadAmazonSettlement(get: SpGet, download: Download, ref: SettlementReportRef): Promise<ReadResult> {
	if (!/^[A-Za-z0-9._-]+$/.test(ref.reportDocumentId)) throw new Error(`Bad report document id: ${ref.reportDocumentId}`);
	const doc = await get(`/reports/2021-06-30/documents/${ref.reportDocumentId}`);
	if (typeof doc.url !== "string" || !doc.url.startsWith("https://")) throw new Error(`Report ${ref.reportId}: no download link.`);
	// Amazon's presigned links are on AWS (S3 or CloudFront); refuse anything else rather than fetch it.
	// Parsed without URL APIs (readers stay platform-free): the authority up to the first / ? or #, with no
	// user@ part and no port.
	const host = /^https:\/\/([^/?#]+)/.exec(doc.url)?.[1] ?? "";
	if (/[@:]/.test(host) || !/(^|\.)(amazonaws\.com|cloudfront\.net)$/.test(host)) throw new Error(`Report ${ref.reportId}: download link isn't on AWS.`);
	if (doc.compressionAlgorithm !== undefined && doc.compressionAlgorithm !== "GZIP") {
		return { ok: false, problems: [`Report ${ref.reportId}: unknown compression "${doc.compressionAlgorithm}".`] };
	}
	return readAmazonSettlement(await download(doc.url, doc.compressionAlgorithm === "GZIP"));
}
