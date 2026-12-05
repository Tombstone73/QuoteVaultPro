import { describe, expect, test } from "@jest/globals";
import { extractAssistantAttachment } from "../services/assistantAttachmentExtraction";
import { attachmentFixture } from './helpers/attachmentEvidence';

const attachmentId = "00000000-0000-4000-8000-000000000042";
const extracted = extractAssistantAttachment(Buffer.from([
  "Customer PO,Amount,Currency",
  "00042,12.00,USD",
  "00042,12.00,USD",
  "00043,8.00,EUR",
  "00044,5.00,USD",
  "00045,3.00,USD",
  "00046,oops,",
].join("\n")), "comparison.csv");
const rows = [
  { id: "order_42", key: "00042", amount: "11.00" },
  { id: "order_43", key: "00043", amount: "8.00" },
  { id: "order_45a", key: "00045", amount: "3.00" },
  { id: "order_45b", key: "00045", amount: "3.00" },
  { id: "order_46", key: "00046", amount: "1.00" },
];

describe("assistant table comparison", () => {
  test("text-only registration preserves table samples and full-sheet totals", async () => {
    const read = attachmentFixture({
      readFile: async () => ({ attachment: { id: attachmentId, fileName: "comparison.csv", mimeType: "text/csv", sizeBytes: 120 }, extracted: await extracted }),
    });
    const context = { scope: { organizationId: "org_test", userId: "staff_test" }, conversationId: "conversation_test", permissions: ["assistant.internal_staff"] } as any;
    const response = await read('attachments.inspect', { attachmentId, rowLimit: 1, sumColumns: ['Amount'] }, context);
    expect(response).toMatchObject({ totalRows: 6, displayedRows: 1, rows: [{ rowNumber: 2 }], completeRowInspection: false, totals: [{ total: "40.00", invalidRowCount: 1 }] });
    await expect(read('attachments.inspect', { attachmentId, pages: [1] }, context)).rejects.toThrow('PDF');
  });

  test("reports deterministic matches, duplicates, differences, unknown currency, and source rows without writes", async () => {
    const file = await extracted;
    let appReadCount = 0;
    const read = attachmentFixture({
      readFile: async () => ({ attachment: { id: attachmentId, fileName: "comparison.csv", mimeType: "text/csv", sizeBytes: 120 }, extracted: file }),
      readComparisonRows: async () => { appReadCount++; return rows; },
    });
    const context = { scope: { organizationId: "org_test", userId: "staff_test" }, conversationId: "conversation_test", permissions: ["assistant.internal_staff", "finance.read"] } as any;
    const response = await read('attachments.compare_records', { attachmentId, matchColumn: 'Customer PO', target: 'orders_by_customer_po', amountColumn: 'Amount', currencyColumn: 'Currency' }, context);
    expect(response).toMatchObject({ totalFileRows: 6, matched: 4, unmatched: 1, ambiguous: 1, duplicateFileKeyCount: 1, amountDifferenceCount: 2, invalidAmountCount: 1, currencyDifferenceCount: 1, currencyUnknownCount: 1, fileTotal: "40.00", fileTotalComplete: false });
    expect(response.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ rowNumber: 2, status: "amount_difference", fileAmount: "12.00", applicationAmount: "11.00" }),
      expect.objectContaining({ rowNumber: 4, status: "currency_mismatch", fileCurrency: "EUR" }),
      expect.objectContaining({ rowNumber: 5, status: "unmatched" }),
      expect.objectContaining({ rowNumber: 6, status: "ambiguous" }),
      expect.objectContaining({ rowNumber: 7, status: "invalid_file_amount" }),
    ]));
    expect(appReadCount).toBe(1);
  });

  test("enforces tenant read and finance permissions before application comparison", async () => {
    let appReadCount = 0;
    const read = attachmentFixture({
      readFile: async () => ({ attachment: { id: attachmentId, fileName: "comparison.csv", mimeType: "text/csv", sizeBytes: 120 }, extracted: await extracted }),
      readComparisonRows: async () => { appReadCount++; return rows; },
    });
    const arguments_ = { attachmentId, matchColumn: "Customer PO", target: "orders_by_customer_po", amountColumn: "Amount" };
    const base = { scope: { organizationId: "org_test", userId: "staff_test" }, conversationId: "conversation_test" };
    await expect(read('attachments.compare_records', arguments_, {...base,permissions:[]})).rejects.toThrow('unavailable');
    await expect(read('attachments.compare_records', arguments_, {...base,permissions:['assistant.internal_staff']})).rejects.toThrow('Finance');
    expect(appReadCount).toBe(0);
  });

  test("pages long document text and states uncovered content explicitly", async () => {
    const document = await extractAssistantAttachment(Buffer.from("A".repeat(25_000) + "PO 00042"), "po.txt");
    const read = attachmentFixture({
      readFile: async () => ({ attachment: { id: attachmentId, fileName: "po.txt", mimeType: "text/plain", sizeBytes: 25_008 }, extracted: document }),
    });
    const response = await read('attachments.inspect', { attachmentId, startCharacter: 24_000, charLimit: 2_000 }, {scope:{organizationId:'org_test',userId:'staff_test'},conversationId:'conversation_test',permissions:['assistant.internal_staff']});
    expect(response).toMatchObject({ startCharacter: 24_000, endCharacter: 25_008, totalCharacters: 25_008, complete: false, omittedBefore: 24_000, omittedAfter: 0 });
    expect(response.text).toContain('PO 00042');
  });
});
