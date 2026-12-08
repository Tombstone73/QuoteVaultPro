import { describe, expect, test } from "@jest/globals";
import { inflateSync } from "zlib";
import { PDFDocument } from "pdf-lib";
import {
  buildQuotePdfBillToLines,
  generateQuotePdfBytes,
  getQuotePdfEligibility,
  resolveQuotePdfCompanyBranding,
} from "../lib/quotePdf";

const validDraftQuote = {
  id: "quote_1",
  quoteNumber: 1001,
  status: "draft",
  customerName: "Acme Print Buyer",
  subtotal: "25.00",
  taxAmount: "0.00",
  totalPrice: "25.00",
  lineItems: [
    {
      id: "line_1",
      productId: "product_1",
      productName: "Banner",
      width: "24",
      height: "36",
      quantity: 1,
      linePrice: "25.00",
      status: "active",
    },
  ],
};

const logoDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

function extractDecodedPdfContent(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes).toString("latin1");
  const chunks: string[] = [];
  const streamPattern = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamPattern.exec(raw))) {
    try {
      chunks.push(inflateSync(Buffer.from(match[1], "latin1")).toString("latin1"));
    } catch {
      chunks.push(match[1]);
    }
  }
  const decoded = chunks.join("\n");
  const textOperands = Array.from(decoded.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g))
    .map((match) => Buffer.from(match[1], "hex").toString("latin1"));
  return `${decoded}\n${textOperands.join("\n")}`;
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("quote PDF generation", () => {
  test("renders independent line headings in the customer PDF and email", async () => {
    const titles = ["Raccoon stickers", "Jar labels"];
    const lineItems = titles.map((customTitle, index) => ({
      ...validDraftQuote.lineItems[0], id: String(index), productName: "Stickers", specsJson: { customTitle },
    }));
    const pdf = extractDecodedPdfContent(await generateQuotePdfBytes({ quote: { ...validDraftQuote, lineItems } }));
    const { renderQuoteEmailLineItems } = await import("../lib/quoteEmailLineItems");
    const email = renderQuoteEmailLineItems(lineItems);
    for (const title of titles) {
      expect(pdf).toContain(title);
      expect(email).toContain(`<strong>${title}</strong>`);
    }
  });

  test("allows a saved draft quote with valid line items", async () => {
    expect(getQuotePdfEligibility(validDraftQuote).eligible).toBe(true);

    const bytes = await generateQuotePdfBytes({
      quote: validDraftQuote,
      organization: { name: "Titan Graphics", settings: { currency: "USD" } },
    });

    expect(Buffer.from(bytes).subarray(0, 4).toString()).toBe("%PDF");
  });

  test("includes company branding in quote PDF without invoice-only payment fields", async () => {
    const bytes = await generateQuotePdfBytes({
      quote: validDraftQuote,
      organization: { id: "org_1", name: "Fallback Org", settings: { currency: "USD" } },
      companySettings: {
        organizationId: "org_1",
        companyDisplayName: "Acme Print",
        legalCompanyName: "Acme Print LLC",
        physicalAddress: {
          line1: "1 Shop Way",
          city: "Dayton",
          state: "OH",
          postalCode: "45402",
          country: "United States",
        },
        phone: "555-0100",
        email: "sales@acme.test",
        website: "https://acme.test",
        remittanceAddress: { enabled: true, line1: "PO Box 404" },
        invoicePaymentInstructions: "WIRE_TO_INVOICE_ONLY",
        checksPayableTo: "CHECKS_INVOICE_ONLY",
      } as any,
    });

    const text = extractDecodedPdfContent(bytes);
    expect(text).toContain("Acme Print");
    expect(text).toContain("Acme Print LLC");
    expect(text).toContain("1 Shop Way");
    expect(text).not.toContain("United States");
    expect(text).toContain("555-0100");
    expect(text).toContain("sales@acme.test");
    expect(text).not.toContain("WIRE_TO_INVOICE_ONLY");
    expect(text).not.toContain("CHECKS_INVOICE_ONLY");
    expect(text).not.toContain("PO Box 404");
    expect(text).not.toContain("Send payments to");
  });

  test("quote document branding uses logo data when available", async () => {
    const branding = await resolveQuotePdfCompanyBranding({
      quote: validDraftQuote,
      organization: { id: "org_1", name: "Fallback Org", settings: { currency: "USD" } },
      companySettings: {
        organizationId: "org_1",
        companyDisplayName: "Acme Print",
        invoiceLogoUrl: logoDataUrl,
      },
    });

    expect(branding.companyDisplayName).toBe("Acme Print");
    expect(branding.logoDataUrl).toBe(logoDataUrl);
  });

  test("renders customer name once in Bill To when no address exists", () => {
    const lines = buildQuotePdfBillToLines({
      ...validDraftQuote,
      customerName: "Eye 4 Group",
      billToCompany: "Eye 4 Group",
      billToName: "Eye 4 Group",
      billToEmail: "ap@eye4group.com",
    });

    expect(lines).toEqual(["Eye 4 Group", "ap@eye4group.com"]);
  });

  test("renders real billing address fields in quote PDF", async () => {
    const bytes = await generateQuotePdfBytes({
      quote: {
        ...validDraftQuote,
        customerName: "Eye 4 Group",
        billToCompany: "Eye 4 Group",
        billToName: "Accounts Payable",
        billToAddress1: "123 Market St",
        billToAddress2: "Suite 400",
        billToCity: "Akron",
        billToState: "OH",
        billToPostalCode: "44308",
        billToCountry: "US",
        billToPhone: "555-1212",
        billToEmail: "ap@eye4group.com",
      },
      organization: { id: "org_1", name: "Fallback Org", settings: { currency: "USD" } },
    });

    const text = extractDecodedPdfContent(bytes);
    expect(text).toContain("Eye 4 Group");
    expect(text).toContain("Accounts Payable");
    expect(text).toContain("123 Market St");
    expect(text).toContain("Suite 400");
    expect(text).toContain("Akron, OH 44308");
    expect(text).not.toContain("US");
    expect(text).toContain("555-1212");
    expect(text).toContain("ap@eye4group.com");
  });

  test("quote PDF company and Bill To addresses omit United States by default", async () => {
    const bytes = await generateQuotePdfBytes({
      quote: {
        ...validDraftQuote,
        customerName: "Eye 4 Group",
        billToCompany: "Eye 4 Group",
        billToAddress1: "123 Market St",
        billToCity: "Akron",
        billToState: "OH",
        billToPostalCode: "44308",
        billToCountry: "United States",
      },
      organization: { id: "org_1", name: "Fallback Org", settings: { currency: "USD" } },
      companySettings: {
        companyDisplayName: "Header Display",
        physicalAddress: {
          line1: "7 Compact Way",
          city: "Dayton",
          state: "OH",
          postalCode: "45402",
          country: "United States",
        },
      },
    });

    const text = extractDecodedPdfContent(bytes);
    expect(text).toContain("7 Compact Way");
    expect(text).toContain("123 Market St");
    expect(text).not.toContain("United States");
  });

  test("missing billing address fields do not fall back to customer name", () => {
    const lines = buildQuotePdfBillToLines({
      ...validDraftQuote,
      customerName: "Eye 4 Group",
      billToCompany: "Eye 4 Group",
      billToName: null,
      billToAddress1: "Eye 4 Group",
      billToAddress2: "Eye 4 Group",
      billToCity: null,
      billToState: null,
      billToPostalCode: null,
      billToCountry: null,
      billToEmail: "ap@eye4group.com",
    });

    expect(lines).toEqual(["Eye 4 Group", "ap@eye4group.com"]);
  });

  test("company header renders compact company info without a duplicate large title", async () => {
    const bytes = await generateQuotePdfBytes({
      quote: validDraftQuote,
      organization: { id: "org_1", name: "Fallback Org", settings: { currency: "USD" } },
      companySettings: {
        organizationId: "org_1",
        companyDisplayName: "Header Display",
        legalCompanyName: "Header Legal LLC",
        physicalAddress: { line1: "7 Compact Way" },
        phone: "555-0100",
        email: "hello@header.test",
      },
    });

    const text = extractDecodedPdfContent(bytes);
    expect(countOccurrences(text, "Header Display")).toBe(1);
    expect(countOccurrences(text, "Header Legal LLC")).toBe(1);
    expect(text).toContain("7 Compact Way");
    expect(text).toContain("555-0100 | hello@header.test");
  });

  test("keeps workflow status and fallback internal ID off customer Quote PDFs", async () => {
    expect(getQuotePdfEligibility({ ...validDraftQuote, status: "draft" }).eligible).toBe(true);
    expect(getQuotePdfEligibility({ ...validDraftQuote, status: "pending" }).eligible).toBe(true);
    for (const status of ["draft", "pending_approval", "active"]) {
      const text = extractDecodedPdfContent(await generateQuotePdfBytes({
        quote: {
          ...validDraftQuote,
          id: "private-quote-id",
          quoteNumber: null,
          status,
          label: "Fall Campaign Coroplast Signs",
          validUntil: "2026-12-01T00:00:00.000Z",
        },
      }));
      expect(text).toContain("Job Description: Fall Campaign Coroplast Signs");
      expect(text).toContain("Valid until Dec 01, 2026");
      expect(text).not.toContain("Status:");
      expect(text).not.toContain(status);
      expect(text).not.toContain("private-quote-id");
    }
  });

  test("renders customer Quote and line notes while keeping internal notes private", async () => {
    const text = extractDecodedPdfContent(await generateQuotePdfBytes({
      quote: {
        ...validDraftQuote,
        customerNotes: "Please confirm color before printing.\nPickup Friday.",
        shippingInstructions: "INTERNAL QUOTE NOTE",
        lineItems: [{
          ...validDraftQuote.lineItems[0],
          description: "48 x 96 fluted white corrugated sheets.",
          productionNotes: "INTERNAL PRODUCTION NOTE",
        }],
      } as any,
    }));
    expect(text).toContain("Notes");
    expect(text).toContain("Please confirm color before printing.");
    expect(text).toContain("Pickup Friday.");
    expect(text).toContain("48 x 96 fluted white corrugated sheets.");
    expect(text).not.toContain("INTERNAL QUOTE NOTE");
    expect(text).not.toContain("INTERNAL PRODUCTION NOTE");
  });

  test("customer quote PDF keeps the formal product name", async () => {
    const bytes = await generateQuotePdfBytes({
      quote: {
        ...validDraftQuote,
        lineItems: [{
          ...validDraftQuote.lineItems[0],
          productName: "ACM / Dibond / Max Metal / Aluminum Composite Material",
          shopName: "ACM",
        }],
      },
      organization: { name: "Titan Graphics", settings: { currency: "USD" } },
    });

    const text = extractDecodedPdfContent(bytes);
    expect(text.replace(/\s+/g, " ")).toContain("ACM / Dibond / Max Metal / Aluminum Composite Material");
  });

  test("shows effective override line prices but retains the saved document total", async () => {
    const priceOverride = (
      mode: "override_unit_after_margin" | "override_total_after_margin",
      valueCents: number,
      baseCalculatedTotalCents: number,
    ) => ({
      priceOverride: {
        schemaVersion: 1,
        mode,
        valueCents,
        valuePercent: null,
        baseCalculatedTotalCents,
      },
    });
    const quote = {
      ...validDraftQuote,
      subtotal: "139.00",
      totalPrice: "139.00",
      lineItems: [
        {
          id: "line_coroplast_1",
          productId: "product_coroplast",
          productName: "Coroplast",
          width: 24,
          height: 18,
          quantity: 2,
          linePrice: "100.00",
          pbv2SnapshotJson: { pricing: { totalCents: 10000 } },
          specsJson: priceOverride("override_unit_after_margin", 9000, 10000),
          status: "active",
        },
        {
          id: "line_banner",
          productId: "product_banner",
          productName: "Banner",
          width: 60,
          height: 36,
          quantity: 1,
          linePrice: "80.00",
          pbv2SnapshotJson: { pricing: { totalCents: 8000 } },
          specsJson: priceOverride("override_total_after_margin", 4000, 8000),
          status: "active",
        },
        {
          id: "line_coroplast_2",
          productId: "product_coroplast",
          productName: "Coroplast Small",
          width: 12,
          height: 12,
          quantity: 2,
          linePrice: "20.00",
          pbv2SnapshotJson: { pricing: { totalCents: 2000 } },
          specsJson: priceOverride("override_unit_after_margin", 1100, 2000),
          status: "active",
        },
        {
          id: "line_stakes",
          productId: "product_stakes",
          productName: "Economy Yard Sign Stakes",
          width: 0,
          height: 0,
          quantity: 25,
          linePrice: "0.00",
          pbv2SnapshotJson: { pricing: { totalCents: 0 } },
          specsJson: {
            ...priceOverride("override_unit_after_margin", 100, 0),
            staffReviewedDraft: { inboundRecordId: "inbound_1" },
          },
          status: "active",
        },
      ],
    };

    expect(getQuotePdfEligibility(quote).lineItems).toHaveLength(4);
    const bytes = await generateQuotePdfBytes({
      quote,
      organization: { name: "Titan Graphics", settings: { currency: "USD" } },
    });
    const text = extractDecodedPdfContent(bytes);

    expect(text).toContain("Economy Yard Sign Stakes");
    expect(text).toContain("$180.00");
    expect(text).toContain("$90.00");
    expect(text).toContain("$139.00");
    expect(text).not.toContain("$267.00");
  });

  test("shows the persisted Job Description only when present and keeps internal notes private", async () => {
    const withJob = extractDecodedPdfContent(await generateQuotePdfBytes({
      quote: { ...validDraftQuote, label: "Fall Campaign Coroplast Signs", shippingInstructions: "INTERNAL ONLY" },
    }));
    expect(withJob).toContain("Job Description: Fall Campaign Coroplast Signs");
    expect(withJob).not.toContain("INTERNAL ONLY");

    const withoutJob = extractDecodedPdfContent(await generateQuotePdfBytes({ quote: validDraftQuote }));
    expect(withoutJob).not.toContain("Job Description:");
  });

  test.each([
    ["pickup", "Pickup", 0, null],
    ["ship", "Shipping", 2500, "Shipping"],
    ["deliver", "Delivery", 2500, "Delivery"],
  ])("renders %s fulfillment and only the saved customer charge", async (method, label, charge, chargeLabel) => {
    const quote = {
      ...validDraftQuote, shippingMethod: method, shippingCents: Number(charge),
      subtotal: "250.00", taxAmount: "18.75", totalPrice: charge ? "293.75" : "268.75",
      shippingInstructions: "PRIVATE JOB NOTE - never print",
      lineItems: [{ ...validDraftQuote.lineItems[0], quantity: 100, linePrice: "250.00" }],
    };
    const text = extractDecodedPdfContent(await generateQuotePdfBytes({ quote }));
    expect(text).toContain(`Fulfillment: ${label}`);
    expect(text).toContain("DESCRIPTION");
    expect(text).toContain("QTY");
    expect(text).toContain("PRICE");
    expect(text).toContain("Unit: $2.50");
    expect(text).toContain("$2.50");
    expect(text).toContain("$250.00");
    expect(text).toContain(`$${quote.totalPrice}`);
    expect(text).not.toContain("PRIVATE JOB NOTE");
    if (chargeLabel) {
      expect(text).toContain(String(chargeLabel));
      expect(text).toContain("$25.00");
    } else {
      expect(text).not.toContain("Shipping");
      expect(text).not.toContain("$25.00");
    }
  });

  test("matches each Banner line to its saved PBV2 selection and preserves the quoted totals", async () => {
    const treeJson = { nodes: {
      weight: { id: "weight", kind: "question", label: "Banner Weight", input: { type: "select", selectionKey: "banner_weight" },
        choices: [{ id: "choice_1", value: "13oz", label: "13oz" }, { id: "choice_2", value: "18oz", label: "18oz" }] },
      finish: { id: "finish", kind: "question", label: "Finish", input: { type: "select", defaultValue: "unused" },
        choices: [{ value: "unused", label: "Unselected Finish" }] },
    } };
    const quote = { ...validDraftQuote, quoteNumber: 21121, subtotal: "3900.00", taxAmount: "0.00", totalPrice: "3900.00",
      lineItems: [
        { ...validDraftQuote.lineItems[0], width: "72", height: "48", quantity: 50, linePrice: "1500.00",
          pbv2SnapshotJson: { treeJson, selections: { selected: { banner_weight: { value: "choice_1" } } } } },
        { ...validDraftQuote.lineItems[0], id: "line_2", width: "72", height: "48", quantity: 50, linePrice: "2400.00",
          optionSelectionsJson: { selected: { banner_weight: { value: "choice_2" } } },
          pbv2SnapshotJson: { treeJson } },
      ],
    };
    const before = structuredClone(quote);
    const text = extractDecodedPdfContent(await generateQuotePdfBytes({ quote }));
    expect(text).toContain("QUOTE #21121");
    expect(text).toContain("72 x 48 in");
    expect(text).toMatch(/\$1,500\.00[\s\S]*Unit: \$30\.00[\s\S]*Banner Weight: 13oz[\s\S]*\$2,400\.00[\s\S]*Unit: \$48\.00[\s\S]*Banner Weight: 18oz/);
    expect(text).toMatch(/Subtotal\s+\$3,900\.00\s+Tax\s+\$0\.00\s+Total\s+\$3,900\.00/);
    expect(text).not.toMatch(/Unselected Finish|choice_1|choice_2|\bPaid\b|\bRemaining\b/);
    expect(quote).toEqual(before);
  });

  test("long specs continue with table headings while missing legacy options remain absent", async () => {
    const longSpec = Array.from({ length: 110 }, (_, index) => `Saved finish line ${index + 1}|`).join("\n");
    const quote = { ...validDraftQuote, lineItems: [
      { ...validDraftQuote.lineItems[0], selectedOptions: [{
        optionId: "finishing", optionName: "Finishing", value: longSpec, displayValue: longSpec,
      }, { optionId: "unresolved", optionName: "Unresolved", value: "b8a40470-b1a2-5f52-bd44-2e3c88768b77" }] },
      { ...validDraftQuote.lineItems[0], id: "legacy", productName: "Legacy line", width: 0, height: 0 },
    ] };
    const bytes = await generateQuotePdfBytes({ quote, artworkThumbnails: new Map([["line_1", logoDataUrl]]) });
    const document = await PDFDocument.load(bytes);
    const text = extractDecodedPdfContent(bytes);
    expect(document.getPageCount()).toBeGreaterThan(2);
    expect(countOccurrences(text, "DESCRIPTION")).toBeGreaterThan(1);
    expect(text).toContain("Saved finish line 110|");
    expect(text).toContain("Legacy line");
    expect(text).not.toMatch(/Unresolved|b8a40470|0 x 0/);
    expect(Buffer.from(bytes).toString("latin1")).toContain("/Subtype /Image");
  });

  test("blocks unsaved and invalid quotes", () => {
    expect(getQuotePdfEligibility({ ...validDraftQuote, id: null }).eligible).toBe(false);
    expect(getQuotePdfEligibility({ ...validDraftQuote, lineItems: [] }).eligible).toBe(false);
    expect(
      getQuotePdfEligibility({
        ...validDraftQuote,
        lineItems: [{ ...validDraftQuote.lineItems[0], status: "draft" }],
      }).eligible,
    ).toBe(false);
  });
});
