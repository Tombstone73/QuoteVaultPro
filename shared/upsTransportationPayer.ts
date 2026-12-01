import { z } from "zod";

const countryCode = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Enter a two-letter billing country.");
const accountNumber = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{6}$/, "Enter the six-character UPS account number.");
const postalCode = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9 -]{0,8}$/, "Enter the UPS account billing postal code.");
const externalFields = {
  mode: z.enum(["receiver", "third_party"]),
  accountNumber: accountNumber.optional(),
  postalCode,
  country: countryCode,
};

export const upsTransportationPayerInputSchema = z.union([
  z.object({ mode: z.literal("company") }).strict(),
  z.object(externalFields).strict().refine(
    ({ country, postalCode }) => !["US", "PR", "CA"].includes(country) ||
      (country === "CA" ? /^[A-Z]\d[A-Z] ?\d[A-Z]\d$/.test(postalCode) : /^\d{5}(?:-?\d{4})?$/.test(postalCode)),
    { path: ["postalCode"], message: "Enter the postal code registered on the UPS account." },
  ),
]);
export type UpsTransportationPayerInput = z.infer<typeof upsTransportationPayerInputSchema>;
export type UpsTransportationPayer = { mode: "company" } | {
  mode: "receiver" | "third_party"; accountNumber: string; postalCode: string; country: string;
};
export type UpsPayerEvidence = { mode: "company" } | {
  mode: "receiver" | "third_party"; accountLast4: string;
};
export type UpsPayerView = { mode: "company" | "conflict" } | {
  mode: "receiver" | "third_party"; accountLast4: string; postalCode: string; country: string;
};
