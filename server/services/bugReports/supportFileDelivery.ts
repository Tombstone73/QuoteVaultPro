/** Gateway serialization contains only the authenticated application route.
 * The original HTTP handler consumes its private lookup result in-process. */
export function supportFileDelivery<T>() {
  const sources=new WeakMap<object,T>();
  return {prepare(href:string,source:T){const handle=Object.freeze({href,requiresAuthentication:true});sources.set(handle,source);return handle;},
    take(handle:unknown):T {if(!handle || typeof handle!=='object'||!sources.has(handle))throw new Error('Missing authenticated file delivery');const source=sources.get(handle)!;sources.delete(handle);return source;}};
}
