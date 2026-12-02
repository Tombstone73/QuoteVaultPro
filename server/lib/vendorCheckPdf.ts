import { PDFDocument, PrintScaling, StandardFonts } from "pdf-lib";
import { scaledDecimal } from "@shared/purchaseOrderWorkflow";
import type { VendorCheck } from "@shared/vendorCheck";

const SMALL = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES = ["", " thousand", " million"];

function threeDigits(value: number) {
  const rest = value % 100;
  const hundreds = value >= 100 ? SMALL[Math.floor(value / 100)] + " hundred" : "";
  const tail = rest < 20 ? SMALL[rest] : TENS[Math.floor(rest / 10)] + (rest % 10 ? "-" + SMALL[rest % 10] : "");
  return [hundreds, tail].filter(Boolean).join(" ");
}

/** A stock dollar line supplies the printed currency label. The fraction is the exact USD cents. */
export function vendorCheckAmountInWords(amount: string) {
  const cents = scaledDecimal(amount, 2);
  let dollars = Number(cents / 100n);
  const groups: string[] = [];
  for (const scale of SCALES) {
    const group = dollars % 1000;
    if (group) groups.unshift(threeDigits(group) + scale);
    dollars = Math.floor(dollars / 1000);
  }
  const words = groups.join(" ") || "zero";
  return words[0].toUpperCase() + words.slice(1) + " and " + String(cents % 100n).padStart(2, "0") + "/100";
}

export class VendorCheckLayoutError extends Error {}

const LETTER = { width: 612, height: 792 };
const STUB_STARTS = [252, 504]; // Perforations at 3.5 and 7 inches from the top.
const POINTS_PER_MM = 72 / 25.4;
const decimals = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function generateVendorCheckPdf(poNumber: string, input: VendorCheck): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(input.testPrint ? "Vendor check alignment test" : "Vendor check - " + poNumber);
  pdf.catalog.getOrCreateViewerPreferences().setPrintScaling(PrintScaling.None);
  const page = pdf.addPage([LETTER.width, LETTER.height]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const supported = new Set(font.getCharacterSet());
  const dx = input.horizontalMm * POINTS_PER_MM;
  const dy = input.verticalMm * POINTS_PER_MM;

  function write(value: string, label: string, left: number, top: number, width: number, alignRight = false) {
    if (!value) return;
    if (Array.from(value).some(character => !supported.has(character.codePointAt(0)!))) {
      throw new VendorCheckLayoutError(label + " contains characters the check font cannot print. Edit the text and preview again.");
    }
    const fullWidth = font.widthOfTextAtSize(value, 11);
    const size = Math.min(11, 11 * width / fullWidth);
    if (size < 7) throw new VendorCheckLayoutError(label + " is too long for the check stock. Shorten it and preview again.");
    const x = left + (alignRight ? width - font.widthOfTextAtSize(value, size) : 0) + dx;
    page.drawText(value, { x, y: LETTER.height - top - dy, size, font });
  }

  const [year, month, day] = input.date.split("-");
  const date = [month, day, year].join("/");
  const number = decimals.format(Number(scaledDecimal(input.amount, 2)) / 100);
  // Baselines measured from the top-left of a Letter sheet with a top voucher check.
  // The box and legal-amount line already carry their currency marks on the stock.
  write(date, "Date", 470, 78, 101, true);
  write(input.payee, "Payee", 84, 108, 390);
  // Move the right edge from 571 to 535 pt and leave 3 pt after the payee field.
  write(number, "Amount", 477, 108, 58, true);
  write(vendorCheckAmountInWords(input.amount), "Amount in words", 40, 139, 495);
  write(input.memo, "Memo", 57, 192, 420);

  for (const start of STUB_STARTS) {
    write(input.payee, "Payee", 72, start + 68, 330);
    write(date, "Date", 450, start + 68, 108, true);
    write(/^PO\b/i.test(poNumber) ? poNumber : "PO " + poNumber, "PO number", 72, start + 90, 330);
    write("$" + number, "Amount", 436, start + 90, 122, true);
    write(input.memo, "Memo", 72, start + 112, 486);
  }
  if (input.testPrint) {
    for (const start of [0, ...STUB_STARTS]) {
      write("ALIGNMENT TEST - DO NOT PAY", "Alignment test", 80, start + 171, 450);
    }
  }
  return Buffer.from(await pdf.save());
}
