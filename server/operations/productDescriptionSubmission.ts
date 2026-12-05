import {z} from 'zod';
import type {StaffOperationRegistry} from './index';
import {describeConfiguredJsonRequest} from '../services/ai/providers/configuredProvider';
import {planningDigest,registerDurableProviderSubmission} from '../services/productPlanningProviderSubmissions';
import {productParsingDescriptionGeneratorService, type ProductParsingDescriptionGeneratorService} from '../services/products/ProductParsingDescriptionGeneratorService';

export const descriptionOperation = 'products.generate_parsing_description';

export function registerProductDescriptionSubmission(registry:StaffOperationRegistry,service:Pick<ProductParsingDescriptionGeneratorService,'prepare'>=productParsingDescriptionGeneratorService) {
  registerDurableProviderSubmission(registry,{
    id:descriptionOperation,description:'Submit Product Editor context to the configured order-parsing provider for a suggestion. Does not save the product.',
    transports:[{method:'POST',path:'/api/products/ai-parsing-description/generate'}],
    input:z.object({contextJson:z.string().min(2)}).strict(),available:a=>a.organizationRole==='admin'||a.organizationRole==='owner',
    effects:['Send the reviewed context once to the configured provider','Record provider usage and return proposed text; the product is unchanged'],
    prepare:async(a,{contextJson})=>{
      const {request,run}=await service.prepare({organizationId:a.organizationId,actorUserId:a.userId,input:JSON.parse(contextJson)});
      const cfg=request.providerConfig,wire=describeConfiguredJsonRequest(request,cfg);
      const frozen={feature:request.feature,promptVersion:request.promptVersion,enabled:cfg.enabled,provider:cfg.provider,mode:cfg.mode,model:cfg.model,source:cfg.source,endpointDigest:planningDigest(wire.endpoint),body:wire.body,timeoutMs:wire.timeoutMs};
      return {request:frozen,revision:planningDigest([descriptionOperation,a.organizationId,a.userId,a.organizationRole,contextJson,frozen]),finish:async()=>{const suggestion=await run();return async()=>suggestion;}};
    },
  });
}
