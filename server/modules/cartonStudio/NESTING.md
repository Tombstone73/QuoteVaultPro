# Sheet optimization

New and structurally edited designs start with a quick Balanced comparison. Choose **Optimize** for a deeper pass. **Compare** shows both layouts and lets the operator keep the original grid. Canceling or reaching the time limit leaves the grid or saved layout available. Opening a saved design preserves its paths. Pinned history is read-only. A saved optimized job can be recalculated when the required carton count changes. Cost and descriptive edits alone do not trigger another search.

## Rules

- **Balanced** minimizes whole sheets, surplus parts and estimated seconds in that order, then favors throughput. Single-blank searches also retain at least the grid capacity.
- **Maximum yield** favors sustained throughput. A separate base and lid run with capacities b and l has an effective rate of b × l / (b + l). Whole sheets for each part still round up separately.
- **Preserve remnant** minimizes sheets, then maximizes total reusable area from the largest clear strip along one edge of each sheet. Irregular offcuts do not count.
- **Minimum cutting time** minimizes estimated job seconds. Estimates use 24 in/s cutting, 36 in/s creasing, 0.18 s per output path and 12 s per sheet. Lifts count paths, before any machine-specific sequencing. Check speeds, handling and tool changes on the actual cutter.
- Other strategies use the Balanced order to break ties. Equal scores retain the incumbent. A deep run includes the quick result. The operator can select a different objective or explicitly revert to the original grid.

Production lengths, cost and component counts cover the full job. Utilization measures net blank area on consumed stock, including any surplus. The comparison includes full-sheet rounding. For example, a single wide tray set can use one mixed sheet even when separate sheets have higher sustained throughput.

## Implementation and limits

The portable engine in `shared/cartonStudio` has no React, ERP or database dependency. The original grid is in `baseline.ts`. Requests without an optimization recipe keep its behavior. The order panel is a separately opened link and summary. It never mounts the designer. The server registers schemas, access policy and staff projections with the host. Data services, manufacturing and serialization load on demand. The browser loads the designer on selection, and starts a disposable worker only for a requested or automatic comparison. No polling, service, migration, saved candidate list or draft autosave is required. An explicit save captures the selected manufacturing snapshot. Old local drafts remain recoverable.

The contour engine splits cut junctions, peels interior slits and checks one simple exterior per component. It rejects ambiguous outlines. Collision checks approximate Bézier reliefs with a 0.00005 inch control-hull tolerance and allow for approximation error. Manufacturing uses the original lines and cubic controls. Every contour candidate is checked for orientation, stock margins, clearance, crossings and containment before scoring. Only straight collinear cuts merge when sharing is enabled. Scores stay separate. With sharing disabled, the clearance override falls back to the slot width or board caliper. Trays use their own positive gap.

Search explores contact offsets, alternating rows, columns and split regions. Automatic flute selection allows quarter turns. Y permits 0 and 180 degrees, X permits 90 and 270. FEFCO 0300 Auto compares the existing separate and mixed grids with mixed contour candidates. Explicit Separate uses dedicated grids. Mixed candidates balance one base per lid. The placement layer accepts component pages independent of style. Future families with other component ratios will need corresponding job scoring.

Search is deterministic and bounded, with no guarantee of global optimality. A quick pass budgets 700 candidate placements and a deep pass adds 2,200. Browser deadlines are 2.5 and 6 seconds respectively. Grid yields above 100 skip the contour pass. The existing ceiling of 500 placements per page remains. Unsupported outlines retain a grid comparison with an explanation. There is no part-in-hole placement, arbitrary rotation or structural shortening. Physical material allowances remain provisional until trial folding.

## Reproduce

Run from the repository root with the locked dependencies installed. The output directory is optional and belongs to the test runner.

```powershell
node --import tsx --test shared/cartonStudio/tests/optimization.mjs
$env:CARTON_BENCHMARKS = Join-Path $env:TEMP 'carton-comparison'
$env:CARTON_STRATEGY = 'Balanced'
node --import tsx shared/cartonStudio/tests/benchmark.mjs
```

The 15 cases use 48 × 96 in sheets at a fixture price of $5 each. The sign cases describe the packaged products and use 0.25 in of extra length and width. Compare the paired SVGs, recommended snapshots and results.json. Timings vary with machine load. The [module checks](README.md) cover reference exports, permissions, revision history and browser downloads.

## Dependency review

No external algorithm code or new application dependency was incorporated. The original TypeScript approach keeps the same deterministic search available to the worker and the native API and avoids converting the master dieline to SVG for placement.

- [SVGnest](https://github.com/Jack000/SVGnest) provides no-fit polygons and genetic search. Its SVG workflow, randomized search and [older commit history](https://github.com/Jack000/SVGnest/commits/master/) would require adaptation for bounded, repeatable server and worker use.
- [polyclip-ts](https://github.com/luizbarboza/polyclip-ts) has [more recent activity](https://github.com/luizbarboza/polyclip-ts/commits/main/) than [polygon-clipping](https://github.com/mfogel/polygon-clipping/commits/main/). Both implement Boolean clipping. Neither solves placement or preserves native manufacturing entities by itself. These and SVGnest use the [MIT license](https://opensource.org/license/mit), which permits commercial redistribution with copyright and license notices.
- [Clipper2](https://github.com/AngusJohnson/Clipper2) offers robust clipping and offsets. The upstream repository was marked archived at review. Its native toolchains add a build or binding step. The [Boost license](https://www.boost.org/LICENSE_1_0.txt) permits commercial reuse with notice requirements and an object-code exception.
- [libnest2d](https://github.com/tamasmeszaros/libnest2d) is a C++ nesting library with [older upstream activity](https://github.com/tamasmeszaros/libnest2d/commits/master/) and LGPL obligations. Excluded under the project's copyleft constraint.
