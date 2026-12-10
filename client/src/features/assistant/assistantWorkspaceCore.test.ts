import { assistantComposerHelper, assistantConversationLabel, buildSafeAssistantContext, captureShipmentRateContext, getAssistantPreferenceKey, isAssistantShortcut, preserveConversationState, resolveAssistantPresentation, shouldEnableAssistantForRoute, visibleAssistantConversations } from "./assistantWorkspaceCore";

describe("assistant workspace core", () => {
  const capability = {
    enabled: true,
    conversationsEnabled: true,
    toolsEnabled: false as const,
    writeActionsEnabled: false as const,
    externalResearchEnabled: false as const,
    assistantVersion: "stage-1",
    unavailableReason: null,
    actorScope: { userId: "user-1", organizationId: "org-1" },
  };

  it("uses the server-provided actor scope for layout preferences", () => {
    expect(getAssistantPreferenceKey(capability)).toBe("printershero:assistant:layout:user-1:org-1");
    expect(getAssistantPreferenceKey()).toBeNull();
  });

  it("keeps portal routes out of the assistant feature", () => {
    expect(shouldEnableAssistantForRoute(true, false, "/orders")).toBe(true);
    expect(shouldEnableAssistantForRoute(true, true, "/portal/orders")).toBe(false);
    expect(shouldEnableAssistantForRoute(false, false, "/orders")).toBe(false);
  });

  it("uses fullscreen rather than an unusable floating or side dock on mobile", () => {
    expect(resolveAssistantPresentation(true, "floating")).toBe("fullscreen");
    expect(resolveAssistantPresentation(true, "dock_left")).toBe("fullscreen");
    expect(resolveAssistantPresentation(true, "dock_bottom")).toBe("dock_bottom");
  });

  it.each(["floating", "dock_left", "dock_right", "dock_bottom", "minimized", "fullscreen"] as const)("keeps %s presentation deterministic across desktop and mobile", (presentation) => {
    expect(resolveAssistantPresentation(false, presentation)).toBe(presentation);
    expect(resolveAssistantPresentation(true, presentation)).toBe(["floating", "dock_left", "dock_right"].includes(presentation) ? "fullscreen" : presentation);
  });

  it("preserves the draft and selected conversation while presentation changes", () => {
    expect(preserveConversationState({ activeConversationId: "conversation-1", draft: "Keep this draft" }, {})).toEqual({ activeConversationId: "conversation-1", draft: "Keep this draft" });
  });

  it("shows one active empty chat while retaining non-empty history", () => {
    const conversations = [
      { id: "empty_old", title: "New conversation", lastMessagePreview: null },
      { id: "used", title: "Current Order Summary", lastMessagePreview: "Order summary" },
      { id: "empty_active", title: "New conversation", lastMessagePreview: null },
    ];
    expect(visibleAssistantConversations(conversations, "empty_active").map((conversation) => conversation.id))
      .toEqual(["used", "empty_active"]);
    expect(assistantConversationLabel("New conversation")).toBe("New chat");
    expect(assistantConversationLabel("T3 Signs Lookup")).toBe("T3 Signs Lookup");
  });

  it("uses compact dock helper text while keeping the full requirement accessible", () => {
    expect(assistantComposerHelper("Lookups require a preview and dedicated confirmation.", "dock_right"))
      .toEqual({ text: "Lookups + confirmed actions", fullText: "Lookups require a preview and dedicated confirmation.", compact: true });
    expect(assistantComposerHelper("Full helper", "dock_bottom"))
      .toEqual({ text: "Full helper", fullText: "Full helper", compact: false });
  });

  it("only handles Ctrl/Cmd+J outside editable controls, leaving global search untouched", () => {
    const input = document.createElement("input");
    expect(isAssistantShortcut({ ctrlKey: true, metaKey: false, key: "j", target: input })).toBe(false);
    expect(isAssistantShortcut({ ctrlKey: true, metaKey: false, key: "k", target: document.body })).toBe(false);
    expect(isAssistantShortcut({ ctrlKey: false, metaKey: true, key: "J", target: document.body })).toBe(true);
  });

  it("captures only visible diagnostics belonging to the active shipment", () => {
    const scope = { shipmentId: "first", blockers: ["manual_tracking_number_missing"], savedUnitsInRatedBoxes: 3000, ratedBoxCount: 1, unsavedShipmentEdits: true };
    const node = document.createElement("div");
    node.dataset.assistantShipmentRates = JSON.stringify(scope);
    jest.spyOn(node, "getClientRects").mockReturnValue([{ width: 1, height: 1 }] as unknown as DOMRectList);
    document.body.append(node);
    try {
      const first = buildSafeAssistantContext("/fulfillment/shipments/first", "Shipment");
      const second = buildSafeAssistantContext("/fulfillment/shipments/second", "Shipment");
      expect(captureShipmentRateContext(first, document)).toMatchObject({ shipmentRateAction: scope, unsavedChanges: true });
      expect(captureShipmentRateContext(second, document).shipmentRateAction).toBeUndefined();
      node.hidden = true;
      expect(captureShipmentRateContext(first, document).shipmentRateAction).toBeUndefined();
    } finally { node.remove(); }
  });

  it("collects only validated route context and never infers unsupported entities", () => {
    expect(buildSafeAssistantContext("/orders/order_1", "Order")).toMatchObject({ contextVersion: "v1", entityType: "order", entityId: "order_1", selectedRecordIds: [], activeFilters: [], unsavedChanges: false });
    expect(buildSafeAssistantContext("/materials/unsafe value", "Materials")).toMatchObject({ entityType: "unknown" });
    expect(buildSafeAssistantContext("/portal/orders/1", "Portal").entityId).toBeUndefined();
    expect(buildSafeAssistantContext("/fulfillment/orders/ord_15", "Fulfillment")).toMatchObject({ entityId: "ord_15", entityType: "order" });
    expect(buildSafeAssistantContext("/fulfillment/shipments/sh_15", "Shipment")).toMatchObject({ entityType: "shipment", entityId: "sh_15" });
  });
});
