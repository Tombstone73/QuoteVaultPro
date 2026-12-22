import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Simulate } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { UpsPayerFields, upsPayerDraft } from "./UpsPayerFields";
import { OrderFulfillmentPanel } from "./OrderFulfillmentPanel";
import { ShippingCarrierField } from "./ShippingCarrierField";

describe("OrderFulfillmentPanel customer address copy", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    jest.restoreAllMocks();
  });

  function customerAddressButton(): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll("button")).find((candidate) =>
      candidate.textContent?.includes("Use customer address"),
    );
    if (!button) throw new Error("Use customer address button was not rendered");
    return button;
  }

  it.each([
    { method: "pickup" as const, label: "Pickup notes" },
    { method: "ship" as const, label: "Shipping instructions" },
    { method: "deliver" as const, label: "Delivery instructions" },
  ])("Order Entry shows only the relevant $method controls and saves instructions", ({ method, label }) => {
    const onShippingInstructionsChange = jest.fn();
    act(() => root.render(
      <OrderFulfillmentPanel
        presentation="order-entry" mode="quote" parentType="quote"
        fulfillmentMethod={method} canEditOrder isEditingFulfillment
        shippingInstructions="Existing instructions"
        onShippingInstructionsChange={onShippingInstructionsChange}
      />,
    ));
    const instructions = container.querySelector("textarea")!;
    expect(instructions.value).toBe("Existing instructions");
    expect(container.textContent).toContain(label);
    expect(container.textContent?.includes("Ship To")).toBe(method === "ship");
    expect(container.textContent?.includes("Deliver to")).toBe(method === "deliver");
    expect(container.textContent?.includes("Shipping Price")).toBe(method === "ship");
    expect(container.textContent?.includes("Delivery Fee")).toBe(method === "deliver");
    expect(container.textContent).not.toContain("Packing Slip");
    expect(container.textContent).not.toContain("Shipments");
    act(() => { instructions.value = " Updated instructions "; Simulate.blur(instructions); });
    expect(onShippingInstructionsChange).toHaveBeenCalledWith("Updated instructions");
  });

  it("keeps default Quote fulfillment presentation unchanged", () => {
    act(() => root.render(<OrderFulfillmentPanel mode="quote" parentType="quote" fulfillmentMethod="ship" canEditOrder isEditingFulfillment />));
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.textContent).not.toContain("Bill UPS Transportation To");
    expect(container.textContent).toContain("Ship To");
  });

  it("offers one preferred carrier with Not Specified as the default and an Other name", () => {
    function OrderShippingFields() {
      const [carrier, setCarrier] = React.useState("");
      return <OrderFulfillmentPanel presentation="order-entry" mode="quote" fulfillmentMethod="ship" isEditingFulfillment
        shippingCarrierFields={<ShippingCarrierField label="Preferred Shipping Carrier" value={carrier} onChange={setCarrier} />}
        upsBillingFields={carrier === "UPS" ? <UpsPayerFields value={{ mode: "company" }} onChange={jest.fn()} /> : undefined} />;
    }
    act(() => root.render(<OrderShippingFields />));
    const selector = Array.from(container.querySelectorAll("label")).find(label => label.textContent?.startsWith("Preferred Shipping Carrier"))!.querySelector("select")!;
    expect(selector.value).toBe("Not Specified");
    expect(Array.from(selector.options).map(option => option.value)).toEqual(["Not Specified", "UPS", "FedEx", "USPS", "Other"]);
    expect(container.textContent).not.toContain("Bill UPS Transportation To");
    act(() => { selector.value = "UPS"; Simulate.change(selector); });
    expect(container.textContent).toContain("Bill UPS Transportation To");
    act(() => { selector.value = "Other"; Simulate.change(selector); });
    expect(container.textContent).not.toContain("Bill UPS Transportation To");
    const name = Array.from(container.querySelectorAll("label")).find(label => label.textContent === "Carrier name")!.querySelector("input")!;
    act(() => { name.value = "Regional Freight"; Simulate.change(name); });
    expect(name.value).toBe("Regional Freight");
    expect(selector.value).toBe("Other");
  });

  it("defaults to our account, revealing separate account details only when selected", () => {
    const onChange = jest.fn();
    act(() => root.render(
      <OrderFulfillmentPanel presentation="order-entry" mode="quote" fulfillmentMethod="ship" isEditingFulfillment
        upsBillingFields={<UpsPayerFields value={{ mode: "company" }} onChange={onChange} />} />,
    ));
    const payer = container.querySelector("fieldset select") as HTMLSelectElement;
    expect(payer.value).toBe("company");
    expect(container.querySelector("input[name=ups-billing-account]")).toBeNull();
    act(() => { payer.value = "customer"; Simulate.change(payer); });
    expect(onChange).toHaveBeenCalledWith({ mode: "third_party", postalCode: "", country: "US" });
  });

  it("reopens the saved customer billing fields without exposing the full account", () => {
    const saved = { mode: "receiver" as const, accountLast4: "A2B3", country: "US", postalCode: "90210" };
    act(() => root.render(<UpsPayerFields value={upsPayerDraft(saved)} saved={saved} onChange={jest.fn()} />));
    const account = container.querySelector("input[name=ups-billing-account]") as HTMLInputElement;
    expect(account.value).toBe("");
    expect(account.placeholder).toContain("A2B3");
    expect(container.textContent).toContain("Leave the account number blank");
    expect(Array.from(container.querySelectorAll("input")).map(input => input.value)).toEqual(["", "90210", "US"]);
  });

  it("stages Quote Ship To fields on input without waiting for blur", () => {
    const onShipToChange = jest.fn();
    act(() => root.render(
      <OrderFulfillmentPanel mode="quote" parentType="quote" fulfillmentMethod="ship"
        canEditOrder isEditingFulfillment onShipToChange={onShipToChange} />,
    ));
    const inputFor = (label: string) => {
      const labelNode = Array.from(container.querySelectorAll("label")).find((node) => node.textContent === label);
      const input = labelNode?.parentElement?.querySelector("input");
      if (!input) throw new Error(`${label} input was not rendered`);
      return input;
    };
    act(() => {
      const address = inputFor("Address 1");
      address.value = "42 QA Lane";
      Simulate.change(address);
      const postalCode = inputFor("Postal Code");
      postalCode.value = "46032";
      Simulate.change(postalCode);
    });
    expect(onShipToChange).toHaveBeenCalledWith({ address1: "42 QA Lane" });
    expect(onShipToChange).toHaveBeenCalledWith({ postalCode: "46032" });
  });

  it("copies the customer shipping address into Ship To", () => {
    const onShipToChange = jest.fn();
    act(() => root.render(
      <OrderFulfillmentPanel
        mode="quote"
        parentType="quote"
        fulfillmentMethod="ship"
        canEditOrder
        isEditingFulfillment
        shipToData={{}}
        onShipToChange={onShipToChange}
        defaultCustomer={{
          companyName: "Acme",
          shippingStreet1: "10 Ship St",
          shippingCity: "Tampa",
          shippingState: "FL",
          shippingPostalCode: "33602",
        }}
      />,
    ));

    act(() => customerAddressButton().click());
    expect(onShipToChange).toHaveBeenCalledWith(expect.objectContaining({
      company: "Acme",
      address1: "10 Ship St",
      city: "Tampa",
      state: "FL",
      postalCode: "33602",
    }));
  });

  it("does not overwrite a manually entered blind-ship address without confirmation", () => {
    const onShipToChange = jest.fn();
    const confirm = jest.spyOn(window, "confirm").mockReturnValue(false);
    act(() => root.render(
      <OrderFulfillmentPanel
        mode="quote"
        parentType="quote"
        fulfillmentMethod="ship"
        canEditOrder
        isEditingFulfillment
        shipToData={{ address1: "Blind Ship Destination" }}
        onShipToChange={onShipToChange}
        defaultCustomer={{ shippingStreet1: "10 Ship St", shippingCity: "Tampa" }}
      />,
    ));

    act(() => customerAddressButton().click());
    expect(confirm).toHaveBeenCalled();
    expect(onShipToChange).not.toHaveBeenCalled();
  });
});
