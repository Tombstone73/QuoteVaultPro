import test from 'node:test';
import assert from 'node:assert/strict';
import {diagnose,savedDiagnosis} from './diagnose-owner-gaps.mjs';

test('offline groups reconcile without counting alias paths or gestures as new operations',()=>{
  const {summary:s,operations,aliases}=savedDiagnosis();
  assert.ok(s.strictRouteFailures>=s.rawGapSites);
  assert.equal(s.distinctSemanticOperations,Object.keys(operations).length);
  assert.equal(s.uiKinds['unresolved-event'],Object.values(s.gestureEvidence).reduce((a,b)=>a+b,0));
  for(const [canonical,alternates] of Object.entries(aliases)){
    assert.ok(alternates.length>0);assert.ok(!alternates.includes(canonical));
    assert.equal(new Set(alternates).size,alternates.length);
  }
  assert.equal(Object.values(s.routeFindings).reduce((a,b)=>a+b,0),s.normalizedOpenSites);
});
test('new or orphan failures and failed scenarios cannot be silently classified as proof only',()=>{
  const h={nativeOccurrences:0,strictRouteFailures:0,normalizedOpenSites:0,unresolvedUi:0};
  for(const e of [{rawGap:'new category'},{rawGap:'unknown without normal contract: GET / @ absent:2'},{httpScenario:{passed:false}}])assert.throws(()=>diagnose([h,e],[]));
});
