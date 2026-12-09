import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {census} from './staff-surface.mjs';
import {semanticInventory,checkSemantic} from './semantic-inventory.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),dest=new URL('./ec2f-inventory.evidence.jsonl',import.meta.url);
const supplied=process.argv.slice(2).find(a=>!a.startsWith('--'));
const initial=supplied?JSON.parse(fs.readFileSync(supplied,'utf8')):fs.readFileSync(dest,'utf8').trim().split('\n').slice(1).map(s=>{const r=JSON.parse(s);return {nativeOwner:r.checkpointAt.split(':')[0],transport:r.transport,at:r.checkpointAt};});
assert.equal(createHash('sha256').update(JSON.stringify(initial)).digest('hex'),'0a9ff84799483cb1836f9afd332471a12de73c75d58cfa60796a6935d3a07dd1','checkpoint cohort changed');
assert.equal(initial.length,213);const source=census(root,new Map(),{semantic:true}),inv=semanticInventory(source),bySite=new Map();
for(const op of inv.operations)for(const n of op.native){const key=n.at.split(':')[0]+'#'+n.transport;bySite.set(key,[...(bySite.get(key)??[]),{op,n}]);}
const rows=initial.map(old=>{const site=bySite.get(old.nativeOwner+'#'+old.transport);assert.ok(site?.length,'missing intent: '+old.transport);const {n,op}=site[0];return {transport:old.transport,checkpointAt:old.at,at:n.at,owner:op.owner,intents:site.map(s=>s.op.semanticId),guards:n.guards,handlerAt:n.handler.at,handler:n.handler.reference,witness:n.witness,actorScope:n.actorScope??'see native guards; actor parity not established',ui:n.ui,uiStatus:n.uiStatus,nativeValidators:n.handler.calls.filter(f=>/parse|validat|assert|require/i.test(f)),nativeInputs:n.handler.literalCalls.filter(s=>/(?:req\.(?:body|query|params)|requestKey|binding:|callback:)/.test(s)).slice(0,24),review:n.reviewDecision};});
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
assert.deepEqual(inv.errors,[]);const summary={checkpoint:'ec2f1eaa6',cohort:rows.length,cohortDigest:hash(initial),inventoryDigest:checkSemantic(inv,null,'write').inventoryDigest,sourceTransports:inv.summary.sourceTransportKeys,semanticIds:inv.summary.semanticIds,unmapped:inv.remainder.length,unresolved:inv.summary.dispositions.unresolved??0,printers:rows.filter(r=>r.at.includes('printerProfiles.routes')).length,scope:'Native semantic identification only. Not authority, execution, or parity credit.'};
const strict=fs.readFileSync(new URL('./strict-owner-gaps.evidence.jsonl',import.meta.url),'utf8').trim().split('\n').map(JSON.parse);
assert.equal(strict[0].inventoryDigest,summary.inventoryDigest,'regenerate frozen strict report before cohort publication');
const sites=strict.flatMap(x=>x.route??[]);for(const r of rows){const matches=sites.filter(s=>s.transport===r.transport&&s.at===r.at);assert.equal(matches.length,1,r.transport);const s=matches[0];r.proofStatus=s.category;r.declared=s.declared;r.verified=s.verified;}
summary.proofCategories=Object.fromEntries([...new Set(rows.map(r=>r.proofStatus))].map(k=>[k,rows.filter(r=>r.proofStatus===k).length]));
summary.sourceDigest=strict[0].sourceDigest;
const report=[summary,...rows].map(r=>JSON.stringify(r)).join('\n')+'\n';if(process.argv.includes('--write-evidence'))fs.writeFileSync(dest,report);else assert.equal(fs.readFileSync(dest,'utf8').replaceAll('\r\n','\n'),report,'native intent evidence drift');console.log(JSON.stringify(summary));
