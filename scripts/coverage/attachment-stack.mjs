const bindings=new Map(['tenantContext','existingTenantContext'].map(name=>[name,'binding:server/tenantContext.ts#'+name]));
export function observedAttachmentStack(layers,tenantContext,existingTenantContext){
  if(typeof tenantContext!=='function'||typeof existingTenantContext!=='function'||tenantContext===existingTenantContext)throw Error('Distinct tenant guard exports required');
  const identities=new Map([[tenantContext,bindings.get('tenantContext')],[existingTenantContext,bindings.get('existingTenantContext')]]);
  return layers.map(layer=>identities.get(layer.handle)??(layer.name?.startsWith('binding:')?'untrusted:'+layer.name:layer.name));
}
export function expectedAttachmentStack(names){
  return names.map(name=>bindings.get(name)??name);
}
