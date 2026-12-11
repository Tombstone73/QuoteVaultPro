import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, jest, test } from "@jest/globals";
import { apiFetch } from "@/lib/queryClient";
import { InvoiceEmailSendDialog } from "./InvoiceEmailSendDialog";

jest.mock("@/lib/queryClient", () => ({ apiFetch: jest.fn() }));
jest.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: jest.fn() }) }));

const invoiceId = "disposable-invoice";
const url = "/api/invoices/" + invoiceId;
const draftKey = ["invoices", invoiceId, "email-draft"];
const draft = { subject: "Invoice 123 for your records", message: "Please find the invoice attached." };
const recipients = ["billing@example.invalid", "office@example.invalid", "owner@example.invalid"].map((email) => ({
  email, name: email, source: "billing_contact",
}));
const reply = (data: unknown, status = 200) => ({
  ok: status < 300, status, json: async () => ({ data }),
}) as Response;

function SendFixture() {
  const [open, setOpen] = useState(false);
  return <InvoiceEmailSendDialog invoiceId={invoiceId} open={open} onOpenChange={setOpen} trigger={<button>Resend</button>} />;
}

test("reopening with an identical fresh draft restores compose and sends one queue request", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const transport = jest.mocked(apiFetch);
  let draftRequests = 0;
  let finishReopen!: (response: Response) => void;
  const reopen = new Promise<Response>((resolve) => { finishReopen = resolve; });
  transport.mockImplementation(async (path, options) => {
    if (path === url + "/email-draft") {
      draftRequests += 1;
      if (draftRequests === 2) return reopen;
      if (draftRequests === 3) return reply({ ...draft, message: "A newer server default." });
      return reply({ ...draft });
    }
    if (path === url + "/email-recipients") return reply({ recipients, defaultRecipient: recipients[0] });
    if (path === url + "/send" && options?.method === "POST") return reply({ queued: recipients.length }, 202);
    throw new Error("Unexpected fixture request " + path);
  });

  const button = (label: string) => Array.from(document.querySelectorAll("button")).find((element) => element.textContent === label);
  const click = (label: string) => act(async () => {
    const element = button(label);
    if (!element) throw new Error("Missing button " + label);
    element.click();
  });
  const subject = () => document.querySelector<HTMLInputElement>("#invoice-email-subject");
  const message = () => document.querySelector<HTMLTextAreaElement>("#invoice-email-message");
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

  try {
    await act(async () => root.render(<QueryClientProvider client={client}><SendFixture /></QueryClientProvider>));
    await click("Resend");
    await settle();
    expect(subject()?.value).toBe(draft.subject);
    const cached = client.getQueryData(draftKey);
    await click("Cancel");
    expect(subject()).toBeNull();

    await click("Resend");
    expect(draftRequests).toBe(2);
    expect(document.body.textContent).toContain("Preparing email...");
    expect(subject()).toBeNull();
    expect(button("Send")?.disabled).toBe(true);
    await act(async () => finishReopen(reply({ ...draft })));
    await settle();
    expect(client.getQueryData(draftKey)).toBe(cached);
    expect(document.body.textContent).not.toContain("Preparing email...");
    expect(subject()?.value).toBe(draft.subject);
    expect(message()?.value).toBe(draft.message);
    expect(document.getElementById("invoice-customer-email")?.textContent).toBe("Select a saved email (optional)");
    const checked = Array.from(document.querySelectorAll('[role="checkbox"][aria-checked="true"]'));
    expect(checked.map((element) => element.getAttribute("aria-label"))).toEqual(
      recipients.map(({ email }) => "Send invoice to " + email),
    );
    expect(button("Send")?.disabled).toBe(false);

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(message(), "Staff-edited message.");
      message()?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await client.refetchQueries({ queryKey: draftKey, exact: true }); });
    await settle();
    expect(client.getQueryData(draftKey)).toMatchObject({ message: "A newer server default." });
    expect(message()?.value).toBe("Staff-edited message.");

    await click("Send");
    await settle();
    expect(subject()).toBeNull();
    const submissions = transport.mock.calls.filter(([path]) => path === url + "/send");
    expect(submissions).toHaveLength(1);
    const options = submissions[0][1];
    expect(options?.headers).toMatchObject({ "Idempotency-Key": expect.any(String) });
    expect(JSON.parse(String(options?.body))).toEqual({
      recipientEmails: recipients.map(({ email }) => email),
      allowUnapproved: false,
      subject: draft.subject,
      message: "Staff-edited message.",
    });
  } finally {
    act(() => root.unmount());
    client.clear();
    host.remove();
    transport.mockReset();
  }
});
