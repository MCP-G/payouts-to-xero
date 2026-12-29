import { describe, expect, it } from "vitest";
import { buildDocument } from "../core";
import { DEMO_MAPPING } from "../examples/uk-demo/mapping";
import { amazonCode, readAmazonSettlement, SETTLEMENT_COLUMNS } from "../readers/amazon";
import { listSettlementReports, loadAmazonSettlement, SETTLEMENT_REPORT, type SpGet } from "../readers/amazon-fetch";

// Made up, in the column layout of Amazon's docs. Order ids are fake.
type R = Partial<Record<(typeof SETTLEMENT_COLUMNS)[number], string>>;
const file = (rows: R[], header: readonly string[] = SETTLEMENT_COLUMNS) =>
	[header.join("\t"), ...rows.map((r) => header.map((c) => (r as Record<string, string>)[c] ?? "").join("\t"))].join("\n");
const summary: R = { "settlement-id": "123456789", "settlement-start-date": "2027-01-01T00:00:00+00:00", "settlement-end-date": "2027-01-15T00:00:00+00:00", "deposit-date": "2027-01-17T00:00:00+00:00", "total-amount": "15.75", currency: "GBP" };
const row = (tt: string, at: string, desc: string, amount: string): R => ({ "settlement-id": "123456789", "transaction-type": tt, "amount-type": at, "amount-description": desc, amount, "order-id": "000-0000000-0000000" });
const rows = (): R[] => [
	summary,
	row("Order", "ItemFees", "Commission", "-3.00"),
	row("Order", "ItemFees", "Commission", "-0.25"),
	row("other-transaction", "other-transaction", "Subscription Fee", "-25.00"),
	row("Order", "ItemPrice", "Principal", "44.00"),
];

describe("Amazon settlement reader", () => {
	it("follows A2X's line names", () => {
		expect(amazonCode({ "transaction-type": "Order", "amount-type": "ItemFees", "amount-description": "Commission" })).toBe("Commission (Order ItemFees)");
		expect(amazonCode({ "transaction-type": "other-transaction", "amount-type": "other-transaction", "amount-description": "Subscription Fee" })).toBe("Subscription Fee (other-transaction)");
		expect(amazonCode({ "transaction-type": "A-to-z Guarantee Refund", "amount-type": "ItemPrice", "amount-description": "Principal" })).toBe("Principal (A-to-z Guarantee Refund ItemPrice)");
	});

	it("reads a settlement, adds up lines by name and balances to the total", () => {
		const r = readAmazonSettlement(file(rows()));
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.settlement).toMatchObject({ channel: "amazon", id: "123456789", periodStart: "2027-01-01", periodEnd: "2027-01-15", depositDate: "2027-01-17", deposit: 15_75 });
		expect(r.settlement.lines).toEqual([
			{ code: "Commission (Order ItemFees)", amount: -3_25 },
			{ code: "Subscription Fee (other-transaction)", amount: -25_00 },
			{ code: "Principal (Order ItemPrice)", amount: 44_00 },
		]);
	});

	it("keeps lines that net to zero, so an unknown type still stops for a person", () => {
		const r = readAmazonSettlement(file([...rows(), row("Order", "Mystery", "NewThing", "1.00"), row("Order", "Mystery", "NewThing", "-1.00")]));
		if (!r.ok) throw new Error("expected ok");
		expect(r.settlement.lines).toContainEqual({ code: "NewThing (Order Mystery)", amount: 0 });
		const built = buildDocument(r.settlement, DEMO_MAPPING);
		expect(built.ok ? "" : built.problems.join(" ")).toMatch(/"NewThing \(Order Mystery\)"/);
	});

	it("lines without A2X's extra tags block in the mapping rather than being guessed", () => {
		const r = readAmazonSettlement(file(rows()));
		if (!r.ok) throw new Error("expected ok");
		const built = buildDocument(r.settlement, DEMO_MAPPING);
		expect(built.ok ? "" : built.problems.join(" ")).toMatch(/No mapping for: "Principal \(Order ItemPrice\)"/);
	});

	it("refuses European amounts instead of reading 95,00 as £9,500", () => {
		const bad = rows();
		bad[4] = row("Order", "ItemPrice", "Principal", "44,00");
		const r = readAmazonSettlement(file(bad));
		expect(r.ok ? "" : r.problems.join(" ")).toMatch(/isn't in the 1234.56 form/);
	});

	it("blocks dates in formats not yet confirmed, a total that doesn't add up, other currencies and mixed files", () => {
		const msg = (list: R[], header?: readonly string[]) => {
			const r = readAmazonSettlement(file(list, header));
			return r.ok ? "" : r.problems.join(" ");
		};
		expect(msg([{ ...summary, "deposit-date": "17.01.2027 00:00:00 UTC" }, ...rows().slice(1)])).toMatch(/format confirmed/);
		expect(msg([{ ...summary, "total-amount": "15.76" }, ...rows().slice(1)])).toMatch(/add up to 1575p, but its total is 1576p/);
		expect(msg([{ ...summary, currency: "EUR" }, ...rows().slice(1)])).toMatch(/not GBP/);
		expect(msg([...rows(), { ...row("Order", "ItemPrice", "Principal", "1.00"), "settlement-id": "999" }])).toMatch(/more than one settlement/);
		expect(msg([rows()[1]])).toMatch(/one summary row/);
		expect(msg(rows(), SETTLEMENT_COLUMNS.filter((c) => c !== "amount-type"))).toMatch(/missing columns: amount-type/);
		expect(msg([...rows(), row("", "ItemPrice", "Principal", "1.00")])).toMatch(/Row 7: no transaction type/);
		expect(msg([{ ...summary, amount: "15.75", "transaction-type": "Order" }, ...rows().slice(1)])).toMatch(/summary row also carries a line/);
	});

	it("refuses a row with a different number of columns than the header", () => {
		const text = file(rows()) + "\n123456789\tOrder\t1.00";
		const r = readAmazonSettlement(text);
		expect(r.ok ? "" : r.problems.join(" ")).toMatch(/Row 7 has a different number of columns/);
	});
});


