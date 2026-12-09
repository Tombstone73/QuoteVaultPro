import {randomUUID} from 'node:crypto';
import type {Express} from 'express';
import request from 'supertest';
import {assistantContextEnvelopeSchema} from '@shared/assistantContracts';
import type {AssistantOperatorToolExecutor} from '../../services/assistant/operatorRuntime';
import type {StaffOperationActor} from '../../operations';
import {DrizzleAssistantRepository} from '../../storage/assistant.repo';

/** Use with a real mounted native registry, its gateway, and the real execution routes in an isolated PG fixture. */
export async function saveNativeGoFixture(app: Express, gateway: AssistantOperatorToolExecutor, actor: StaffOperationActor, operation: string, args: Record<string, unknown>, conversationId?: string) {
  const repo = new DrizzleAssistantRepository();
  const scope = {organizationId: actor.organizationId, userId: actor.userId};
  const conversation = conversationId ? {id: conversationId} : await repo.createConversation(scope);
  const context = assistantContextEnvelopeSchema.parse({contextVersion: 'v1', route: '/', pageTitle: 'Staff', capturedAt: new Date().toISOString(), unsavedChanges: false});
  const correlationId = randomUUID(), goal = `Review ${operation}`;
  const staff = {...actor, permissions: [...actor.permissions], email: actor.email ?? null, ipAddress: null, userAgent: null};
  const result = await gateway.execute({toolName: 'application.dispatch', arguments: {operation, arguments: args},
    context: {scope, context, actor: staff, correlationId, conversationId: conversation.id, permissions: staff.permissions, goal}});
  if (result.status !== 'succeeded' || !result.presentation?.cards.some(c => c.kind === 'action_proposal')) throw new Error(`No review from ${operation}: ${result.status}`);
  const turn = await repo.createFoundationTurn({...scope, actor: staff, conversationId: conversation.id, message: goal, response: 'Review prepared.', context,
    correlationId, structuredCards: result.presentation.cards});
  if (!turn) throw new Error('Could not persist native review turn');
  const prepare = () => request(app).post(`/api/assistant/conversations/${conversation.id}/plans`).send({turnId: turn.turnId, context});
  return {prepare, turn, context};
}

export async function dispatchNativeGoFixture(...params: Parameters<typeof saveNativeGoFixture>) {
  const [app] = params;
  const {prepare, turn, context} = await saveNativeGoFixture(...params);
  const prepared = await prepare().expect(201);
  const {plan, confirmationToken} = prepared.body.data;
  const go = (overrides = {}) => request(app).post(`/api/assistant/plans/${plan.id}/confirmations`).send({expectedPlanVersion: plan.planVersion, confirmationToken, context, ...overrides});
  return {go, prepare, plan, turn, context, confirmationToken};
}
