# Find a Box

Open Carton Studio → Find a Box. Start with product dimensions or choose Import order line to read a single order through Carton Studio's existing scoped services. Applying a line copies its size and quantity and clears the previous product thickness, measured stack, pack count and piece weight. A linked material can supply product specifications. Select packaging stock independently. See [Production planning](PRODUCTION.md) for weight sources, UPS rules and shipping priorities. This never creates an order link.

## Finished and packed sizes

Ship flat is the default. Enter the full manufactured dimensions in Finished product. Inventory sheet and area weights always use that area. A half fold halves one selected axis and doubles nominal thickness, with no change to mass. A custom footprint requires both packed axes and a packed thickness or measured stack. Confirm customer permission for this job before running any non-flat plan. Changing the configuration clears its measurements and confirmation. A new product or order import returns to flat.

A measured packed stack divided by its sample count takes priority over a packed thickness override and then the theoretical thickness. Bulge adds a fixed height to each stack once. Leave it at zero when the sample already includes the extra height. For horizontal bulge, use custom packed dimensions or add clearance. A real trial should check score direction, print cracking, curvature and the loaded edge height.

Compare with ship flat runs one additional local search using original thickness and the same piece weight and limits. Folded measurements never supply a missing flat thickness. Review both layouts, including any remaining UPS triggers. For a non-flat run enter the incremental scoring and preparation cost per finished piece, including zero if none. The total stays incomplete if a cost is missing. Shipping is priced only through the optional negotiated comparison. The chosen plan opens independently in Designer. Permission applies to the original job only and does not approve the manufacturing design.

## Packing assumptions

- Finished length and width describe one flat product. A quarter turn swaps the packed axes before arranging stacks. Orientation of the board follows the selected profile. The search never stands products on edge.
- A measured sample overrides nominal thickness. Stack height scales linearly with the number of pieces. Choose the tallest stack as the limiting height when a pack is uneven.
- Clearances are totals added once to each inside axis, initially 0.25 in. Enter additional space for any internal padding or dividers. The maximum stack height applies to the contents before that clearance. The generator adds its own board and folded-layer allowances.
- Blank pieces per carton enables automatic sampling. An entered pack size fixes capacity, even when the entire order is smaller. Only the last carton may be partial. The packed limit applies to the heaviest carton actually shipped.
- Weights are pounds. Tare equals net board area per carton times the weight per square inch from the full profile sheet. A tray includes both parts. Missing product, sheet or supplies weight leaves packed weight unknown and prevents enforcing a weight limit. Declare zero when there are no supplies.
- Geometric fit is provisional. Trial fold on the actual stock, weigh a representative pack, check clearances, edge exposure, compression and safe handling. In particular, Center Joint without dust flaps has exposed corners. Restrict styles if closed corners or a particular closure are required.

## Estimates and ranking

Board cost comes from Carton Studio manufacturing metrics for the purchased sheets. A resized unlinked sheet needs its price confirmed. Linked stock keeps its inventory price and size limit. Machine time uses native path lengths, lifts and handling over all production sheets. Assembly seconds are provisional per completed carton and editable by style. Supply cost is per carton. The finished-piece denominator includes all pieces exactly once.

A positive sheet price, both hourly rates and per-carton supplies cost are required to compare totals. Rates and supplies can explicitly be zero. With incomplete costs the search ranks by sheets and handling and suppresses the lowest-cost award. Before adding per-job preference penalties, the practical score multiplies total or sheets by one plus 8% per additional stack, 25% per unit of stack height to shortest side ratio above one, and 12% times the unused capacity fraction. Equal scores favor lower total, fewer sheets, fewer cartons and shorter machine time. Each distinct winner has one card.

## Isolation and bounds

The lazy Finder view starts a module worker on submit. Up to eight rectangular arrangements, two orientations, 16 automatic pack sizes for one stack and seven per additional arrangement form the base sample. The search includes preferred sizes and even splits and may add up to 12 weight refinements per style. Limits and stock footprint precede native grid checks. The best practical option per feasible style plus distinct global leaders enter quick nesting. Only primary contenders get deep nesting. An optimized layout that raises the evaluated cost is discarded. These are sampled optima. A no-fit result applies to the sampled configurations.

Cancel, edits, unmount or a 30-second deadline terminate the worker. A selected design, layout choice and transient packing inputs go to Designer. Search data stays in tab memory. Saving and exporting use the existing design and revision schema. The chosen configuration, operator confirmation, finished dimensions, piece weight, stack inputs and arrangement travel with an intentional design save, revision or JSON export. Packed dimensions are derived from these inputs. Existing snapshots without packing information remain valid. Rates, rejected candidates and comparison results stay out of the saved record. No host routes, tables, polling or services were added.

## Reproduce

Run from the repository root with locked dependencies.

- `node --import tsx --test shared/cartonStudio/tests/finder.mjs shared/cartonStudio/tests/folding.mjs`
- `node --import tsx shared/cartonStudio/tests/folding-benchmark.mjs` exercises the illustrative 60 × 42 inch Coroplast job at 35, 40, 48 and 50 lb.
- `node --import tsx shared/cartonStudio/tests/finder-benchmark.mjs` (optionally set `CARTON_FINDER_REPORT` to a local JSON path)
- `npm run build` followed by `node --import tsx server/modules/cartonStudio/tests/browser.mjs` with a disposable local Carton Studio test database as described by the fixture. The browser test blocks outside requests and exercises the production build.
