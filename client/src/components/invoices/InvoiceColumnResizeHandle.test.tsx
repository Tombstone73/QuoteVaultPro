import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { InvoiceColumnResizeHandle } from "./InvoiceColumnResizeHandle";

function pointer(type: string, clientX: number) {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX });
  Object.defineProperty(event, "pointerId", { value: 7 });
  return event;
}

test.each([["right", 1], ["left", -1]] as const)("%s edge drag previews and commits without activating sort", (edge, direction) => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  const sort = jest.fn();
  const preview = jest.fn();
  const commit = jest.fn();
  act(() => root.render(
    <div onClick={sort}>
      <InvoiceColumnResizeHandle label="Customer" width={220} edge={edge} onPreview={preview} onCommit={commit} />
    </div>,
  ));
  const handle = host.querySelector('[role="separator"]') as HTMLElement;

  act(() => {
    handle.dispatchEvent(pointer("pointerdown", 100));
    window.dispatchEvent(pointer("pointermove", 100 + 25 * direction));
  });
  expect(preview).toHaveBeenLastCalledWith(245);
  expect(commit).not.toHaveBeenCalled();

  act(() => {
    window.dispatchEvent(pointer("pointerup", 100 + 30 * direction));
    handle.click();
  });
  expect(commit).toHaveBeenLastCalledWith(250);
  expect(sort).not.toHaveBeenCalled();

  act(() => root.unmount());
  host.remove();
});

test.each([["right", "ArrowRight"], ["left", "ArrowLeft"]] as const)("%s edge keyboard resizing commits without sorting", (edge, key) => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const sort = jest.fn();
  const commit = jest.fn();
  act(() => root.render(
    <div onKeyDown={sort}>
      <InvoiceColumnResizeHandle label="Customer" width={220} edge={edge} onPreview={() => {}} onCommit={commit} />
    </div>,
  ));
  const handle = host.querySelector('[role="separator"]') as HTMLElement;
  act(() => handle.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  expect(commit).toHaveBeenCalledWith(230);
  expect(sort).not.toHaveBeenCalled();
  act(() => root.unmount());
  host.remove();
});
