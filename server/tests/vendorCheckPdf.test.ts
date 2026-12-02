import { expect, test } from "@jest/globals";
import { PDFDocument, PrintScaling } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { vendorCheckSchema } from "@shared/vendorCheck";
import { generateVendorCheckPdf, vendorCheckAmountInWords } from "../lib/vendorCheckPdf";

const input = vendorCheckSchema.parse({
  payee: "Synthetic Vendor", date: "2026-12-02", amount: "1234.07", memo: "Shop supplies",
  horizontalMm: 0, verticalMm: 0, testPrint: false,
});

async function extract(pdf: Buffer) {
  const document = await getDocument({ data: Uint8Array.from(pdf), useSystemFonts: true }).promise;
  try {
    const { items } = await (await document.getPage(1)).getTextContent();
    return items.flatMap(item => "str" in item && item.str.trim()
      ? [{ text: item.str, x: item.transform[4], y: item.transform[5], width: item.width, height: item.height }] : []);
  } finally { await document.destroy(); }
}

test.each([
  ["0.01", "Zero and 01/100"],
  ["1", "One and 00/100"],
  ["19.99", "Nineteen and 99/100"],
  ["1234.07", "One thousand two hundred thirty-four and 07/100"],
  ["1010001.10", "One million ten thousand one and 10/100"],
  ["99999999.99", "Ninety-nine million nine hundred ninety-nine thousand nine hundred ninety-nine and 99/100"],
])("uses exact cents and USD wording for %s", (amount, expected) => {
  expect(vendorCheckAmountInWords(amount)).toBe(expected);
});

test("renders only the check fields and two detachable stubs on a Letter page at actual size", async () => {
  const pdf = await generateVendorCheckPdf("PO-482", input);
  const document = await PDFDocument.load(pdf);
  expect(document.getPageCount()).toBe(1);
  expect(document.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
  expect(document.catalog.getOrCreateViewerPreferences().getPrintScaling()).toBe(PrintScaling.None);
  const runs = await extract(pdf);
  const top = runs.filter(run => run.y > 540).map(run => run.text);
  const middle = runs.filter(run => run.y < 540 && run.y > 288).map(run => run.text);
  const bottom = runs.filter(run => run.y < 288).map(run => run.text);
  expect(top).toEqual(expect.arrayContaining(["12/02/2026", "Synthetic Vendor", "1,234.07",
    "One thousand two hundred thirty-four and 07/100", "Shop supplies"]));
  expect(top).toHaveLength(5);
  expect(middle).toEqual(expect.arrayContaining(["12/02/2026", "Synthetic Vendor", "$1,234.07", "PO-482", "Shop supplies"]));
  expect(bottom).toEqual(middle);
  expect(middle).toHaveLength(5);
});

test.each([
  ["0.01", "0.01"],
  ["800.00", "800.00"],
  ["99999999.99", "99,999,999.99"],
])("aligns the top numeric amount for %s within the shifted field", async (amount, formattedAmount) => {
  const runs = await extract(await generateVendorCheckPdf("PO-482", { ...input, amount }));
  const amountRun = runs.find(run => run.text === formattedAmount);
  expect(amountRun?.y).toBe(684);
  expect(amountRun?.x).toBeGreaterThanOrEqual(477 - 0.001);
  if (amount === "800.00") expect(amountRun?.height).toBe(11);
  expect(amountRun!.x + amountRun!.width).toBeCloseTo(535, 4);

  const stubAmounts = runs.filter(run => run.text === "$" + formattedAmount);
  expect(stubAmounts.map(run => run.y)).toEqual([450, 198]);
  for (const stub of stubAmounts) expect(stub.x + stub.width).toBeCloseTo(558, 4);
});

test("keeps the widest supported check amount clear of a full-width payee", async () => {
  const payee = "W".repeat(40);
  const runs = await extract(await generateVendorCheckPdf("PO-482", { ...input, payee, amount: "99999999.99" }));
  const top = runs.filter(run => run.y === 684);
  const payeeRun = top.find(run => run.text === payee)!;
  const amountRun = top.find(run => run.text === "99,999,999.99")!;
  expect(amountRun.x - (payeeRun.x + payeeRun.width)).toBeGreaterThanOrEqual(2.999);
  expect(amountRun.height).toBeGreaterThan(7);
});

test("moves every section in millimeters and marks the ordinary-paper test separately", async () => {
  const normal = await extract(await generateVendorCheckPdf("482", input));
  const testRuns = await extract(await generateVendorCheckPdf("482", { ...input, horizontalMm: 5, verticalMm: -3, testPrint: true }));
  expect(testRuns.filter(run => run.text === "ALIGNMENT TEST - DO NOT PAY")).toHaveLength(3);
  const shifted = testRuns.filter(run => run.text !== "ALIGNMENT TEST - DO NOT PAY");
  for (const [index, original] of normal.entries()) {
    expect(shifted[index].text).toBe(original.text);
    expect(shifted[index].x - original.x).toBeCloseTo(5 * 72 / 25.4, 4);
    expect(shifted[index].y - original.y).toBeCloseTo(3 * 72 / 25.4, 4);
  }
});

test("fits long printable fields without truncation and rejects text outside supported limits", async () => {
  const payee = "Advanced Industrial Supply and Equipment Distribution Company LLC";
  const memo = "PO-482, printed media, approved quantities, freight and packaging";
  const runs = await extract(await generateVendorCheckPdf("PO-482", {
    ...input, payee, memo, amount: "99999999.99", horizontalMm: 10, verticalMm: 4,
  }));
  expect(runs.filter(run => run.text === payee)).toHaveLength(3);
  expect(runs.filter(run => run.text === memo)).toHaveLength(3);
  const checkMemo = runs.find(run => run.text === memo && run.y > 540);
  // Include descender clearance above the last 5/8 inch of the physical check.
  expect(checkMemo?.y).toBeGreaterThan(540 + 45 + 3);
  for (const run of runs) {
    expect(run.x).toBeGreaterThan(0);
    expect(run.x + run.width).toBeLessThan(612);
  }
  await expect(generateVendorCheckPdf("482", { ...input, payee: "W".repeat(160) })).rejects.toThrow("Payee is too long");
  await expect(generateVendorCheckPdf("482", { ...input, payee: "東京 Vendor" })).rejects.toThrow("Payee contains characters");
  expect(vendorCheckSchema.safeParse({ ...input, amount: "0.001" }).success).toBe(false);
  expect(vendorCheckSchema.safeParse({ ...input, date: "2026-02-30" }).success).toBe(false);
  expect(vendorCheckSchema.safeParse({ ...input, horizontalMm: 11 }).success).toBe(false);
  expect(vendorCheckSchema.safeParse({ ...input, verticalMm: 5 }).success).toBe(false);
  expect(vendorCheckSchema.safeParse({ ...input, accountNumber: "fixture" }).success).toBe(false);
});
