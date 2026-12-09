import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { jest, test, expect } from "@jest/globals";

const load = jest.fn<() => Promise<Blob>>();
const evidence = jest.fn(async () => ({json:async()=>({data:{text:'Page two',notice:'Text only',warnings:[]}})}));
jest.mock("@/lib/apiConfig", () => ({ apiUrl: (path: string) => path, resolveCanonicalApiRequestUrl: (path: string) => path }));
jest.mock("@/lib/queryClient", () => ({ apiFetchBlob: load, apiRequest:evidence }));
import { AssistantComposerInputs, AssistantImagePreviews } from "./AssistantComposerInputs";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test("saved conversation images load through authenticated blob access and release previews", async () => {
  load.mockResolvedValue(new Blob(["image"], { type: "image/png" }));
  const create = jest.fn(() => "blob:assistant-image");
  const revoke = jest.fn();
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: create });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revoke });
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<AssistantImagePreviews conversationId="conversation_1" attachments={[{ id: "image_1", fileName: "proof.png", mimeType: "image/png", sizeBytes: 5 }]} />));
  expect(load).toHaveBeenCalledWith("/api/assistant/conversations/conversation_1/attachments/image_1", { method: "GET" });
  expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:assistant-image");
  await act(async () => root.unmount());
  expect(revoke).toHaveBeenCalledWith("blob:assistant-image");
});

test("saved business documents remain available after conversation reload", async () => {
  load.mockClear();
  load.mockResolvedValue(new Blob(["%PDF-"], { type: "application/pdf" }));
  const download = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<AssistantImagePreviews conversationId="conversation_1" attachments={[{ id: "file_1", fileName: "purchase-order.pdf", mimeType: "application/pdf", sizeBytes: 1024 }]} />));
  expect(container.textContent).toContain("purchase-order.pdf");
  expect(container.textContent).toContain("1.0 KB");
  await act(async () => container.querySelector<HTMLButtonElement>("button")?.click());
  expect(load).toHaveBeenCalledWith("/api/assistant/conversations/conversation_1/attachments/file_1", { method: "GET" });
  expect(download).toHaveBeenCalled();
  container.querySelector<HTMLInputElement>('input[name="pages"]')!.value = '2';
  await act(async () => { container.querySelector('form')!.dispatchEvent(new Event('submit',{cancelable:true,bubbles:true})); });
  expect(evidence).toHaveBeenCalledWith('GET','/api/assistant/conversations/conversation_1/attachments/file_1?pages=2&view=inspect');
  expect(container.textContent).toContain('Page two');
  await act(async () => root.unmount());
  download.mockRestore();
});


test("pending conversation creation disables image selection without clearing the typed draft", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const addImages = jest.fn(() => null);
  await act(async () => root.render(<AssistantComposerInputs value="Keep this draft" onChange={() => undefined}
    disabled onAddImages={addImages} />));
  expect(container.querySelector<HTMLInputElement>('input[type="file"]')?.disabled).toBe(true);
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')?.disabled).toBe(true);
  expect(addImages).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

test("inspection click selects one of two ready PDFs and does not submit the form", async () => {
  const onInspect = jest.fn<(id:string)=>void>();
  const submit = jest.fn();
  const files = ["first.pdf", "selected.pdf"].map((name, index) => ({
    key: name, file: new File(["%PDF-"], name, {type:"application/pdf"}), previewUrl:"", conversationId:"conversation_1",
    attachment:{id:`file_${index+1}`,fileName:name,mimeType:"application/pdf" as const,sizeBytes:5},
    state:"ready" as const, progress:100, error:null,
  }));
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<form onSubmit={event=>{event.preventDefault();submit();}}><AssistantComposerInputs value="" onChange={()=>undefined} disabled={false} images={files} onInspectImage={onInspect}/></form>));
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(button=>button.textContent?.includes("Inspect attachment"));
  expect(buttons).toHaveLength(2);
  await act(async () => buttons[1].click());
  expect(onInspect).toHaveBeenCalledWith("file_2");
  expect(submit).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

test("saved attachment inspection identifies the selected PDF without downloading it", async () => {
  load.mockClear();
  const onInspect = jest.fn<(id:string)=>void>();
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<AssistantImagePreviews conversationId="conversation_1" attachments={[
    {id:"file_1",fileName:"other.pdf",mimeType:"application/pdf",sizeBytes:5},
    {id:"file_2",fileName:"selected.pdf",mimeType:"application/pdf",sizeBytes:5},
  ]} onInspect={onInspect}/>));
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(button=>button.textContent?.includes("Inspect attachment"));
  await act(async () => buttons[1].click());
  expect(onInspect).toHaveBeenCalledWith("file_2");
  expect(load).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
