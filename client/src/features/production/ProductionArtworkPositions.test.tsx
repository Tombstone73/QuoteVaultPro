import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import type { ProductionOrderArtworkSummary } from "@/hooks/useProduction";
import { ProductionArtworkPositions } from "./ProductionArtworkPositions";

jest.mock("@/components/artwork/AuthenticatedArtworkThumbnail", () => ({
  AuthenticatedArtworkThumbnail: ({ alt, fileName }: { alt: string; fileName: string }) => <img alt={alt} data-file={fileName} />,
}));

function file(side: string, id = side): ProductionOrderArtworkSummary {
  return { side, id, orderLineItemId: "line", fileName: id, fileUrl: "", fileRecordId: id,
    thumbKey: null, previewKey: null, thumbnailUrl: null, isPrimary: false, thumbStatus: null, mimeType: "image/jpeg", sizeBytes: null };
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

test("single-sided work displays the Front and never invents a Back slot", () => {
  act(() => root.render(<ProductionArtworkPositions sides="Single-sided" artwork={[file("front")]} onPreview={() => undefined} />));
  expect(host.querySelector('[alt="Front artwork"]')?.getAttribute("data-file")).toBe("front");
  expect(host.textContent).not.toContain("Back");
});

test("double-sided positions use saved assignments in either upload order and open each side", () => {
  const preview = jest.fn();
  act(() => root.render(<ProductionArtworkPositions sides="Double-sided" artwork={[file("back"), file("front")]} onPreview={preview} />));
  const images = Array.from(host.querySelectorAll("img"));
  expect(images.map(image => image.getAttribute("data-file"))).toEqual(["front", "back"]);
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Preview back artwork"]')!.click());
  expect(preview).toHaveBeenCalledWith("back");
});

test("each missing side gets a placeholder, including when unassigned artwork exists", () => {
  const show = (files: ProductionOrderArtworkSummary[]) => act(() => root.render(
    <ProductionArtworkPositions sides="Double-sided" artwork={files} onPreview={() => undefined} />,
  ));
  show([file("front"), file("na")]);
  expect(host.querySelector('[aria-label="Back artwork missing"]')).not.toBeNull();
  show([file("back"), file("na")]);
  expect(host.querySelector('[aria-label="Front artwork missing"]')).not.toBeNull();
  show([file("na")]);
  expect(host.querySelectorAll('[aria-label$="artwork missing"]')).toHaveLength(2);
});

test("an explicit Both assignment identifies the same artwork in both positions", () => {
  act(() => root.render(<ProductionArtworkPositions sides="Double-sided" artwork={[file("both", "shared-file")]} onPreview={() => undefined} />));
  expect(host.querySelectorAll('img[data-file="shared-file"]')).toHaveLength(2);
  expect(host.textContent).toContain("Same as front");
});
