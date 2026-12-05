// Express names the factory-produced tenant guard '<anonymous>'. Only the
// actual exported function may satisfy that source binding, not a namesake.
const tenantIdentity='binding:server/tenantContext.ts#tenantContext';
export function observedAttachmentStack(layers,tenantContext){
  return layers.map(layer=>layer.handle===tenantContext?tenantIdentity:layer.name===tenantIdentity?'untrusted:'+layer.name:layer.name);
}
export function expectedAttachmentStack(names){
  return names.map(name=>name==='tenantContext'?tenantIdentity:name);
}
