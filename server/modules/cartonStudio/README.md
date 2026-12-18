# Carton Studio

Carton Studio runs at `/carton-studio`. Organizations start enabled. An owner or administrator can disable it in its Settings and re-enable it from the same route. Disabling preserves historical data. Staff operations and the order panel check access on the server. The navigation entry remains reachable for recovery.

See [Sheet optimization](NESTING.md) for contour safety, strategies, limits, benchmarks and the dependency review.

See [Folders and locking mailers](FOLDERS.md) for the 04-series catalog, provisional layer model, shop checks and regression tests.

## Boundaries

- `shared/cartonStudio` owns the strict portable schemas, geometry, nesting, costing, manufacturing serializers and frozen files. These packages need no ERP, React, database or server runtime. Keep existing fixture bytes intact.
- `client/src/modules/cartonStudio` owns the lazy workstation, scoped styles, recovery of older drafts, queries, operator controls and the order panel. The host registers navigation and a route and mounts a collapsed panel on orders.
- `server/modules/cartonStudio` owns the native HTTP adapters, registry definitions, persistence, authorization, audit and ERP lookups. The host registers this module once. Reads and protected actions use the same services for staff and New Chat. Role checks use the active organization. Members can read, employees and managers can save and link, and owners and administrators can manage settings and profiles.
- The module owns six tables in additive migration `0302_carton_studio` in the central V2 migration chain. Existing users, organizations, orders, customers and inventory are referenced by ID. Only an explicit change writes a record. There is no scheduled work.

An organization transaction lock serializes writes. The expected head revision protects against lost updates. Each saved revision holds its geometry and cost, including on order links. Restoring creates a new head without approval. For future engine changes retain readers for historical schema versions. Keep exports deterministic and render historical pages from stored paths.

Inventory provides sheet costs, supplier and SKU for linked profiles. Correct missing purchase conversions in Inventory before linking. Unlinked boards use operator estimates. Creating a design or linking a revision never books inventory, changes charges, releases work or purchases stock.

## Portable import

In the standalone app export the desired revision as JSON. In the correct PrintersHero organization use the library import to create a new design. Import accepts a matching versioned manufacturing snapshot, verifies it against the engine and clears testing, approval and external inventory references. Use Material Profiles to import the material from the same file or a profile JSON, verify calibration and link it to local inventory if appropriate. Historical names and job text do not create order links. Pin specific revisions to orders explicitly.

## Independent checks

From the repository root after installing the locked dependencies, run the following in PowerShell. The two database checks require TEST_DATABASE_URL pointing to a disposable loopback PostgreSQL test database. They use random schemas, small substitute ERP tables and fixture authentication. The browser uses a loopback listener and blocks external traffic.

```powershell
$env:NODE_OPTIONS='--experimental-vm-modules --max-old-space-size=8192'
node node_modules/jest/bin/jest.js --runInBand --testMatch='**/*.test.ts' --runTestsByPath shared/cartonStudio/tests/manufacturing.node.test.ts
npm.cmd run test:client -- --runInBand --testMatch="**/client/**/*.test.tsx" --runTestsByPath client/src/modules/cartonStudio/access.test.tsx client/src/modules/cartonStudio/orderPackaging.test.tsx
npm.cmd run db:migrations:v2:preflight
node --import tsx --test server/modules/cartonStudio/tests/native.integration.mjs
npm.cmd run build
node --import tsx server/modules/cartonStudio/tests/browser.mjs
```

The browser test requires Chrome and saves screenshots in `test-results/carton-studio` or CARTON_SCREENSHOTS. Real DEV authentication, cloud migrations and physical cutting require separate evidence.

## Center Joint

Choose **New Design → Center Joint** and select **With dust flaps** (CJ-D) or **Without dust flaps** (CJ-N). These designs have no glue tab. Their initial inside dimensions and effective folded allowances reproduce the supplied reference cases. A default order starts at one carton. Set the required quantity, clearance, board and orientation for the job.

