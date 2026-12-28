import {z} from 'zod';
import {defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry} from './index';
import {fingerprint} from './readEvidence';
import {getPortalStorefrontCart} from '../services/portalStorefrontCheckout.service';
import type {Request} from 'express';
import {authenticatedDiagnosticUser,developerMembershipRole} from '../services/developerPortalImpersonationService';
import {bindDiagnosticCart} from '../services/diagnosticCartAuthority';

export async function diagnosticCartActor(req:Request):Promise<StaffOperationActor> {
  const user=authenticatedDiagnosticUser(req) as {id?:string}|undefined, marker=req.developerPortalImpersonation;
  if(!marker||!user?.id||req.organizationId!==marker.organizationId||req.portalCustomerId!==marker.customerId||(req.user as {id?:string}|undefined)?.id!==marker.targetUserId || (req.portalAccess as {id?:string}|undefined)?.id!==marker.accessId)throw new StaffOperationError(403,'Diagnostic cart unavailable.');
  const principal=Object.assign(Object.create(req) as Request,{user});
  return {userId:user.id,organizationId:req.organizationId,organizationRole:await developerMembershipRole(user.id,req.organizationId),permissions:[],diagnosticCart:bindDiagnosticCart(principal)};
}

export function mountDiagnosticCart(ops:StaffOperationRegistry) {
  const resolve=async(a:StaffOperationActor)=>{
    if(!a.diagnosticCart)throw new StaffOperationError(403,'Diagnostic cart unavailable.');
    return a.diagnosticCart.resolve(a);
  };
  const read = async (a: StaffOperationActor) => {
    const { id, version, lines, files } = await getPortalStorefrontCart(await resolve(a));
    return { id, version, lines, files, canOrder: false };
  };
  ops.register(defineStaffRead({id:'portal.diagnostics.cart',description:'Read the cart of the exact login already selected in this developer diagnostic browser session.',
    input:z.object({}).strict(),transports:[{method:'GET',path:'/api/portal/cart'}],
    available:async a=>{try{await resolve(a);return true;}catch{return false;}},authorize:async a=>{await resolve(a);},read,
    evidence:{version:1,requireReceipt:true,capture:(result,_input,a)=>({view:1,rows:[],exact:{selectors:[],display:fingerprint(result,8_000_000),contract:fingerprint([a!.diagnosticCart!.binding,a!.organizationRole])}}),
      reauthorize:async(a,p)=>p.view===1&&!p.rows.length&&p.exact?.contract===fingerprint([a.diagnosticCart?.binding,a.organizationRole])&&!p.exact.selectors.length&&p.exact.display===fingerprint(await read(a),8_000_000)}
  }));
}
