const invitations=new WeakMap<object,string>();
export function sealOwnerInvite<T extends object>(handle:T,token:string){
  if(!/^[a-f0-9]{64}$/.test(token))throw new Error('Invalid owner invite delivery');
  invitations.set(handle,`/accept-invite?token=${token}`);return handle;
}
export function hasOwnerInvite(value:unknown){return !!value&&typeof value==='object'&&invitations.has(value);}
export function consumeOwnerInvite(value:unknown){if(!value||typeof value!=='object')return undefined;const url=invitations.get(value);invitations.delete(value);return url;}
