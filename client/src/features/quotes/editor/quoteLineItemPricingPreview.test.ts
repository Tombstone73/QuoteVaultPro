import { describe, expect, it } from "@jest/globals";
import {
  buildQuoteLineItemPricingFingerprint,
  shouldRequestQuoteLineItemPricingPreview,
} from "./quoteLineItemPricingPreview";

describe("quote line item pricing preview gate", () => {
  const fingerprint = buildQuoteLineItemPricingFingerprint({
    productId: "product-1",
    width: 24,
    height: 18,
    quantity: 50,
    selections: { sides: { value: "double_sided" } },
  });

  it("does not price a saved line merely because it was expanded", () => {
    expect(shouldRequestQuoteLineItemPricingPreview({
      fingerprint,
      lastRequestedFingerprint: "",
      pricingInputsMatchSaved: true,
      hasCalculatedPrice: true,
      optionsValid: true,
    })).toBe(false);
  });

  it("prices an initial quantity-one line even when the editor has captured its unchanged inputs", () => {
    const initial = buildQuoteLineItemPricingFingerprint({
      productId: "yard-sign", width: 24, height: 18, quantity: 1, selections: {},
    });
    expect(shouldRequestQuoteLineItemPricingPreview({
      fingerprint: initial,
      lastRequestedFingerprint: "",
      pricingInputsMatchSaved: true,
      hasCalculatedPrice: false,
      optionsValid: true,
    })).toBe(true);
  });

  it("requests once for changed pricing inputs and suppresses an identical rerender", () => {
    expect(shouldRequestQuoteLineItemPricingPreview({
      fingerprint,
      lastRequestedFingerprint: "",
      pricingInputsMatchSaved: false,
      hasCalculatedPrice: true,
      optionsValid: true,
    })).toBe(true);
    expect(shouldRequestQuoteLineItemPricingPreview({
      fingerprint,
      lastRequestedFingerprint: fingerprint,
      pricingInputsMatchSaved: false,
      hasCalculatedPrice: true,
      optionsValid: true,
    })).toBe(false);
  });

  it("uses stable option content rather than object identity", () => {
    const second = buildQuoteLineItemPricingFingerprint({
      productId: "product-1",
      width: 24,
      height: 18,
      quantity: 50,
      selections: { sides: { value: "double_sided" } },
    });
    expect(second).toBe(fingerprint);
  });
});
