# Center Joint · DEV integration kit

Run `node check.mjs` with Node 24 from this directory. No package installation is needed. The TypeScript generator returns Carton Studio blank geometry in inches, lower-left origin, with net area in square inches. It is independent of React, the database and the viewer.

## Source measurements

Both supplied Esko PDFs have 0.5 in of white border on each side. Fixtures strip that border and normalize PDF floating-point noise within 0.00001 in of a sixteenth. Red paths are crease and black paths are cut. The comparison splits paths at common endpoints, retaining multiplicity. It allows equivalent paths to have different segment breaks. This verifies the flat vectors for the two input cases only.

| Measurement in inches | KBox without dust | OPF with dust |
|---|---:|---:|
| Assumed inside L × W × H from filename | 8.5 × 6.25 × 2.25 | 20 × 18.5 × 1 |
| Base score span L × W | 8.625 × 6.375 | 20.125 × 18.625 |
| End wall score span | 2.375 | 1.125 |
| Cover wall score span | 2.5 | 1.25 |
| Closure panel depth | 3.1875 | 9.4375 |
| Return at each end | 2 | 2 |
| Dust extension beyond base corner | none | 5 |
| Flat footprint | 17.375 × 17.75 | 26.375 × 40.25 |

## Inside sizing and calibration

The input contract is the minimum usable closed cavity, accounting for the product's full footprint. The board and the meaning of the filenames are unconfirmed. Both presets are provisional. A match to the PDF alone cannot establish actual folded clearance.

Treat the profile as effective allowances for a particular board, scoring process and folded style. At each axis, identify the most intrusive folded layers over the occupied footprint. The end returns fold under the cover. The dust wings wrap at the corners. Check the usable height under each return, the side clearance at each corner and the center seam under load. Do not add board thickness twice to a profile that already includes those layers. Product clearance is a separate addition to the requested inside cavity.

For a physical trial use the same inside dimensions and stock for both styles. Measure caliper, inside length and width at the tightest folded points, clear height at both ends and center, and center gap. Record corrections per style and stock and recheck before approval. Keep scores, tongue widths, reliefs, reaches and closure allowances independently adjustable. The 5-inch dust reach and 2-inch returns may be job settings. Do not extrapolate a general depth formula from one file per style.

## PrintersHero integration brief

Work in QuoteVaultPro DEV only. Read the module and repo guidance. Add Center Joint as a separate illustrated category with two choices, With dust flaps and Without dust flaps. Place the generator in shared/cartonStudio and use the existing Blank and Line types. Dispatch by family in geometry, manufacturing, validation, catalog, thumbnails and designer. Keep the standard slotted rules scoped to 0201–0203. Preserve all 12 frozen exports and prior JSON and revisions. Do not represent these designs as slotted cartons.

Expose clear inside L, W, H and board. Display the active return and dust dimensions. Keep profile controls in advanced settings. No glue tab. Warn on provisional calibration, overlapping returns, insufficient dust relief and impossible joints. Save a versioned profile snapshot and family-specific fields. Apply native organization permissions, material links, order links, approval reset and staff operations. Use the existing preview, common-line consolidation and 1:1 exporters. Preserve the diagonal corner relief and internal slits. Recheck reference paths after exporting, with no manufacturing annotations. Test metric inputs, invalid geometries, rotated layouts, saved revisions, archived designs and re-opening both styles. Keep physical testing manual. Verify DEV and report any discrepancies before promotion.
