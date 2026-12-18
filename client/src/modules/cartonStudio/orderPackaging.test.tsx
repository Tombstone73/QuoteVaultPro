/// <reference types="jest" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { User } from "@shared/cartonStudio/shared";
import OrderPanel from "./OrderPanel";
import { cartonKey, type CartonOrder } from "./orderData";
import { suggestSize } from "./suggestSize";

const mockUser: User = {
  id: "employee",
  name: "Operator",
  orgId: "org",
  organization: "Printer",
  role: "operator",
};
let mockEnabled = true;
jest.mock("./api", () => ({
  useCartonAccess: () => ({ data: { enabled: mockEnabled, user: mockUser } }),
  api: jest.fn(),
  scope: (user: User) => ["carton-studio", user.orgId, user.id],
}));
jest.mock("@/contexts/WorkspaceContext", () => ({
  WorkspaceLink: ({
    to,
    children,
  }: {
    to: string;
    children: React.ReactNode;
  }) => <a href={to}>{children}</a>,
}));
jest.mock("@/hooks/useCustomerSearch", () => ({
  useDebouncedValue: (value: string) => value,
}));

const line = {
  id: "line",
  description: "Signs",
  width: 36,
  height: 8,
  quantity: 9100,
};
const order: CartonOrder = {
  id: "print/job",
  number: "200",
  customerId: "customer",
  customer: "Wholesale",
  lines: [line],
  links: [
    {
      id: "pin",
      orderId: "print/job",
      orderNumber: "200",
      customerId: "customer",
      customer: "Wholesale",
      designId: "carton",
      number: "CS-00001",
      name: "Printed stack",
      revision: 2,
    },
  ],
};

test("operator stack and clearance produce the same draft from inches or millimeters", () => {
  const expected = {
    length: 36.25,
    width: 8.25,
    height: 8.5,
    quantity: 9100,
    pieces: 100,
  };
  expect(suggestSize(line, "in", "8.25", ".25", "100")).toEqual(expected);
  expect(
    suggestSize(
      { ...line, width: 8, height: 36 },
      "mm",
      "209.55",
      "6.35",
      "100",
    ),
  ).toEqual(expected);
  expect(line.width).toBe(36);
});

test("never uses finished dimensions without stack, pack and clearance", () => {
  expect(
    suggestSize({ ...line, width: null }, "in", "8.25", ".25", "100"),
  ).toBeNull();
  expect(suggestSize(line, "in", "", "0.25", "100")).toBeNull();
  expect(suggestSize(line, "in", "8.25", "0", "100")).toBeNull();
  expect(suggestSize(line, "in", "8.25", "0.25", "1.5")).toBeNull();
});

function view() {
  const cache = new QueryClient();
  cache.setQueryData(cartonKey(mockUser, "orders", order.id), order);
  const result = renderToStaticMarkup(
    <QueryClientProvider client={cache}>
      <OrderPanel orderId={order.id} />
    </QueryClientProvider>,
  );
  cache.clear();
  return result;
}

test("opens the linked revision and hides mutation controls from viewers", () => {
  expect(view()).toContain("Link existing design");
  mockUser.role = "viewer";
  const html = view();
  expect(html).toContain(
    "/carton-studio?orderId=print%2Fjob&amp;designId=carton&amp;revision=2",
  );
  expect(html).not.toContain("Unlink");
  expect(html).not.toContain("Link existing design");
});

test("disabled access hides cached order links", () => {
  mockEnabled = false;
  const html = view();
  expect(html).toContain("disabled");
  expect(html).not.toContain("Printed stack");
});

afterEach(() => {
  mockEnabled = true;
  mockUser.role = "operator";
});
