import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {freshNativeSiteProof} from './native-site-proof.mjs';
import {nativeSiteSourceDigest} from './native-site-source.mjs';
import {census} from './staff-surface.mjs';
import {compare,linkUi,normalRegistration} from './check-staff-surface.mjs';
import {checkSemantic,semanticInventory} from './semantic-inventory.mjs';
import {ownerGaps,reviewedExclusions} from './strict-owner-gap.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
// Run the actual producer. Never accept caller-supplied receipts or use evidence
// from a different checkout as proof. Producer creates and removes its own PG.
const startDigest=nativeSiteSourceDigest();
const source=census(root,new Map(),{semantic:true}),mounted=normalRegistration(),inventory=semanticInventory(source),{rows,errors,integrityErrors}=compare(source,mounted,reviewedExclusions(inventory)),ui=linkUi(source.ui,rows,mounted);
const inventoryDigest=checkSemantic(inventory,null,'write').inventoryDigest;
if(integrityErrors.length||inventory.errors.length)throw Error([...integrityErrors,...inventory.errors].join('\n'));
const tx=freshNativeSiteProof({inventory,inventoryDigest,mounted});if(nativeSiteSourceDigest()!==startDigest)throw Error('Source changed between census and native transaction evidence');
const {summary,rows:detail,unresolvedUi,compositions}=ownerGaps(inventory,rows,ui,mounted,tx);
summary.inventoryDigest=inventoryDigest;summary.sourceDigest=startDigest;summary.rawRouteFailures=compare(source,mounted).errors.length;summary.strictRouteFailures=errors.length;
summary.platformAuthoritySites=mounted.platformAuthority.length;
const report=[summary,...detail.map(route=>({route})),...mounted.platformAuthority.map(w=>({platformAuthority:w})),...tx.map(transaction=>({transaction})),...Object.entries(compositions).map(([id,leaves])=>({composition:{id,leaves}})),...unresolvedUi.map(ui=>({ui})),...errors.map(rawGap=>({rawGap}))].map(r=>JSON.stringify(r)).join('\n')+'\n';
const dest=new URL('./strict-owner-gaps.evidence.jsonl',import.meta.url);if(process.argv.includes('--write-evidence')){const tmp=new URL(dest.href+'.'+process.pid+'.tmp');fs.writeFileSync(tmp,report);fs.renameSync(tmp,dest);}else if(!fs.existsSync(dest)||fs.readFileSync(dest,'utf8').replaceAll('\r\n','\n')!==report){console.error('Owner gap evidence drift');process.exitCode=1;}
console.log(JSON.stringify({...summary,ownerSiteCounts:undefined}));if(errors.length||unresolvedUi.length||summary.normalizedOpenSites)process.exitCode=1;
