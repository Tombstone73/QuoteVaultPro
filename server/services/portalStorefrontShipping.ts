import type { Customer } from '@shared/schema';
import { shippingPartySchema, shippingPartyValidationErrors, type ShippingParty } from '@shared/shippingDocuments';
import { normalizeUpsAddress, upsAddressFormatIssues } from '@shared/upsAddress';
import type { PortalStorefrontFulfillment } from '@shared/portalStorefrontFulfillment';
import { orderingCustomerSender } from './fulfillment/shippingContext';
import { PortalAccessError } from './portal.service';

export function storefrontAccountShipTo(customer: Customer): ShippingParty | null {
  const candidate = shippingPartySchema.safeParse({
    name: null, company: customer.companyName, address1: customer.shippingStreet1, address2: customer.shippingStreet2,
    city: customer.shippingCity, state: customer.shippingState, postalCode: customer.shippingPostalCode,
    country: customer.shippingCountry, phone: customer.phone, email: null,
  });
  if (!candidate.success) return null;
  const address = normalizeUpsAddress(candidate.data);
  return supportedDestinationIssues(address).length ? null : address;
}

function supportedDestinationIssues(address: ShippingParty): string[] {
  if (address.country !== 'US') return ['Online checkout supports U.S. shipping addresses. Contact the shop for other destinations.'];
  const missing = shippingPartyValidationErrors(address);
  if (missing.length) return [`Complete the Ship To address: ${missing.join(', ')}.`];
  if (!/^\d{5}(?:-\d{4})?$/.test(address.postalCode ?? '')) return ['Enter a valid U.S. ZIP code.'];
  return upsAddressFormatIssues(address);
}

export function resolveStorefrontShipTo(input: Extract<PortalStorefrontFulfillment, { method: 'ship' }>, customer: Customer) {
  const destination = input.destination.source === 'account' ? storefrontAccountShipTo(customer)
    : normalizeUpsAddress({ ...input.destination.address, email: null });
  if (!destination) throw new PortalAccessError(409, 'Your company has no complete U.S. shipping address. Enter a destination or update the account address.');
  const issues = supportedDestinationIssues(destination);
  if (issues.length) throw new PortalAccessError(400, issues[0]!);
  const blindShipping = customer.blindShipping || input.blindShipping;
  if (!blindShipping) return { destination, blindShipping, blindSender: null };
  const { sender, issue } = orderingCustomerSender([{ ...customer, customerId: customer.id }]);
  if (!sender || issue) throw new PortalAccessError(409, 'Blind shipping requires a complete company billing and return address. Contact the shop to update it.');
  const blindSender = normalizeUpsAddress({ ...sender, email: null });
  if (supportedDestinationIssues(blindSender).length) {
    throw new PortalAccessError(409, 'The company return address is not eligible for blind shipping. Contact the shop.');
  }
  return { destination, blindShipping, blindSender };
}
