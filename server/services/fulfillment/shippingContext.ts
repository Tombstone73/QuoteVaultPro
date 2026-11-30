import { and, eq, inArray } from 'drizzle-orm';
import { customers, orders } from '@shared/schema';
import { shipmentShippingContextSchema, shippingPartySchema, shippingPartyValidationErrors, type ShipmentShippingContext, type ShippingParty } from '@shared/shippingDocuments';
import { db } from '../../db';
import { FulfillmentHttpError } from './types';

const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;

/** Select one address snapshot, never combine fields from different addresses. */
export function orderShippingContext(order: {
  id: string; shipToName?: unknown; shipToCompany?: unknown; shipToAddress1?: unknown; shipToAddress2?: unknown;
  shipToCity?: unknown; shipToState?: unknown; shipToPostalCode?: unknown; shipToCountry?: unknown;
  shipToPhone?: unknown; shipToEmail?: unknown; shippingAddress?: unknown;
  blindShipping?: boolean | null; customerBlindShipping?: boolean | null;
  blindShippingAddressSource?: unknown; blindShippingAddress?: unknown;
}): ShipmentShippingContext {
  const flat = [order.shipToAddress1, order.shipToAddress2, order.shipToCity, order.shipToState, order.shipToPostalCode, order.shipToCountry].some(value => text(value));
  const legacy = order.shippingAddress && typeof order.shippingAddress === 'object' ? order.shippingAddress as Record<string, unknown> : {};
  const destination: ShippingParty = flat ? {
    name: text(order.shipToName), company: text(order.shipToCompany), address1: text(order.shipToAddress1), address2: text(order.shipToAddress2),
    city: text(order.shipToCity), state: text(order.shipToState), postalCode: text(order.shipToPostalCode), country: text(order.shipToCountry),
    phone: text(order.shipToPhone), email: text(order.shipToEmail),
  } : {
    name: text(legacy.name), company: text(legacy.company), address1: text(legacy.address1), address2: text(legacy.address2),
    city: text(legacy.city), state: text(legacy.state), postalCode: text(legacy.postalCode ?? legacy.zip), country: text(legacy.country),
    phone: text(legacy.phone), email: text(legacy.email),
  };
  const explicitBlindShipping = typeof order.blindShipping === 'boolean' ? order.blindShipping : null;
  const blindShipping = explicitBlindShipping ?? order.customerBlindShipping === true;
  const blindShippingAddressSource = order.blindShippingAddressSource === 'customer' || order.blindShippingAddressSource === 'custom'
    ? order.blindShippingAddressSource
    : null;
  const candidateBlindSender = order.blindShippingAddress && typeof order.blindShippingAddress === 'object'
    ? shippingPartySchema.safeParse(order.blindShippingAddress)
    : null;
  return {
    version: 1,
    source: flat ? 'order' : 'legacy_order',
    sourceOrderId: order.id,
    destination,
    blindShipping,
    // A selected Customer source is resolved from the tenant-scoped Customer
    // at shipment-context creation. Never let a stale custom snapshot win.
    blindSender: blindShipping && blindShippingAddressSource !== 'customer' && candidateBlindSender?.success ? candidateBlindSender.data : null,
    ...(blindShipping && blindShippingAddressSource !== 'customer' && candidateBlindSender?.success ? { blindSenderSource: 'custom' as const } : {}),
  };
}

export function commonShipmentShippingContext(contexts: ShipmentShippingContext[]): ShipmentShippingContext {
  const first = contexts[0];
  if (!first) throw new FulfillmentHttpError(400, 'At least one linked Order is required to resolve Ship To.', 'EMPTY_ORDER_IDS');
  if (contexts.some(context => JSON.stringify(context.destination) !== JSON.stringify(first.destination))) {
    throw new FulfillmentHttpError(409, 'Combined Orders have different Ship To details. Correct the Order destinations or create separate shipments.', 'ADDRESS_MISMATCH');
  }
  if (contexts.some(context => context.blindShipping !== first.blindShipping)) {
    throw new FulfillmentHttpError(409, 'Combined Orders have conflicting blind-shipping defaults. Confirm matching customer preferences or create separate shipments.', 'BLIND_SHIPPING_CONFLICT');
  }
  if (first.blindShipping && contexts.some(context => JSON.stringify(context.blindSender ?? null) !== JSON.stringify(first.blindSender ?? null))) {
    throw new FulfillmentHttpError(409, 'Combined Orders have different blind-shipping sender details. Use matching sender details or create separate shipments.', 'BLIND_SENDER_MISMATCH');
  }
  return first;
}

type CustomerSenderRow = {
  customerId: string | null; companyName: string | null; email: string | null; phone: string | null;
  billingStreet1: string | null; billingStreet2: string | null; billingCity: string | null;
  billingState: string | null; billingPostalCode: string | null; billingCountry: string | null;
};

