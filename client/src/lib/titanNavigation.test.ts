import { describe, expect, test } from "@jest/globals";
import { filterNavByRole, NAV_CONFIG } from "./titanNavigation";

function visibleSection(sectionKey: string, role: string, isPlatformAdmin = false, isPlatformDeveloper = false) {
  return filterNavByRole(NAV_CONFIG, role, undefined, isPlatformAdmin, isPlatformDeveloper)
    .find((section) => section.sectionKey === sectionKey);
}

function itemIds(sectionKey: string, role: string, isPlatformAdmin = false, isPlatformDeveloper = false): string[] {
  return visibleSection(sectionKey, role, isPlatformAdmin, isPlatformDeveloper)?.items.map((item) => item.id) ?? [];
}

describe("Titan navigation platform placement", () => {
  test("shows Bulk File Renamer in Tools only while the tenant flag is enabled", () => {
    expect(visibleSection("tools", "member")).toBeUndefined();
    expect(filterNavByRole(NAV_CONFIG, "member", { filePrefixToolsEnabled: true })
      .find((section) => section.sectionKey === "tools")?.items.map((item) => item.id))
      .toEqual(["bulk-file-renamer"]);
    expect(filterNavByRole(NAV_CONFIG, "member", { filePrefixToolsEnabled: false })
      .some((section) => section.sectionKey === "tools")).toBe(false);
  });
  test("places Ink Master and Carton Studio under Mini Apps at the bottom of System for staff", () => {
    for (const role of ["owner", "admin", "manager", "member"]) {
      const items = visibleSection("system", role)?.items ?? [];
      expect(items.at(-1)).toEqual(expect.objectContaining({ id: "carton-studio", name: "Carton Studio", path: "/carton-studio" }));
      expect(items.at(-2)).toEqual(expect.objectContaining({
        id: "ink-master", name: "Ink Master", path: "/mini-apps/ink-master", groupLabel: "Mini Apps",
      }));
    }
  });
  test("shows QuickBooks under Accounting for organization Admin and Owner only", () => {
    const adminAccounting = visibleSection("accounting", "admin");
    const ownerAccounting = visibleSection("accounting", "owner");
    const memberAccounting = visibleSection("accounting", "member");

    expect(adminAccounting?.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: "quickbooks", path: "/settings/integrations" })]));
    expect(ownerAccounting?.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: "quickbooks", path: "/settings/integrations" })]));
    expect(memberAccounting?.items).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "quickbooks" })]));
  });
  test("shows the Admin Settings entries for the organization Admin role", () => {
    expect(itemIds("system", "admin")).toEqual(expect.arrayContaining(["settings", "users", "customer-portal"]));
  });

  test("places Customer Portal in System settings rather than Sales and preserves its admin/owner restriction", () => {
    expect(itemIds("sales", "admin")).not.toContain("customer-portal");
    expect(itemIds("system", "admin")).toContain("customer-portal");
    expect(itemIds("system", "owner")).toContain("customer-portal");
    expect(itemIds("system", "employee")).not.toContain("customer-portal");
  });

  test("shows Product Planning under Platform for existing allowed product-planning users", () => {
    expect(itemIds("platform", "admin")).toContain("product-planning");
    expect(itemIds("system", "admin")).not.toContain("product-planning");
  });

  test("shows Bug Reports under Platform for existing allowed bug-report users", () => {
    expect(itemIds("platform", "admin")).toContain("bug-reports");
    expect(itemIds("system", "admin")).not.toContain("bug-reports");
  });

  test("hides restricted Platform entries from tenant users without access", () => {
    expect(itemIds("platform", "employee")).toEqual([]);
  });

  test("keeps Platform Tools platform-admin/developer only", () => {
    expect(itemIds("platform", "admin")).not.toContain("platform-tools");
    expect(itemIds("platform", "employee", false, true)).toContain("platform-tools");
    expect(itemIds("platform", "employee", true, false)).toContain("platform-tools");
  });
});
