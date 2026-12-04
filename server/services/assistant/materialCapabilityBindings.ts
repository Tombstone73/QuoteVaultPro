import { z } from 'zod';
import { assistantMaterialActionInputSchema, assistantMaterialActionService, AssistantMaterialActionError } from './materialActionService';
import type { AssistantOperatorSemanticTool } from './operatorToolExecutor';
import { readInputJsonSchema } from './readToolDescriptor';

const lookup = z.object({ materialName: z.string().trim().min(1).max(255).optional(), familyName: z.string().trim().min(1).max(255).optional() }).strict().refine(v => v.materialName || v.familyName);
export function createMaterialCapabilityTools(): AssistantOperatorSemanticTool[] {
  return [{ name: 'materials.lookup', description: 'Resolve an exact current-tenant Material or Material Family. Returns canonical identifiers, active state, dimensions and concrete variant labels.',
    inputSchema: readInputJsonSchema(lookup),
    async execute({ arguments: args, context }) {
      const parsed = lookup.safeParse(args);
      if (!parsed.success) return { status: 'rejected', warning: 'Supply a Material or Family name.' };
      return { status: 'succeeded', result: { status: 'succeeded', data: await assistantMaterialActionService.lookup(context.scope.organizationId, parsed.data) } };
    },
  }, { name: 'materials.prepare_action', description: 'Prepare one review-only Material, Family, variant or assignment using complete native Material fields. Resolve existing identifiers and dimension labels through materials.lookup. Include material name, sku, materialForm and native unit, packaging and cost fields. Liquid purchases may use purchaseUnit liter and costPerPurchaseUnit. No Material changes until human GO.',
    inputSchema: readInputJsonSchema(assistantMaterialActionInputSchema),
    async execute({ arguments: args, context }) {
      try {
        const prepared = await assistantMaterialActionService.prepare(context.scope.organizationId, args);
        const fingerprint = assistantMaterialActionService.fingerprint(prepared);
        const name = prepared.action === 'materials.create_family' ? prepared.family.name : prepared.action === 'materials.assign_family' ? 'existing Material' : String(prepared.material.name);
        const title = ({ 'materials.create': `Create Material: ${name}`, 'materials.create_family': `Create Material Family: ${name}`, 'materials.create_variant': `Create Material variant: ${name}`, 'materials.assign_family': 'Assign Material to Family' } as const)[prepared.action];
        const summary = prepared.action === 'materials.create_family' ? `Review creating ${prepared.family.name} with ${prepared.variants.length} concrete Material variant${prepared.variants.length === 1 ? '' : 's'}. The Family has no inventory.` : `Review ${title.toLocaleLowerCase()}. No Product Builder draft will be created.`;
        return { status: 'succeeded', result: { status: 'succeeded', data: { response: `${summary} GO is required before any Material mutation.`, taskDomain: 'materials' } }, presentation: { cards: [{ kind: 'action_proposal', title, summary, sourceLinks: [{ label: 'Open Material Inventory', href: '/settings/inventory', entityType: 'material' }], plan: { action: prepared.action, arguments: prepared, proposalFingerprint: fingerprint } } as any] } };
      } catch (error) {
        return { status: 'rejected', failureCategory: 'business_validation', failureCode: error instanceof AssistantMaterialActionError ? error.code : 'material_action_invalid', warning: `${error instanceof Error ? error.message : 'The Material action could not be prepared.'} No Product Builder draft was created.` };
      }
    },
  }];
}