Enter the usable internal length, width and height at the tightest occupied points. These measurements include any desired product clearance. The effective score allowances already compensate for folded layers. Caliper is recorded separately and sets the gap between blanks with common-line cutting off. Adding caliper to the allowances again would double count those layers.

Under **Material Profiles → Edit → Center Joint allowances**, save separate defaults for each style on each stock. **Advanced settings** in a design changes only that design. Each snapshot stores the active version 1 allowance profile, engine version, design inputs and manufactured paths. The staff API uses the existing design operations and style filters. The portable schema keeps standard carton fields for 0201–0203 only.

The reference stock and folded clearance remain unconfirmed. The two-inch returns and five-inch dust reach are editable job assumptions. Make samples of both styles using identical stock and inside dimensions. Measure actual caliper, the tightest side and corner clearances, the clear height beneath each end return and at the center, and the loaded seam gap. Record the measurements and corrections in the trial notes. Verify the revised folds before marking the stock and style measured. Physical testing and design approval remain separate manual actions.

The supplied README, comparison and unmodified JSON fixtures are under `shared/cartonStudio/tests/centerJoint`. Run the following from the repository root. The existing database and browser commands above also exercise Center Joint. The browser test retains downloaded exports next to its screenshots.

```powershell
node shared/cartonStudio/tests/centerJoint/check.mjs
node --import tsx --test shared/cartonStudio/tests/centerJoint/manufacture.mjs
```

## Trays · FEFCO 0300

Choose **New Design → Trays → FEFCO 0300**. Enter the usable inside base dimensions and choose a board. Both parts start with the same nominal height. Clear **Match base height** to specify a different nominal lid height. The inspector reports the adjusted walls separately. **Advanced settings** shows the floor score spans and allows job adjustments. Selecting a board loads its own allowances. The seven effective allowances are editable under **Material Profiles → FEFCO 0300** and are captured with the design. The fallback is the B-flute trial profile, including for an unconfigured board. No automatic caliper increment is added.

The supplied 24 × 18 × 3 and 12 × 9 × 5 inch reference pairs confirm the measured score spacing, taper and reliefs. These allowances remain provisional. Trial fold both parts on the actual board. Measure the usable inside, corners, cover depth and sliding fit under load. Record stock, scoring and measured clearances in operator notes. Mark physical testing manually for the tested revision. Structural changes clear this status.

**Sheet & order** sets the edge margin, positive inter-blank gap, flute direction and plan. The order target is order pieces divided by pieces per carton, rounded up. For individual part runs it is the requested part count. In set plans, each set needs one base and one lid. Separate runs round each sheet count up independently. Mixed runs repeat a single permitted layout. Full sheets can produce spare parts. The complete set count is the smaller production total. The original Auto grid compares long-run throughput, favoring mixed on a tie. Balanced optimization compares full sheets for the requested job. Changes to order quantity can replan optimized jobs. Board cost is full sheets multiplied by price, divided by the requested count for unit cost. Stock area and net area in the portable snapshot are square inches.

Select **Base**, **Lid** or a sheet in the preview before exporting. API modes `base` and `lid` return individual parts. `sheet` returns the current layout or the first sheet of a separate plan. `lidSheet` returns the second layout of a separate plan. Legacy `blank` is the base except for a lid-only run. JSON always includes the entire revision. The original Bézier controls survive translation and rotation and are encoded as PDF cubics, SVG paths and planar clamped degree-three DXF splines. Check that the cutter imports splines before production.

The original reference notes and fixtures are in `shared/cartonStudio/tests/tray0300`. The checks use inches, bottom-left coordinates and a tolerance under 0.00002 in, including controls. Run `node --import tsx shared/cartonStudio/tests/tray0300/manufacture.mjs` for the original comparisons, actual file parsing, closed contours, areas, rotations and set costs. The native database and Chrome tests above also cover paired revisions, downloaded files and manual testing status.
