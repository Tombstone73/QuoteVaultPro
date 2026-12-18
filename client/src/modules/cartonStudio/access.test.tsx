/// <reference types="jest" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { User } from "@shared/cartonStudio/shared";
import CartonStudioPage from "./index";
import { scope } from "./api";

const mockUser: User = {
  id: "staff",
  name: "Production",
  orgId: "org",
  organization: "Print Shop",
  role: "operator",
};
let mockEnabled = false;
jest.mock("./shell.css", () => ({}));
jest.mock("./controls.css", () => ({}));
jest.mock("@/hooks/useActiveOrganizationRole", () => ({
  useActiveOrganizationRole: () => ({
    activeOrgId: mockUser.orgId,
    isInternalUser: true,
  }),
}));
jest.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: mockUser }) }));
jest.mock("@/lib/queryClient", () => ({ apiFetch: jest.fn() }));
jest.mock("@/features/workspaces/WorkspaceTitle", () => ({
  useWorkspaceTitle: jest.fn(),
}));
jest.mock("@/contexts/WorkspaceContext", () => ({
  useWorkspaceSearchParams: () => [
    new URLSearchParams("orderId=42&designId=A&revision=4"),
  ],
  useWorkspaceDom: () => ({ active: true }),
}));
jest.mock("./Studio", () => ({
  __esModule: true,
  default: (props: { orderId: string; designId: string; revision: string }) => (
    <div>{[props.orderId, props.designId, props.revision].join("/")}</div>
  ),
}));

function render() {
  const cache = new QueryClient();
  cache.setQueryData([...scope(mockUser), "access"], {
    enabled: mockEnabled,
    user: mockUser,
  });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={cache}>
      <CartonStudioPage />
    </QueryClientProvider>,
  );
  cache.clear();
  return html;
}

afterEach(() => {
  mockEnabled = false;
  mockUser.role = "operator";
});
test("disabled organizations do not mount the designer or show operators the activation action", () => {
  expect(render()).toContain("disabled for Print Shop");
  expect(render()).not.toContain("Enable Carton Studio");
  expect(render()).not.toContain("42/A/4");
  mockUser.role = "admin";
  expect(render()).toContain("Enable Carton Studio for Print Shop");
});
test("deep links preserve the order and immutable revision when enabled", () => {
  mockEnabled = true;
  expect(render()).toContain("42/A/4");
});
test("editor caches are distinct for each user and organization", () => {
  expect(scope(mockUser)).not.toEqual(scope({ ...mockUser, orgId: "other" }));
  expect(scope(mockUser)).not.toEqual(scope({ ...mockUser, id: "other" }));
});
