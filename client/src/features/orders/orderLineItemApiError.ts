export class OrderLineItemApiError extends Error {
  constructor(message: string, public readonly code?: string | null, public readonly details?: unknown) {
    super(message);
    this.name = "OrderLineItemApiError";
  }
}

export async function parseOrderLineItemApiError(response: Response, fallback: string) {
  const body = await response.json().catch(() => null);
  return new OrderLineItemApiError(body?.message || fallback, body?.code ?? null, body?.details ?? null);
}
