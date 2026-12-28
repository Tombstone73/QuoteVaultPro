import { useId } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import type { PortalCartDto } from '@/hooks/usePortal';
import type { PortalStorefrontFulfillment } from '@shared/portalStorefrontFulfillment';
import { shippingPartyAddressLines, type ShippingParty } from '@shared/shippingDocuments';
import { US_STATE_OPTIONS } from '@shared/upsAddress';

const emptyDestination = {
  name: null, company: null, address1: null, address2: null, city: null, state: null, postalCode: null, country: 'US', phone: null,
};

const destinationFields = [
  ['name', 'Recipient name'], ['company', 'Recipient company'], ['address1', 'Street address'],
  ['address2', 'Apartment, suite, or unit'], ['city', 'City'], ['postalCode', 'ZIP code'], ['phone', 'Recipient phone'],
] as const;

export function PortalShippingAddress({ address }: { address: ShippingParty }) {
  return <address className="not-italic">{shippingPartyAddressLines(address).map((line, index) => <div key={index}>{line}</div>)}</address>;
}

export default function PortalCartFulfillment({ value, available, disabled, dirty, onChange, onSave, onDiscard }: {
  value: PortalStorefrontFulfillment;
  available: PortalCartDto['shipping'];
  disabled: boolean;
  dirty: boolean;
  onChange: (value: PortalStorefrontFulfillment) => void;
  onSave: () => void;
  onDiscard: () => void;
}) {
  const stateId = useId();
  const inShipping = value.method === 'ship';
  if (!available && !inShipping) return null;
  const accountAddress = available?.accountAddress;
  const requiresBlindShipping = available?.blindShippingRequired === true;
  const choiceClass = 'flex cursor-pointer items-center gap-2';
  return <Card>
    <CardHeader><CardTitle className="text-base">Fulfillment</CardTitle></CardHeader>
    <CardContent className="space-y-3 text-sm">
      <fieldset disabled={disabled} className="flex flex-wrap gap-4">
        <legend className="sr-only">Fulfillment method</legend>
        <label className={choiceClass}><input type="radio" name="portal-fulfillment" checked={!inShipping}
          onChange={() => onChange({ method: 'pickup' })} />Pickup</label>
        <label className={choiceClass}><input type="radio" name="portal-fulfillment" checked={inShipping} disabled={!available}
          onChange={() => onChange({ method: 'ship', blindShipping: requiresBlindShipping,
            destination: accountAddress ? { source: 'account' } : { source: 'entered', address: emptyDestination },
          })} />Ship</label>
      </fieldset>
      {inShipping && !available ? <p className="text-muted-foreground">Shipping is unavailable for this company. Choose pickup or contact the shop.</p> : null}
      {inShipping && available ? <>
        <fieldset disabled={disabled} className="space-y-2">
          <legend className="mb-2 font-medium">Ship to</legend>
          <label className={choiceClass}><input type="radio" name="portal-ship-to" checked={value.destination.source === 'account'}
            disabled={!accountAddress} onChange={() => onChange({ ...value, destination: { source: 'account' } })} />Company shipping address</label>
          {value.destination.source === 'account' && accountAddress ? <PortalShippingAddress address={accountAddress} /> : null}
          <label className={choiceClass}><input type="radio" name="portal-ship-to" checked={value.destination.source === 'entered'}
            onChange={() => onChange({ ...value, destination: { source: 'entered', address: emptyDestination } })} />A different U.S. address</label>
          {value.destination.source === 'entered' ? <div className="grid gap-3 sm:grid-cols-2">
            {destinationFields.map(([field, label]) => <label key={field} className="block space-y-1">{label}
              <Input maxLength={250} value={value.destination.source === 'entered' ? value.destination.address[field] ?? '' : ''}
                onChange={event => {
                  if (value.destination.source !== 'entered') return;
                  onChange({ ...value, destination: { source: 'entered', address: { ...value.destination.address, [field]: event.target.value || null } } });
                }} />
            </label>)}
            <div className="space-y-1"><label htmlFor={stateId}>State</label>
              <select id={stateId} value={value.destination.address.state ?? ''} className="flex h-9 w-full rounded-md border border-input bg-background px-3"
                onChange={event => {
                  if (value.destination.source !== 'entered') return;
                  onChange({ ...value, destination: { source: 'entered', address: { ...value.destination.address, state: event.target.value || null } } });
                }}>
                <option value="">Select a state</option>
                {US_STATE_OPTIONS.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
              </select>
            </div>
          </div> : null}
        </fieldset>
        <label className={choiceClass}><input type="checkbox" disabled={disabled || requiresBlindShipping}
          checked={requiresBlindShipping || value.blindShipping}
          onChange={event => onChange({ ...value, blindShipping: event.target.checked })} />
          {requiresBlindShipping ? 'Blind shipping is required for this company' : 'Request blind shipping'}
        </label>
        <p className="text-muted-foreground">Blind shipping uses your company’s billing address as the return address. Your account receives Order and tracking updates.</p>
      </> : null}
      {dirty ? <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={disabled} onClick={onSave}>Save fulfillment</Button>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={onDiscard}>Discard fulfillment edits</Button>
      </div> : null}
    </CardContent>
  </Card>;
}
