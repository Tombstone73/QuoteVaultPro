# Interpretation and authorization in purchasing

| Boundary | Decision for this change |
|---|---|
| Business safeguards | Keep native tenant/material identity, gross purchase conversion, financial validation, duplicate detection, stale-review checks and separate human GO. No stock or payment is inferred from a supplier document. |
| Transport contracts | Keep typed native calls and on-demand `application.operations` schemas. A model may attach `unitInterpretation` and a verbatim source quote to an extracted line. That field is a proposal, not printed evidence or a staff correction. |
| Interpretation | Replace the unconditional packaging question for a supported count-to-roll interpretation with evidence validation. Check the complete original, scoped SKU match, dimensions, native purchase terms, quantity and arithmetic. Preserve an explicit staff rejection. Unknown qualifications, partial documents and conflicting evidence still require clarification. |
| Duplicate guidance | Remove prompt instructions prescribing a particular sequence of reads or Material setup steps. The operator chooses authorized tools; it must distinguish partial populations, source facts and inferred meaning. |

`vendorPurchasingBinding.ts` binds the reviewed interpretation to the original and the native material facts and revalidates it at GO. `vendorPurchasingPreparation.ts` checks evidence; the gateway neither creates a material nor applies the purchase. `purchasingCorrectionSupported` remains for changes attributed to staff, including monetary corrections and separate-purchase choices: a model suggestion is not proof that staff supplied a replacement value. Public research can inform a proposal but cannot establish private catalog identity or override the original.

This scope does not validate arbitrary supplier package conversions. PH records a purchase unit and its inventory conversion, not a universal supplier packaging contract. When the verified original and the matched native record do not establish the relationship, ask rather than manufacture a conversion.
