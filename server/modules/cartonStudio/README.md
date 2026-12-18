# Carton Studio

Carton Studio runs at `/carton-studio`. Organizations start enabled. An owner or administrator can disable it in its Settings and re-enable it from the same route. Disabling preserves historical data. Staff operations and the order panel check access on the server. The navigation entry remains reachable for recovery.

## Boundaries

- `shared/cartonStudio` owns the strict portable schemas, geometry, nesting, costing, manufacturing serializers and frozen files. These packages need no ERP, React, database or server runtime. Keep existing fixture bytes intact.
- `client/src/modules/cartonStudio` owns the lazy workstation, scoped styles, local draft recovery, queries, operator controls and the order panel. The host registers navigation and a route and mounts a collapsed panel on orders.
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