describe("Amazon fetcher", () => {
	const report = (id: string, created: string, status = "DONE") => ({ reportId: id, reportType: SETTLEMENT_REPORT, processingStatus: status, reportDocumentId: `doc-${id}`, createdTime: created });

	it("lists DONE settlement reports, sending nextToken on its own, oldest first", async () => {
		const paths: string[] = [];
		const get: SpGet = async (path) => {
			paths.push(path);
			return path.includes("nextToken")
				? { reports: [report("1", "2027-01-03T00:00:00Z")] }
				: { reports: [report("2", "2027-01-17T00:00:00Z"), report("3", "2027-01-18T00:00:00Z", "IN_PROGRESS")], nextToken: "a+b/c" };
		};
		const refs = await listSettlementReports(get, "2027-01-12");
		expect(refs.map((r) => r.reportId)).toEqual(["1", "2"]);
		expect(paths).toEqual([
			`/reports/2021-06-30/reports?reportTypes=${SETTLEMENT_REPORT}&processingStatuses=DONE&pageSize=100&createdSince=2027-01-12T00%3A00%3A00Z`,
			"/reports/2021-06-30/reports?nextToken=a%2Bb%2Fc",
		]);
	});

	it("downloads a report (asking for gunzip when Amazon says GZIP) and reads it", async () => {
		const get: SpGet = async (path) => {
			expect(path).toBe("/reports/2021-06-30/documents/doc-2");
			return { reportDocumentId: "doc-2", url: "https://b.s3.amazonaws.com/x", compressionAlgorithm: "GZIP" };
		};
		let gz = false;
		const r = await loadAmazonSettlement(get, async (_u, gzip) => ((gz = gzip), file(rows())), report("2", "2027-01-17T00:00:00Z"));
		expect(gz).toBe(true);
		expect(r.ok).toBe(true);
	});

	it("refuses odd document ids, missing links and unknown compression", async () => {
		const dl = async () => file(rows());
		await expect(loadAmazonSettlement(async () => ({}), dl, { ...report("1", "x"), reportDocumentId: "../x" })).rejects.toThrow(/Bad report document id/);
		await expect(loadAmazonSettlement(async () => ({ url: "http://plain" }), dl, report("1", "x"))).rejects.toThrow(/no download link/);
		await expect(loadAmazonSettlement(async () => ({ url: "https://evil.example/x" }), dl, report("1", "x"))).rejects.toThrow(/isn't on AWS/);
		await expect(loadAmazonSettlement(async () => ({ url: "https://b.s3.amazonaws.com:8443/x" }), dl, report("1", "x"))).rejects.toThrow(/isn't on AWS/);
		expect((await loadAmazonSettlement(async () => ({ url: "https://b.s3.amazonaws.com?X-Amz-Signature=1" }), dl, report("1", "x"))).ok).toBe(true);
		await expect(loadAmazonSettlement(async () => ({ url: "https://x@b.s3.amazonaws.com.evil.example/x" }), dl, report("1", "x"))).rejects.toThrow(/isn't on AWS/);
		const r = await loadAmazonSettlement(async () => ({ url: "https://b.s3.amazonaws.com/x", compressionAlgorithm: "ZSTD" }), dl, report("1", "x"));
		expect(r.ok ? "" : r.problems.join(" ")).toMatch(/unknown compression/);
	});
});
