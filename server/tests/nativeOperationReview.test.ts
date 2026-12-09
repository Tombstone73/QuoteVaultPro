import {expect, test} from '@jest/globals';
import {bindNativeReviewCards, makeNativeOperationCard, normalizeNativeSnapshot, readNativeReview} from '../services/assistant/execution/nativeOperationReview';

const owner = {organizationId: 'org', userId: 'user', conversationId: 'conversation', turnId: 'turn'};
const prepared = {version: 'v1', revision: 'revision', input: {quantity: 1}, effects: ['Update the line'], preview: {summary: 'Adjust line', details: {line: 'L1'}}};
function fixture() {
  const [card] = bindNativeReviewCards([makeNativeOperationCard('lines.adjust', prepared)], owner);
  if (card.kind !== 'action_proposal') throw Error();
  return readNativeReview(card.plan, owner);
}
test('native date details are compared in their reviewed JSONB representation', () => {
  const live = {...prepared, preview: {...prepared.preview, details: {at: new Date('2026-12-05T00:00:00Z')}}};
  expect(normalizeNativeSnapshot(live)).toEqual(JSON.parse(JSON.stringify(live)));
});
test.each(Object.keys(owner))('a review cannot move to a different %s', field => {
  expect(() => readNativeReview(fixture(), {...owner, [field]: 'different'})).toThrow();
});
test.each([['version', 'v2'], ['revision', 'new'], ['input', {quantity: 2}], ['effects', ['Update stock']], ['preview', {summary: 'Different', details: {}}]])('review binds %s', (field, value) => {
  const plan = fixture();
  expect(() => readNativeReview({...plan, snapshot: {...plan.snapshot, [String(field)]: value}}, owner)).toThrow();
});
test('unsigned dispatch and a changed address cannot become a saved review', () => {
  const card = makeNativeOperationCard('lines.adjust', prepared);
  expect(() => readNativeReview(card.kind === 'action_proposal' && card.plan, owner)).toThrow();
  expect(() => readNativeReview({...fixture(), operation: 'lines.delete'}, owner)).toThrow();
});

test('changing or removing the human challenge invalidates the saved review', () => {
  const humanChallenge = {kind:'type_phrase', phrase:'CLOSE FIXTURE'};
  const [card] = bindNativeReviewCards([makeNativeOperationCard('fixture.close',{...prepared,humanChallenge})],owner);
  if (card.kind !== 'action_proposal') throw Error();
  const review = readNativeReview(card.plan,owner);
  for (const replacement of [undefined,{...humanChallenge,phrase:'OTHER'}]) {
    expect(()=>readNativeReview({...review,snapshot:{...review.snapshot,humanChallenge:replacement}},owner)).toThrow();
  }
});
