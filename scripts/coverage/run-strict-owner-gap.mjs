import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {freshNativeSiteProof} from './native-site-proof.mjs';
import {nativeSiteSourceDigest} from './native-site-source.mjs';
import {census} from './staff-surface.mjs';
import {compare,linkUi,normalRegistration} from './check-staff-surface.mjs';
import {checkSemantic,semanticInventory} from './semantic-inventory.mjs';
import {ownerGaps,reviewedExclusions} from './strict-owner-gap.mjs';
import {freshConfiguredChatGpt} from './configured-chatgpt.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
// Run the actual producer. Never accept caller-supplied receipts or use evidence
// from a different checkout as proof. Producer creates and removes its own PG.
const startDigest=nativeSiteSourceDigest();
const source=census(root,new Map(),{semantic:true}),mounted=normalRegistration(),inventory=semanticInventory(source),{rows,errors,integrityErrors}=compare(source,mounted,reviewedExclusions(inventory)),ui=linkUi(source.ui,rows,mounted);
const inventoryDigest=checkSemantic(inventory,null,'write').inventoryDigest;
if(integrityErrors.length||inventory.errors.length)throw Error([...integrityErrors,...inventory.errors].join('\n'));
const tx=freshNativeSiteProof({inventory,inventoryDigest,mounted});if(nativeSiteSourceDigest()!==startDigest)throw Error('Source changed between census and native transaction evidence');
const {summary,rows:detail,unresolvedUi,compositions}=ownerGaps(inventory,rows,ui,mounted,tx);
const configured=freshConfiguredChatGpt(inventory,mounted,startDigest);
for(const proof of configured){
  const sites=detail.filter(r=>r.at===proof.at&&r.transport===proof.transport&&r.semanticIds.includes(proof.semanticId));
  if(sites.length!==1||sites[0].declared.length||sites[0].verified.length)throw Error('Configured proof does not match a unique standard-mount gap');
  sites[0].configuredMount=proof;
}
summary.configuredDevScenarios=configured.length; // Neither standard-mount declarations nor unconditional closure.
// Retain the standard-mount category on each row, but do not conflate an
// intentionally disabled route with an unexplained lack of a binding.
const absent=detail.filter(row=>row.category==='missing staff contract binding');
summary.standardMountBindingFindings={
  total:absent.length,
  verifiedOnlyWhenConfigured:absent.filter(row=>row.configuredMount).length,
  withoutConfiguredEvidence:absent.filter(row=>!row.configuredMount).map(row=>({transport:row.transport,at:row.at})),
};
summary.inventoryDigest=inventoryDigest;summary.sourceDigest=startDigest;summary.rawRouteFailures=compare(source,mounted).errors.length;summary.strictRouteFailures=errors.length;
summary.platformAuthoritySites=mounted.platformAuthority.length;
const bucket=category=>category==='resolve wrapper then prove native effect'?'wrapper':category==='source contains native registry call: target, validation, result or persistence not proven'?'registry-call':null;
const paired=mounted.httpReadParity??[];
// Same source, minus paired observations: identifies the reason for the movement,
// rather than attributing migrations or line-number drift to this proof technique.
const withoutPairs=compare(source,{...mounted,httpReadParity:[]},reviewedExclusions(inventory)).rows;
const prior=ownerGaps(inventory,withoutPairs,ui,mounted,tx).rows;
summary.structuredProofGroups={};
for(let i=0;i<detail.length;i++){
  const r=detail[i],prev=prior[i];if(r.transport!==prev.transport||r.at!==prev.at)throw Error('proof site mismatch');
  const b=bucket(prev.category);const witnesses=paired.filter(w=>w.transport===r.transport&&r.declared.includes(w.id));
  if(b){const owner=r.owners.join('+'),key=b+':'+owner,group=summary.structuredProofGroups[key]??={before:0,remaining:0,verified:0,scenarioOnly:0};group.before++;if(bucket(r.category)===b)group.remaining++;if(r.category==='verified dispatch')group.verified++;else if(witnesses.length)group.scenarioOnly++;}
  if(witnesses.length)r.httpScenarios=witnesses.map(w=>({id:w.id,variant:w.variant,fixture:w.fixture,passed:w.passed,credited:r.verified.includes(w.id)&&w.variant==='single'}));
}
const report=[summary,...detail.map(route=>({route})),...paired.map(httpScenario=>({httpScenario})),...mounted.platformAuthority.map(w=>({platformAuthority:w})),...tx.map(transaction=>({transaction})),...Object.entries(compositions).map(([id,leaves])=>({composition:{id,leaves}})),...unresolvedUi.map(ui=>({ui})),...errors.map(rawGap=>({rawGap}))].map(r=>JSON.stringify(r)).join('\n')+'\n';
const dest=new URL('./strict-owner-gaps.evidence.jsonl',import.meta.url);if(process.argv.includes('--write-evidence')){const tmp=new URL(dest.href+'.'+process.pid+'.tmp');fs.writeFileSync(tmp,report);fs.renameSync(tmp,dest);}else if(!fs.existsSync(dest)||fs.readFileSync(dest,'utf8').replaceAll('\r\n','\n')!==report){console.error('Owner gap evidence drift');process.exitCode=1;}
console.log(JSON.stringify({...summary,ownerSiteCounts:undefined,structuredProofGroups:undefined}));if(errors.length||unresolvedUi.length||summary.normalizedOpenSites)process.exitCode=1;
