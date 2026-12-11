export type QuoteConversionOrderLink = { id: string | null; number: string };
export type QuoteConversionManifest = {
  sourceFingerprint: string;
  batches: Array<{ orderId: string; orderNumber: string; lineIds: string[] }>;
};
export type QuoteConversionLine = {
  id: string;
  number: number;
  description: string;
  width: number | null;
  height: number | null;
  quantity: number;
  totalCents: number;
  subtotalCents: number;
  groupId: string;
  state: "eligible" | "converted" | "inactive" | "unavailable";
  order: QuoteConversionOrderLink | null;
};
export type QuoteConversionPreview = {
  lines: QuoteConversionLine[];
  orders: QuoteConversionOrderLink[];
  sourceFingerprint: string;
  complete: boolean;
  blockReason: string | null;
  splitBlockReason: string | null;
  apportionsQuoteAmounts: boolean;
};
