import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { orders, products } from '@shared/schema';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { db } from '../db';
import { defineStaffRead, StaffOperationError } from './index';
import { quoteArtworkScope } from './quoteArtwork';

const input = z.object({ method: z.enum(['direct','resumable']), destination: z.enum(['product-image','quote','order','draft-order','draft-quote']), parentId: z.string().regex(/^[\w-]{1,200}$/).optional() }).strict();

// This describes where the authenticated user can choose a local File. It does
// not allocate storage, sign a PUT, link an attachment, or imply bytes exist.
export const selectUploadSource = defineStaffRead({ id:'storage.selectUploadSource', input,
  description:'Open the native file picker workflow for a product image or quote/order attachment. File selection and upload require the signed-in browser; no file has been uploaded by this action.',
  transports:[{method:'POST',path:'/api/objects/upload'},{method:'POST',path:'/api/uploads/init'}],
  available:a=>a.permissions.includes('assistant.internal_staff'),
  async authorize(actor,{method,destination,parentId}) {
    if (method==='direct' && !hasAdminOrOwnerOperationalRole(actor.organizationRole)) throw new StaffOperationError(403,'Direct upload requires an organization admin or owner');
    if (method==='resumable' && (destination==='product-image'||destination==='draft-quote')) throw new StaffOperationError(400,'Unsupported upload destination');
    if (destination!=='product-image' && (destination==='quote'||destination==='order') !== Boolean(parentId)) throw new StaffOperationError(400,'Invalid upload parent');
    if (destination==='product-image' && parentId) {
      const [row]=await db.select({id:products.id}).from(products).where(and(eq(products.id,parentId),eq(products.organizationId,actor.organizationId))).limit(1);
      if (!row) throw new StaffOperationError(404,'Product not found');
    }
    if (destination==='quote') await quoteArtworkScope({organizationId:actor.organizationId,quoteId:parentId!},undefined,true);
    if (destination==='order') {
      const [row]=await db.select({id:orders.id}).from(orders).where(and(eq(orders.id,parentId!),eq(orders.organizationId,actor.organizationId))).limit(1);
      if (!row) throw new StaffOperationError(404,'Order not found');
    }
  },
  read(_actor,{destination,parentId}) {
    const href=destination==='product-image'?(parentId?`/products/${parentId}/builder-v2`:'/products'):destination==='draft-quote'?'/quotes/new':destination==='draft-order'?'/orders/new':destination==='order'?`/orders/${parentId}`:`/quotes/${parentId}/edit`;
    return {destination,parentId:parentId??null,href,requiresFileSelection:true,uploaded:false};
  },
});
