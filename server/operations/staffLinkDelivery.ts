/** A capability for returning a freshly issued link to an authenticated human
 * response only. Accidental JSON serialization yields {}, never the secret. */
type Delivery = { shareId: string; url: string; expiresAt: string; downloadAllowed: boolean };
const issued = new WeakMap<object, Delivery>();

export function prepareStaffLinkDelivery(data: Delivery) {
  if (!/^\/shared\/reports\/[A-Za-z0-9_-]{43}$/.test(data.url)) throw new Error('Invalid staff link delivery');
  const handle = Object.freeze({});
  issued.set(handle, Object.freeze({ ...data }));
  return handle;
}

export const isStaffLinkDelivery = (value: unknown) => !!value && typeof value === 'object' && issued.has(value);

/** Call only on the native HTTP response or the successful initial GO response. */
export function takeStaffLinkDelivery(handle: unknown) {
  if (!handle || typeof handle !== 'object') return undefined;
  const data = issued.get(handle);
  issued.delete(handle);
  return data;
}
