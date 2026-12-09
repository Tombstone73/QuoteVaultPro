import { and, eq, or } from 'drizzle-orm';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { auditLogs, insertVendorSchema, materials, purchaseOrders, updateVendorSchema, vendors } from '@shared/schema';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { defineStaffProtected, type StaffOperationRegistry, type StaffOperationTransaction } from '../../operations';
import { db } from '../../db';
import { AccountingRepository } from '../../storage/accounting.repo';

// Keep input JSON-shaped until the native schema normalizes optional contact fields.
const text = z.string().optional();
const wire = insertVendorSchema.extend({email:text,phone:text,website:text,notes:text,leadTimeText:text,salesRepName:text,salesRepEmail:text,salesRepPhone:text,additionalContactInfo:text}).strict();
const target = z.object({vendorId:z.string().min(1)}).strict();
export function registerVendorOperations(registry:StaffOperationRegistry) {
  for (const action of ['create','edit','delete'] as const) {
    const input = action==='create' ? z.object({body:wire.refine(v=>insertVendorSchema.safeParse(v).success,'Invalid vendor data.')}).strict() : action==='edit' ? target.extend({body:wire.partial().refine(v=>updateVendorSchema.safeParse(v).success,'Invalid vendor data.')}) : target;
    const inspect = async (org:string, id:string|undefined, tx?:StaffOperationTransaction) => {
      if (!id) return {};
      const q = tx ?? db;
      const existing = await new AccountingRepository(q).getVendorById(org,id);
      if (!existing) throw Object.assign(new Error('Vendor not found'),{statusCode:404});
      if (action!=='delete') return {existing};
      const linked = await q.select({id:purchaseOrders.id}).from(purchaseOrders).where(and(eq(purchaseOrders.organizationId,org),eq(purchaseOrders.vendorId,id))).limit(1);
      const affectedMaterials = linked.length ? [] : await q.select({id:materials.id}).from(materials).where(and(eq(materials.organizationId,org),or(eq(materials.preferredVendorId,id),eq(materials.vendorId,id)))).orderBy(materials.id);
      return {existing,outcome:linked.length?'deactivate':'delete',affectedMaterials};
    };
    registry.register(defineStaffProtected({id:'vendors.'+action,version:'1',description:action==='delete'?'Delete vendor or deactivate if referenced by purchase orders.':action==='edit'?'Edit vendor details.':'Create a vendor.',
      effects:action==='delete'?['vendor.delete_or_deactivate','material.vendor_link_may_clear','audit.record']:['vendor.'+action,'audit.record'],
      transports:[{method:action==='create'?'POST':action==='edit'?'PATCH':'DELETE',path:action==='create'?'/api/vendors':'/api/vendors/:id'}],input,
      available:a=>hasAdminOrOwnerOperationalRole(a.organizationRole),authorize:async(a,i,tx)=>{await inspect(a.organizationId,'vendorId' in i ? i.vendorId : undefined,tx);},
      preview:async(a,i,tx)=>{const before=await inspect(a.organizationId,'vendorId' in i ? i.vendorId : undefined,tx);return {summary:action==='delete'?`Vendor will be ${before.outcome==='delete'?'deleted':'deactivated'}.`:`${action==='edit'?'Update':'Create'} vendor details.`,details:{...before,requested:i},revision:createHash('sha256').update(JSON.stringify(before)).digest('hex')};},
      execute:async(a,i,tx)=>{const r=new AccountingRepository(tx), org=a.organizationId;
        const old='vendorId' in i ? await r.getVendorById(org,i.vendorId):undefined;
        const saved=action==='delete' && 'vendorId' in i ? (await r.deleteVendor(org,i.vendorId),null) : 'body' in i ? ('vendorId' in i ? await r.updateVendor(org,target.parse({vendorId:i.vendorId}).vendorId,updateVendorSchema.parse(i.body)) : await r.createVendor(org,insertVendorSchema.parse(i.body))) : null;
        const vendor=saved??old;
        if (!vendor) throw Object.assign(new Error('Vendor not found'),{statusCode:404});
        await tx.insert(auditLogs).values({organizationId:org,userId:a.userId,userName:'userName' in a ? String(a.userName??'') : a.email,actionType:action==='edit'?'UPDATE':action.toUpperCase(),entityType:'vendor',entityId:vendor.id,entityName:vendor.name,description:`${action==='edit'?'Updated':action==='create'?'Created':'Deleted (or deactivated)'} vendor ${vendor.name}`,oldValues:old,newValues:saved,ipAddress:a.ipAddress,userAgent:a.userAgent});
        return saved??{deleted:true};},
    }));
  }
}
