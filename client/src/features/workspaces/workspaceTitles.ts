import { matchPath } from "react-router-dom";
import { ROUTES } from "@/config/routes";
import { fulfillmentShipmentDetailRoute, fulfillmentWorkspaceRoute } from "@shared/fulfillmentNavigation";
import { workspacePathname, type WorkspaceMatch } from "./workspaceRoutes";

const recordNames = { order: "Order", quote: "Quote", customer: "Customer", "purchase-order": "Purchase Order" };
const routeTitles = [
  [fulfillmentWorkspaceRoute, "Loading Fulfillment"],
  [fulfillmentShipmentDetailRoute, "Loading Shipment"],
  [`${fulfillmentShipmentDetailRoute}/manifest`, "Shipment Manifest"],
  [ROUTES.admin.catalogMigrationLab, "Product Intake"],
  [ROUTES.admin.productIntakeReview(":sessionId"), "Product Intake Review"],
  [ROUTES.invoices.detail(":id"), "Loading Invoice"],
  ["/products/:productId/edit", "Loading Product"],
  ["/products/:productId/builder-v2", "Product Builder"],
  ["/contacts/:id", "Contact"],
  ["/vendors/:id", "Vendor"],
  ["/materials/:id", "Material"],
  ["/materials/families/:familyId", "Material Family"],
  ["/product-planning/work-items/:id", "Planning Work Item"],
  ["/production/jobs/:jobId", "Production Job"],
  ["/jobs/:id", "Job"],
  ["/reports/:reportId", "Report"],
  ["/portal", "Portal Home"],
  ["/portal/orders/:id", "Order"],
  ["/portal/invoices/:id", "Invoice"],
  ["/portal/quotes/:id", "Quote"],
] as const;

export function workspaceRouteTitle(pathname: string, match: WorkspaceMatch | null, nextDraftNumber: () => number) {
  if (match?.isNew) return match.family === "purchase-order"
    ? "New Purchase Order"
    : `New ${recordNames[match.family]} ${nextDraftNumber()}`;
  if (match) return `Loading ${recordNames[match.family]}`;
  const route = routeTitles.find(([pattern]) => matchPath(pattern, pathname));
  if (route) return route[1];
  return workspacePathname(pathname).split("/").filter(Boolean)
    .filter(part => !/^[\da-f]{8}-(?:[\da-f]+-)+[\da-f]+$/i.test(part))
    .map(part => part.replace(/(^|-)[a-z]/g, word => word.replace("-", " ").toUpperCase()))
    .join(" · ") || "Workspace";
}

export function workspaceNumberTitle(label: string, reference: string | number | null | undefined, isLoading: boolean) {
  const number = reference?.toString().trim();
  if (number) return `${label}${label === "Fulfillment" ? " ·" : ""} #${number.replace(/^#/, "")}`;
  return isLoading ? `Loading ${label}` : `${label} unavailable`;
}
