import { describe, expect, test } from "@jest/globals";
import { PassThrough } from "node:stream";
import archiver from "archiver";
import { degrees, PDFDocument, StandardFonts } from "pdf-lib";
import sharp from "sharp";
import { assistantFileModelContext, extractAssistantAttachment } from "../services/assistantAttachmentExtraction";
import { renderAssistantPdfPages } from "../services/assistantPdfVision";

async function officeZip(parts: Record<string, string>) {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on("data", chunk => chunks.push(Buffer.from(chunk)));
  const finished = new Promise<Buffer>((resolve, reject) => { stream.on("end", () => resolve(Buffer.concat(chunks))); stream.on("error", reject); });
  const zip = archiver("zip", { zlib: { level: 1 } });
  zip.on("error", error => stream.destroy(error));
  zip.pipe(stream);
  for (const [name, content] of Object.entries(parts)) zip.append(content, { name });
  await zip.finalize();
  return finished;
}

describe("assistant business attachment extraction", () => {
  test("preserves CSV leading zeros, currency text, and source rows", async () => {
    const file = await extractAssistantAttachment(Buffer.from("PO,Amount\n0012,12.30\n0013,0.05\n"), "orders.csv");
    expect(file.tables[0]?.headers).toEqual(["PO", "Amount"]);
    expect(file.tables[0]?.rows).toEqual([{ rowNumber: 2, values: ["0012", "12.30"] }, { rowNumber: 3, values: ["0013", "0.05"] }]);
    expect(file.text).toContain("orders.csv row 2");
  });

  test("reads a bounded XLSX with sheet and row references without executing formulas", async () => {
    const bytes = await officeZip({
      "[Content_Types].xml": "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/></Types>",
      "xl/workbook.xml": "<workbook xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"Orders\" r:id=\"rId1\"/></sheets></workbook>",
      "xl/_rels/workbook.xml.rels": "<Relationships><Relationship Id=\"rId1\" Target=\"worksheets/sheet1.xml\"/></Relationships>",
      "xl/worksheets/sheet1.xml": "<worksheet><sheetData><row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>PO</t></is></c><c r=\"B1\" t=\"inlineStr\"><is><t>Amount</t></is></c></row><row r=\"2\"><c r=\"A2\" t=\"inlineStr\"><is><t>00042</t></is></c><c r=\"B2\"><f>10+2</f><v>12.00</v></c></row></sheetData></worksheet>",
    });
    const file = await extractAssistantAttachment(bytes, "orders.xlsx");
    expect(file.tables[0]).toMatchObject({ sheetName: "Orders", headers: ["PO", "Amount"], rows: [{ rowNumber: 2, values: ["00042", "12.00"] }] });
    expect(file.warnings.join(" ")).toContain("cached values");
  });

  test("reads DOCX body text and headings", async () => {
    const bytes = await officeZip({
      "[Content_Types].xml": "<Types><Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/></Types>",
      "word/document.xml": "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:pPr><w:pStyle w:val=\"Heading1\"/></w:pPr><w:r><w:t>Purchase Order</w:t></w:r></w:p><w:p><w:r><w:t>PO 00042</w:t></w:r></w:p></w:body></w:document>",
    });
    const file = await extractAssistantAttachment(bytes, "po.docx");
    expect(file.text).toContain("[Section: Purchase Order]");
    expect(file.text).toContain("PO 00042");
    expect(file.coverageLimitations).toEqual([]);
  });

  test.each([
    ["word/embeddings/quoted-prices.bin", "PRIVATE_PAYLOAD"],
    ["word/header1.xml", "<w:hdr><w:p><w:r><w:pict><w:binData>PRIVATE_PAYLOAD</w:binData></w:pict></w:r></w:p></w:hdr>"],
  ])("reports DOCX embedded content in %s without copying its payload or filename", async (name, content) => {
    const bytes = await officeZip({
      "[Content_Types].xml": '<Types><Override ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      "word/document.xml": '<w:document><w:body><w:p><w:r><w:t>Selectable purchase order header</w:t></w:r></w:p></w:body></w:document>',
      [name]: content,
    });
    const file = await extractAssistantAttachment(bytes, "po.docx");
    expect(file.text).toContain("Selectable purchase order header");
    expect(file.coverageLimitations).toEqual([{ code: "docx_embedded_object" }]);
    expect(JSON.stringify(file)).not.toMatch(/PRIVATE_PAYLOAD|quoted-prices/);
  });

  test("reports the raster page even with selectable text, but not vector rules on another page", async () => {
    const pdf = await PDFDocument.create();
    const png = await sharp({ create: { width: 160, height: 60, channels: 3, background: "red" } }).png().toBuffer();
    const image = await pdf.embedPng(png);
    for (let i = 0; i < 2; i++) {
      const page = pdf.addPage([300, 300]);
      page.drawText("Selectable purchase order header", { x: 10, y: 250, size: 12 });
      page.drawRectangle({ x: 10, y: 230, width: 260, height: 1 });
      if (i === 1) page.drawImage(image, { x: 10, y: 100, width: 200, height: 75 });
    }
    const file = await extractAssistantAttachment(Buffer.from(await pdf.save()), "mixed.pdf");
    expect(file.scannedPageNumbers).toEqual([]);
    expect(file.coverageLimitations).toEqual([{ code: "pdf_raster_content", pageNumber: 2 }]);
  });

  test("keeps each thumbnail candidate separate from footer paints and unsupported transforms", async () => {
    const pdf = await PDFDocument.create();
    const image = await pdf.embedPng(await sharp({ create: {width:96,height:64,channels:3,background:'blue'} }).png().toBuffer());
    const headers = [558,651,651];
    for (let index=0; index<headers.length; index++) {
      const headerY = headers[index];
      const page = pdf.addPage([612,792]);
      page.drawImage(image,{x:485,y:540,width:72,height:48,rotate:degrees(index===2?15:0)});
      ['Product code / description                 Quantity / price / amount',`TEST-${index}`, 'Coated sheet stock', '2 cartons @ 10.00 = 20.00','Merchandise subtotal $20.00'].forEach((row,i)=>page.drawText(row,{x:42,y:headerY-i*31,size:11}));
      if (index===1) page.drawImage(image,{x:42,y:100,width:72,height:48});
    }
    // A form XObject can paint nested images with its own coordinate space.
    pdf.addPage([612,792]).drawPage(await pdf.embedPage(pdf.getPage(0)));
    const file=await extractAssistantAttachment(Buffer.from(await pdf.save()),'illustrated.pdf');
    const candidate=(code:string)=>({kind:'item_adjacent_candidate',bounds:[485,540,557,588],candidateText:[code]});
    expect(file.pdfRasterPages).toEqual([
      {pageNumber:1,regions:[candidate('TEST-0')]},
      {pageNumber:2,regions:[candidate('TEST-1'),{kind:'unknown',bounds:[42,100,114,148]}]},
      {pageNumber:3,regions:[{kind:'unknown'}]},
      {pageNumber:4,regions:[{kind:'unknown'}]},
    ]);
    expect(file.coverageLimitations).toHaveLength(4);
  });

  test("reads text PDF pages and marks an image-only PDF for visual reading", async () => {
    const textPdf = await PDFDocument.create();
    const page = textPdf.addPage([300, 300]);
    page.drawText("Customer PO 00042 - 12 signs", { x: 20, y: 250, size: 12, font: await textPdf.embedFont(StandardFonts.Helvetica) });
    const textFile = await extractAssistantAttachment(Buffer.from(await textPdf.save()), "po.pdf");
    expect(textFile.text).toContain("[PDF page 1]");
    expect(textFile.text).toContain("00042");
    const scanned = await PDFDocument.create();
    scanned.addPage([300, 300]);
    const scannedFile = await extractAssistantAttachment(Buffer.from(await scanned.save()), "scan.pdf");
    expect(scannedFile.scannedPageNumbers).toEqual([1]);
    const visionPages = await renderAssistantPdfPages(Buffer.from(await scanned.save()), scannedFile.scannedPageNumbers);
    expect(visionPages[0]?.dataUrl).toMatch(/^data:image\/png;base64,/);
  });

  test("keeps page-two-only lines visible when page one exceeds the model excerpt", async () => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const first = pdf.addPage([612, 792]);
    first.drawText("QA page one: 2 red panels at $11.00 total", { x: 20, y: 760, size: 10, font });
    for (let index = 0; index < 105; index++) first.drawText(`QA filler ${index}: ${"A".repeat(84)}`, { x: 20, y: 745 - index * 6, size: 5, font });
    const second = pdf.addPage([612, 792]);
    second.drawText("QA page two: 3 blue panels at $19.00 total. ZEBRA-742", { x: 20, y: 760, size: 10, font });
    const extracted = await extractAssistantAttachment(Buffer.from(await pdf.save()), "QA-two-page.pdf");
    expect(extracted.pageCount).toBe(2);
    expect(extracted.text).toContain("[PDF page 2]");
    expect(extracted.text).toContain("ZEBRA-742");
    const context = assistantFileModelContext("QA-attachment", "QA-two-page.pdf", extracted, 8_000);
    expect(context).toContain("[PDF page 1]");
    expect(context).toContain("[PDF page 2]");
    expect(context).toContain("ZEBRA-742");
    expect(context).toMatch(/characters omitted.*inspect this attachment/i);
    expect(context).toMatch(/Context limit: \d+ extracted characters are not shown/);
  });

  test("rejects malformed content and oversized tables, while keeping existing image behavior", async () => {
    await expect(extractAssistantAttachment(Buffer.from("garbage"), "bad.pdf")).rejects.toMatchObject({ statusCode: 415 });
    await expect(extractAssistantAttachment(Buffer.from("A,B\n" + "1,2\n".repeat(5_001)), "too-many.csv")).rejects.toMatchObject({ statusCode: 413 });
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    expect((await extractAssistantAttachment(png, "photo.png")).mimeType).toBe("image/png");
  });
});
