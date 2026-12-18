# Folders and locking mailers

The eight 04-series entries generate made-to-size blanks. The catalog supplies structural identification. Score allowances, slot fit, bevels, radii and clearances are provisional engineering choices. No Titan manufacturing sample has been supplied for these eight constructions. Use one-off samples before production.

| FEFCO | Application | Closure and shop check |
| --- | --- | --- |
| 0400 | Book wrap | Fold end returns, wrap the continuous cover around the front and under the floor. Tape the underlap. Verify the second wall reaches around the base. |
| 0401 | Print folder | Short end returns under two meeting covers. Check the center seam over the returns. |
| 0402 | Double layer over prints | Both opposing pairs meet. Close the end pair first and check the second seam. |
| 0403 | Books and literature | Roll each hollow end inward and return its foot into the cell. Measure between inner walls and check compression at both ends. |
| 0407 | Flat sign protection | Short returns, then two full covers. Close the shorter wall first and check the outer cover over the extra layer. |
| 0409 | Long rails and graphics | Wrap five longitudinal panels with a full narrow-side overlap. Fold end flaps from deepest setback outward. Check the lap, flap collision and clearance at each end. Tape the seam and ends. |
| 0426 | Literature mailer | Capture side wings in the front roll. Seat three tabs in the floor and tuck the rounded cover inside the front. Check wing clearance. |
| 0427 | Roll-end mailer | Capture front and rear wings in the rolled sides. Seat two tabs per side, lower the dust flaps inside and tuck both curved ears into their pockets. Test repeated opening, engagement and tear-out. |

## Internal size and allowances

Use the tightest usable length, width and height. Enter product clearance once in that size. The model works in inches and converts display units at the boundary. Rotating the stock never exchanges the requested dimensions. A non-fitting blank remains available for individual export. The existing 200-inch PDF page limit still applies. Use DXF or SVG for larger pages.

Under **Material Profiles**, open **04 series** for a board override. Without one, the span allowance defaults to the material panel allowance, wall rise to half its body allowance, relief to slot width and fit clearance to 15% of caliper with a 0.01 inch minimum. **Advanced settings** overrides these on a design. Selecting another board reloads its profile. Check actual board caliper, flute direction, score tooling and crease take-up. Verify on folded stock even when the underlying board has been verified for another family.

The base starts at internal spans plus the bend allowance. One extra thickness raises the outer cover over inner returns. Full overlap adds another thickness at the last wall. The 0403 end buffers add twice the cell depth to the floor. The 0409 end flaps use five score levels from zero to four calipers per end, reserving the tightest local span. Its cut slots and scores step together. The 0426 bridge reserves two calipers and fit clearance. The 0427 side bridges reserve three calipers and two clearances for the rolled side, captured wing and ear. Lid dust scores sit inside these layers. Slot and tab centers share a datum, with clearance on both sides of each tab. Actual crease crush, springback and tab retention must be measured.

## Boundaries and verification

The lightweight registry and schemas live in `shared/cartonStudio/shared.ts`. The designer and worker consume the same portable generators in `shared/cartonStudio/folders`. Directed cuts close before consolidation. Signed line and cubic integrals subtract punched slot areas. The search can sample a curved edge to propose a pitch. The complete collision mesh checks candidate placements. Internal punches remain occupied for nesting. PDF, DXF and SVG retain the original curve controls. The host has no new routes, services, tables or queries. A saved revision records the chosen profile and geometry through the existing operation. Automatic placement attempts remain transient.

Run the following from the repository root in addition to the [existing checks](README.md).

```powershell
node --import tsx --test shared/cartonStudio/tests/folders.mjs shared/cartonStudio/tests/optimization.mjs
node --import tsx shared/cartonStudio/tests/benchmark.mjs
```

The folder tests exercise six sizes per style on B, C, E and BC profiles, both flute axes, oversized pages, curve coordinates, slot widths and alignment, cut/crease intersections, net area, board cost, no-fit handling and invalid overrides. The native tests read back saved, imported and historical designs. Chrome downloads all four formats for each code. These checks establish mathematical consistency. To calibrate, request dimensioned 1:1 Cut/Crease files, board grade, measured caliper, flute direction, target inside dimensions and folded measurements. Prioritize 0426 and 0427 tab engagement, then 0403 air cells and 0409 end stacks.

## Reference and licensing review

- [FEFCO 12th edition](https://www.fefco.org/technical-information/fefco-code), printed pages 45–47 and 53. Used for construction and identification. The illustrations in the operator catalog are original SVGs. No reference artwork is bundled.
- [Packaging Dieline Generator](https://github.com/NealZhouPanda/packaging-dieline-generator) lists a flip-lid 0427 model. [Pacxio](https://github.com/pacxio-dev/pacxio) offers a wider packaging toolchain. Both repositories identify MIT licensing. Neither provided Titan-specific allowance evidence. No code, artwork or runtime was imported.
- [BoxTypes](https://github.com/GovernorV/BoxTypes) and [PLMPackLib](https://github.com/minrogi/PLMPackLib) were reviewed for scope. No reuse rights were assumed. The implementation uses the existing native engine and independently authored geometry. No new runtime dependency or third-party notice is required by this change.
