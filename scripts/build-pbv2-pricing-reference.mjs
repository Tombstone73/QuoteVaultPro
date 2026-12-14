import { writeFileSync } from "node:fs";
import { buildPbv2PricingReference } from "./pbv2-pricing-reference.mjs";

writeFileSync("dist/pbv2-pricing-reference.json", JSON.stringify(buildPbv2PricingReference()));
