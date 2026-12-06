// Only PH-owned destinations, never a URL supplied by a proposal or model.
const routes = ['/select-org?reviewed=1', '/settings/local-bridge?reviewed=1', '/dashboard'] as const;
export type NativeBrowserRoute = typeof routes[number];
export function isNativeBrowserRoute(value: unknown): value is NativeBrowserRoute {
  return routes.some(route => route === value);
}
