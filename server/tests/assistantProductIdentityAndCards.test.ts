import { describe, expect, test } from "@jest/globals";
import { selectProductQueryCandidate } from "../services/assistant/productIdentityResolution";

describe("assistant Product identity and canonical action persistence", () => {
  test("prefers one exact case-insensitive Product name over fuzzy candidates", () => {
    const exact = { id: "product-b", name: "Coroplast Signs" };
    expect(selectProductQueryCandidate([{ id: "product-a", name: "Legacy Coroplast Signs" }, exact], " coroplast signs ")).toEqual({ resolution: "resolved", candidate: exact });
  });

  test("fails closed when a Product query has multiple fuzzy matches and no exact name", () => {
    expect(selectProductQueryCandidate([{ name: "Banner 13 oz" }, { name: "Banner 18 oz" }], "Banner")).toEqual({ resolution: "ambiguous" });
    expect(selectProductQueryCandidate([], "Missing")).toEqual({ resolution: "not_found" });
  });
});
