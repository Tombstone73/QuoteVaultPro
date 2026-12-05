import rateLimit, {MemoryStore} from 'express-rate-limit';
import {StaffOperationError, type StaffOperationActor} from '../../operations';

/** Both transports charge the same native per-org/per-user counter. The HTTP
 * middleware still counts rejected requests and emits its original rate headers. */
export function supportMutationQuota(max:number, code:string, message:string) {
  const store=new MemoryStore();
  const prepaid=new WeakSet<StaffOperationActor>();
  const middleware=rateLimit({windowMs:15*60*1000,max,store,standardHeaders:true,legacyHeaders:false,
    keyGenerator:req=>JSON.stringify([req.organizationId,(req.user as any)?.claims?.sub ?? (req.user as any)?.id]),
    message:{success:false,code,message}});
  return {middleware, prepaid(actor:StaffOperationActor){prepaid.add(actor);return actor;},
    async charge(actor:StaffOperationActor){if(prepaid.delete(actor))return;
      const {totalHits}=await store.increment(JSON.stringify([actor.organizationId,actor.userId]));
      if(totalHits>max)throw new StaffOperationError(429,message);
    }};
}
