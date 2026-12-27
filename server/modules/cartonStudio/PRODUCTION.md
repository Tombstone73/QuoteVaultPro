# Production planning and shipping

## Scope and sources

These are local planning estimates for rectangular, corrugated US domestic parcels tendered with individual weights. Carrier rules live in `shared/cartonStudio/policy.ts`. The version identifies the guide used. Review it against the current service agreement before release, especially after a rate change.

- [UPS 2026 US Daily Rate and Service Guide, updated September 7](https://assets.ups.com/adobe/assets/urn%3Aaaid%3Aaem%3A356d938a-4f0a-4c71-b50e-bdd890f50b47/original/as/daily-rates-us#page=181) covers weights, precedence, dimensional handling, irregular sortation and minimums.
- [UPS charge corrections](https://www.ups.com/us/en/support/shipping-support/shipping-dimensions-weight/avoid-additional-shipping-fees) includes domestic large-package volume and weight criteria.
- [UPS measurement rules](https://www.ups.com/us/en/support/shipping-support/shipping-dimensions-weight) cover outside measurements, upward rounding and account divisors.
- [UPS demand guidance](https://www.ups.com/peaksurcharge) covers variable, time-sensitive charges. The local model never substitutes published charges for a negotiated quote.

Each outside dimension rounds upward to a whole inch. The longest side plus twice the other two defines combined size. The Daily divisor starts at 139. The organization may set its account divisor. Chargeable pounds use the larger of rounded scale weight, rounded dimensional pounds and the applicable floor. Package limits take precedence, then Large Package, then one Additional Handling category. A weight trigger takes priority over a dimensional handling minimum. The engine counts the last carton separately and avoids multiplying its surcharge across the order.

Titan's preferred 48 lb load and earlier alerts are editable in Settings. Earlier warnings never weaken the carrier rules. A preferred load or capacity is advisory. An explicit pack size, maximum weight, stack or outer-axis limit, construction, closure or protection requirement is mandatory. Missing weight inputs block a hard weight limit. When some components are unknown, a known minimum load can still trigger a warning. A physical maximum cannot be certified from the provisional exterior model.

Non-UPS modes keep weights and dimensions and omit UPS economics. This version excludes international, Simple Rate, Ground Saver, Ground with Freight Pricing, special contracts, shipment-level discounts and irregular packaging beyond the displayed risks. Check straps, shrink wrap, exposed product, protrusions and heavy-package marking separately. A carrier may apply additional fees.

## Materials and shop calibration

Only exact SKU or order-line material ID lookups reach Inventory. The module reads current active records for the actor's organization through the native staff registry. The shared weight normalizer checks the source unit and basis. Gauge and unrecognized or inconsistent values remain unknown. A per-unit inventory weight requires operator confirmation that the item is one finished piece. Area scaling assumes uniform material. Verify actual finished weight after mounting, printing and lamination.

Manual conversions accept lb/ft², g/m², pounds per full product sheet or weighed sample, and pounds per piece. A measured stack supersedes thickness. Direct weight overrides area or sample weight. Product measurements apply to the current job only. The selected product inputs are retained in its saved design and revision snapshots. The board profile separately owns actual caliper, full board sheet pounds, allowances and optional measured assembly seconds by construction. Settings and board calibrations reuse existing JSON profiles. No size combinations, sample searches or hypothetical shipment quotes are stored.

For each style, verify the sealed outside envelope at the widest points including seam and overlapping faces. The estimator compares score allowances with material layers and accounts for end returns, folded wings, overlap, locking bridges, air cells and telescoping lid fit. It never changes the cutting paths. Check a physical load on a scale and enter all measured exterior dimensions and full and partial weights in Designer to check a real package. Green indicates measured values within modeled standard thresholds only. Production approval and physical tests remain distinct design states.

## Optimization and rating

Hard constraints precede ranking. Bounded sampling includes even splits and preferred capacities and refines around weight thresholds using the generated blank's actual net board area. UPS ranking first compares parcel violations, then counts of large and handling parcels across the job. Among tied exposures it balances the packaging score with the square root of total billed pounds when available. This is a planning heuristic. The lowest-cost award covers packaging only. No clearance is reduced automatically. To compare a tighter fit, explicitly change the clearance only after verifying protection and rerun.

The optional comparison is a protected operation. Only an operator request can send up to three eligible primary plans of at most 20 parcels each to UPS. It uses the connected organization's credentials, a company-paid domestic UPS draft's sender, ship date and destination, and the host's UPS request builder and rate normalizer. The draft must have complete saved addresses and valid existing package data if present. Only negotiated USD responses are displayed. Test account results are examples. Confirm addresses and final rates in Fulfillment before purchasing. No address, saved package, fulfillment quote, customer charge, label or order association is changed. No carrier polling occurs.

## Regression checks

Run `node --import tsx --test shared/cartonStudio/tests/shipping.mjs shared/cartonStudio/tests/finder.mjs` and `node --import tsx shared/cartonStudio/tests/fit-benchmark.mjs`. Synthetic weights in the benchmark exercise 35, 40 and 50 lb mandatory limits. They are never loaded by the application. The local browser fixture runs on an isolated PostgreSQL schema with external network requests blocked. Test the actual negotiated comparison separately with a suitable authorized draft and connected account.
