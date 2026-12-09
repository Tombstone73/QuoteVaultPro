import { afterAll, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { organizations, products, pbv2TreeVersions } from '@shared/schema';
import { db, pool } from '../db';
import { StaffOperationRegistry } from '../operations';
import { orderEntryChoices } from '../operations/orderEntry';

afterAll(() => pool.end());

test('replay binds the actor, active version and complete ordered display, without persisting choice text', async () => {
  const registry = new StaffOperationRegistry();
  registry.register(orderEntryChoices);
  const organizationId = randomUUID(), actor = { organizationId, userId: randomUUID(), organizationRole: 'admin', permissions: [] };
  await db.insert(organizations).values({ id: organizationId, slug: organizationId, name: 'Choice receipt fixture' });
  const [product] = await db.insert(products).values({ organizationId, name: 'Private sign name', description: 'Private description', measurementMode:'quantity_only', pricingProfileKey:'qty_only', pricingMode:'quantity' }).returning();
  const key = 'private-print-side', value = 'private-double';
  const choices = [{ id:'single', value:'private-single', label:'First label' }, { id:'double', value, label:'Second label' }];
  const tree = { schemaVersion:2, rootNodeIds:['sides'], nodes:{sides:{id:'sides',label:'Private sides',kind:'question',input:{type:'select',selectionKey:key},choices}} };
  const versionInput = { organizationId, productId:product.id, schemaVersion:2, treeJson:tree, status:'ACTIVE' as const };
  const [version] = await db.insert(pbv2TreeVersions).values(versionInput).returning();
  const activate = (id:string) => db.update(products).set({ pbv2ActiveTreeVersionId:id }).where(eq(products.id,product.id));
  await activate(version.id);
  const op = orderEntryChoices.id;
  const {data,receipt} = await registry.readWithReceipt(op,actor,{productId:product.id,selections:[{key,value}]});
  expect(data).toMatchObject({treeVersionId:version.id,groups:[{selectionKey:key,choices:choices.map(({label,value})=>({label,value}))}]});
  expect(receipt).not.toBeNull();
  const serialized = JSON.stringify(receipt);
  for (const secret of [actor.userId,organizationId,product.name,product.description!,key,value,'Second label']) expect(serialized).not.toContain(secret);
  const replay = (identity=actor) => registry.verifyReadReceipt(op,identity,JSON.parse(serialized));
  await expect(replay()).resolves.toBeUndefined();
  await expect(replay({...actor,userId:randomUUID()})).rejects.toMatchObject({status:403});
  await expect(replay({...actor,organizationId:randomUUID()})).rejects.toMatchObject({status:403});

  tree.nodes.sides.choices[0].label = 'Changed unselected label';
  await db.update(pbv2TreeVersions).set({treeJson:tree}).where(eq(pbv2TreeVersions.id,version.id));
  await expect(replay()).rejects.toMatchObject({status:403});
  tree.nodes.sides.choices[0].label = 'First label';
  await db.update(pbv2TreeVersions).set({status:'ARCHIVED'}).where(eq(pbv2TreeVersions.id,version.id));
  const [replacement] = await db.insert(pbv2TreeVersions).values(versionInput).returning();
  await activate(replacement.id);
  await expect(replay()).rejects.toMatchObject({status:403});
});
