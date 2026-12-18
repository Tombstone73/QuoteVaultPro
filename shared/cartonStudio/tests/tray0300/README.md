# FEFCO 0300 · Titan B-flute sample pair

Run node check.mjs using Node 24. All four original ArtiosCAD exports use a half-inch border. Fixtures remove this border, map black to Cut and red to Crease, and convert PDF coordinates to bottom-left inches. Each part has 26 straight cut segments, 4 cubic cut curves and 10 crease segments. The test matches endpoints and controls one-to-one in either direction, independent of path order. Tolerance is 0.00002 in for PDF numerical noise.

## Inputs and assumptions

The owner confirmed 3 in nominal wall height for both pieces. The reference job is 24 × 18 × 3 in with a 3 in lid. The input length and width describe the requested base interior. The lid expands automatically. Effective allowances for this pair:

| Measurement (inches) | Base | Lid |
|---|---:|---:|
| Floor score spans | 24.125 × 18.125 | 24.4375 × 18.4375 |
| Wall score to edge | 3.0625 | 3.1875 |
| Cut bounds | 30.25 × 24.25 | 30.8125 × 24.8125 |

The difference of 0.3125 in per axis is measured score spacing. Folded fit depends on caliper, corner joints, scoring and assembly. No physical lid clearance is implied. Use the 0.125 and 0.3125 increments once per axis. Preserve measured corner taper and mirrored curved reliefs. Separate effective profiles by material. Both pairs support the same offsets. Other stock and sizes require calibration. Trial fold before approval.

## Second reference and regression correction

12 × 9 × 5 in, same nominal height for both parts. The base floor measures 12.125 × 9.125 in between scores, wall 5.0625 in, blank 22.25 × 19.25 in. The lid floor measures 12.4375 × 9.4375 in, wall 5.1875 in, blank 22.8125 × 19.8125 in. All four reference comparisons pass the original 0.00002 in per-coordinate tolerance including control points.

Use the length score span to check opposing end tabs. Their projected reaches along the long wall leave 2 in on the base and 2.0625 in on the lid in this example. The submitted design would fail the original width-based test. Maintain this regression. A mixed 96 × 48 in sheet accommodates four bases in one row and four lids in another, without rotation, at 0.125 in margins and 0.125 in inter-blank gaps. This checks fit only. Verify flute direction and actual machine margins before cutting.

## Codex task for PrintersHero DEV

Within the native Carton Studio module add Trays → 0300 Base and lid. Use the included generator and fixtures as the initial engineering reference. Reuse the existing operation contracts, material links, order associations, access controls and library. Treat both parts as one revision with a shared inside L/W, base height and linked lid height by default. Support an explicit lid-height override. Distinguish nominal height from computed wall lengths. Preserve existing snapshots and original manufacturing fixtures.

Each path is a line with two points or a cubic with four points in start, control, control, end order. Extend the existing line-only representation through an explicit adapter. Keep the original curves for PDF and SVG and use a validated curve representation or controlled flattening with a tested deviation bound in DXF. Never join curve endpoints with a single chord. Apply placement transformations to all control points. Check net area, intersections, duplicates, layers, physical units and complete closed contours independently. Do not export dimensions or the source PDF borders.

Offer Base, Lid and complete-set planning. Count one base and one lid per finished carton, including when sheet yields differ. Test same-part three-up layouts on 96 × 48 in with 0.125 in margins. Three bases on one sheet and three lids on another give three sets. Test flute restrictions, mixed sheet plans, remnant placement, saved revisions, manual testing status, inch/mm conversion and existing manufacturing regressions. Review actual downloads. Keep changes in DEV and report live verification separately.
