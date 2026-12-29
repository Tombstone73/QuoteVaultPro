# Product Intake configuration and validation

The staff wizard and Assistant use the same tenant-scoped intake session. It stores the original source and fingerprint, inferred brief, confirmed configuration, questions, attributed answers, revision, and readiness. The Assistant can save or correct intake data through `product_intake.start` and `product_intake.answer` without GO. These operations only write intake workspace records. In chat, start uses local analysis. The browser wizard still supports explicitly requested configured analysis. Catalog product creation, publishing, and activation remain separately protected.

`products.category` is text, as in the Product Editor. `products.productTypeId` is a tenant Product Type reference and carries the native production routing defaults. A label such as Roll does not automatically select a Product Type. Staff can correct the name and category directly in the wizard, or use the Product Editor after draft creation.

| Intake input | Validation and authoritative destination |
| --- | --- |
| `confirm-category` | Nonblank text within the product column limit. Updates brief identity, category readiness, and the product header. |
| `confirm-size-behavior`, `confirm-quantity-behavior` | Published question choices. Update the measured or quantity-only configuration and PBV2 intake metadata. |
| `select-material` | Candidate ID only. The configured Material must be active and tenant-owned. Structured corrections can choose another active Material or explicitly leave it unset. Old free-text answers do not set a Material. |
| `choose-pricing-model`, `choose-pricing-formula` | Published choices. The pricing model becomes part of the brief. Formula selection uses the native formula assignment or base pricing. A structured formula ID selects an authorized active library record. |
| `base-price-per-sqft`, `base-price-per-piece`, `minimum-charge` | Positive dollar amounts saved as integer selling cents. Structured corrections use cents directly and can explicitly clear an amount. |
| `confirm-matrix-dimension`, `confirm-matrix-quantity-tiers`, `matrix-price-*` | Guided input to the existing PBV2 matrix generator. Its dimension, tier, and row checks govern what can be generated. Draft preview and publication validation remain authoritative. |
| `confirm-option-required-*`, `custom-option-*-required`, `*-selection-mode`, `*-choices`, `*-default-choice` | Set group requirements, selection cardinality, choice definitions, and the default. Existing choices retain their identity and effects when their labels remain in the list. |
| `custom-option-*-pricing-model`, `*-pricing-values`, `*-routing`, `*-proof` | Feed existing native choice pricing and production tags. Structured choices can also use canonical PBV2 price impacts. |
| `review-template-*`, `confirm-weed-and-tape-contour-rule` | Select a native reusable template or control the existing option dependency. A reused template supplies its own configuration. |
| Unbound analyzer prompts, free-text workflow notes, and `custom-option-*-weight` | No new answer control. Use the structured production and proof settings, Product Type routing, and choice weights in ounces. An intake draft with unresolved commercial rules still needs native pricing and publication review. |

Structured corrections additionally support name, description, Product Type ID, workflow intent, production job, proof and design requirements, and partial updates to identified option groups. The design requirement uses the product design configuration repository. The save and draft commands preserve source text. Existing commercial costs, inventory quantities, purchase orders, and published trees are outside the intake write. The original source can still be consulted as evidence.

Draft creation writes one inactive product and one PBV2 DRAFT in the native transaction. Read `product_intake.draft_review` for the saved product and exact draft version, then use `products.preview_draft_pricing` with representative dimensions, quantities, and selections. Editing, publishing the PBV2 version, and activating the product are distinct native operations with their own validation.

## Roll pricing

`roll_nesting_billable_sqft` rounds occupied production width to the width increment. A 4 by 4 inch piece with a 12 inch width increment and 12 inch length increment bills 1 sq ft. With a 48 inch width increment it bills 4 sq ft. For full printable-width billing, the billable-quantity expression `billed_linear_feet * printable_width / 12` computes whole-job area. The base selling rate is dollars per billed square foot. An equivalent final-price formula uses `billed_linear_feet` times the configured selling rate per linear foot.

The canonical roll layout derives billing length from the number of rows times the finished dimension along the roll and rounds it up to the configured increment. Physical consumption uses production length per row plus registration waste. The rotation decision compares actual consumed length first. A native `addPerSqft` choice impact charges finished area. Use a PBV2 formula impact when a finishing surcharge must charge billed roll area.