/** The account billing address is the return identity; never use the Order's Ship To or mix addresses. */
export function orderingCustomerSender(rows: CustomerSenderRow[]): { sender: ShippingParty | null; issue: string | null } {
  if (!rows.length || rows.some(row => !row.customerId) || new Set(rows.map(row => row.customerId)).size !== 1) {
    return { sender: null, issue: 'Linked Orders do not have one shared ordering customer.' };
  }
  const customer = rows[0];
  const sender: ShippingParty = {
    name: null, company: text(customer.companyName), address1: text(customer.billingStreet1),
    address2: text(customer.billingStreet2), city: text(customer.billingCity), state: text(customer.billingState),
    postalCode: text(customer.billingPostalCode), country: text(customer.billingCountry),
    phone: text(customer.phone), email: text(customer.email),
  };
  const missing = shippingPartyValidationErrors(sender);
  const tooLong = !shippingPartySchema.safeParse(sender).success;
  return { sender, issue: missing.length ? `Ordering customer billing address is incomplete: ${missing.join(', ')}.`
    : tooLong ? 'Ordering customer sender exceeds shipment field limits. Use Custom Sender.' : null };
}

const customerSenderSelection = {
  customerId: orders.customerId, companyName: customers.companyName, email: customers.email, phone: customers.phone,
  billingStreet1: customers.billingStreet1, billingStreet2: customers.billingStreet2, billingCity: customers.billingCity,
  billingState: customers.billingState, billingPostalCode: customers.billingPostalCode, billingCountry: customers.billingCountry,
};

export async function resolveOrderingCustomerSender(orgId: string, orderIds: string[], executor: typeof db = db) {
  const ids = Array.from(new Set(orderIds));
  if (!ids.length) return orderingCustomerSender([]);
  const rows = await executor.select(customerSenderSelection).from(orders)
    .leftJoin(customers, and(eq(customers.id, orders.customerId), eq(customers.organizationId, orgId)))
    .where(and(eq(orders.organizationId, orgId), inArray(orders.id, ids)));
  if (rows.length !== ids.length) throw new FulfillmentHttpError(404, 'One or more linked Orders were not found.', 'ORDER_NOT_FOUND');
  return orderingCustomerSender(rows);
}

export async function resolveShipmentShippingContext(orgId: string, orderIds: string[], executor: Pick<typeof db, "select"> = db): Promise<ShipmentShippingContext> {
  const ids = Array.from(new Set(orderIds));
  if (!ids.length) return commonShipmentShippingContext([]);
  const rows = await executor.select({
    id: orders.id, shipToName: orders.shipToName, shipToCompany: orders.shipToCompany,
    shipToAddress1: orders.shipToAddress1, shipToAddress2: orders.shipToAddress2, shipToCity: orders.shipToCity,
    shipToState: orders.shipToState, shipToPostalCode: orders.shipToPostalCode, shipToCountry: orders.shipToCountry,
    shipToPhone: orders.shipToPhone, shipToEmail: orders.shipToEmail, shippingAddress: orders.shippingAddress,
    blindShipping: orders.blindShipping,
    blindShippingAddressSource: orders.blindShippingAddressSource,
    blindShippingAddress: orders.blindShippingAddress,
    customerBlindShipping: customers.blindShipping,
    ...customerSenderSelection,
  }).from(orders).leftJoin(customers, and(eq(customers.id, orders.customerId), eq(customers.organizationId, orgId)))
    .where(and(eq(orders.organizationId, orgId), inArray(orders.id, ids)));
  if (rows.length !== ids.length) throw new FulfillmentHttpError(404, 'One or more linked Orders were not found.', 'ORDER_NOT_FOUND');
  const byId = new Map(rows.map(row => [row.id, row]));
  const context = commonShipmentShippingContext(ids.map(id => orderShippingContext(byId.get(id)!)));
  const configuredSources = new Set(ids.map(id => byId.get(id)!.blindShippingAddressSource).filter((source): source is 'customer' | 'custom' => source === 'customer' || source === 'custom'));
  if (configuredSources.size > 1) {
    throw new FulfillmentHttpError(409, 'Combined Orders have different blind-shipping sender sources. Use matching sender sources or create separate shipments.', 'BLIND_SENDER_SOURCE_MISMATCH');
  }
  const configuredSource = configuredSources.values().next().value as 'customer' | 'custom' | undefined;
  const { sender, issue } = orderingCustomerSender(ids.map(id => byId.get(id)!));
  // Historic Orders with blind shipping but no explicit source preserve their
  // former customer-address fallback. Explicit Custom selection never falls
  // back to Customer data, and explicit Customer selection resolves live,
  // tenant-scoped Customer data without mutating either record.
  return context.blindShipping && !context.blindSender && configuredSource !== 'custom' && sender && !issue
    ? { ...context, blindSender: sender, blindSenderSource: 'ordering_customer' }
    : context;
}

export function validateShipmentShippingContext(value: unknown, orderIds: string[], complete = false): ShipmentShippingContext {
  const context = shipmentShippingContextSchema.parse(value);
  if ((context.source !== 'staff' && !context.sourceOrderId) || (context.sourceOrderId && !orderIds.includes(context.sourceOrderId))) {
    throw new FulfillmentHttpError(400, 'Shipping context source must identify an Order linked to this shipment.', 'INVALID_SHIPPING_CONTEXT_SOURCE');
  }
  if (complete) {
    const missing = shippingPartyValidationErrors(context.destination);
    if (missing.length) throw new FulfillmentHttpError(409, `Complete Ship To before shipping: ${missing.join(', ')}.`, 'SHIPPING_DESTINATION_INCOMPLETE');
    if (context.blindShipping && (!context.blindSender || shippingPartyValidationErrors(context.blindSender).length)) {
      throw new FulfillmentHttpError(409, 'Blind shipping requires explicit confirmation of a complete alternate sender. Enter the sender identity and address before shipping.', 'BLIND_SENDER_REQUIRED');
    }
  }
  return context;
}
