import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {tray0300} from '../../tray0300.ts';
for (const [size,prefix,yieldPerSheet] of [
 [{length:24,width:18,height:3},'',3],
 [{length:12,width:9,height:5},'deep-',8]
]) {
const pair=tray0300(size);
for(const part of ['base','lid']){
 const fixture=JSON.parse(readFileSync(new URL('./fixtures/'+prefix+part+'.json',import.meta.url)));
 const blank=pair[part];
 const remaining=fixture.paths.slice();
 let maxError=Math.max(Math.abs(blank.width-fixture.width),Math.abs(blank.height-fixture.height));
 for(const path of blank.paths){
  const error=points=>Math.max(...points.flat().map((n,i)=>Math.abs(n-path.points.flat()[i])));
  const errors=remaining.map(ref=>ref.op===path.op && ref.points.length===path.points.length?
    Math.min(error(ref.points),error([...ref.points].reverse())):Infinity);
  const best=Math.min(...errors);
  assert.ok(best<0.00002,JSON.stringify({part,path,best}));
  maxError=Math.max(maxError,best);
  remaining.splice(errors.indexOf(best),1);
 }
 assert.equal(remaining.length,0);
 assert.equal(blank.paths.filter(p=>p.points.length===4).length,4);
 const fit=(w,h)=>Math.floor(95.75/w)*Math.floor(47.75/h);
 assert.equal(fit(blank.width,blank.height),yieldPerSheet);
 assert.equal(fit(blank.height,blank.width),yieldPerSheet);
 console.log({part,paths:blank.paths.length,maxError,width:blank.width,height:blank.height});
}
if (prefix === 'deep-') {
 // Two rows of four, with one-eighth inch between blanks and at stock edges.
 assert.ok(4*Math.max(pair.base.width,pair.lid.width)+3*0.125 <= 95.75);
 assert.ok(pair.base.height+pair.lid.height+0.125 <= 47.75);
 assert.equal(pair.base.spanX - 2*pair.base.wall,2);
 assert.equal(pair.lid.spanX - 2*pair.lid.wall,2.0625);
}
assert.deepEqual(pair,tray0300({...size,lidHeight:size.height}));
assert.deepEqual(pair.base,tray0300({...size,lidHeight:2}).base);
assert.throws(()=>tray0300({...size,height:0}));
assert.throws(()=>tray0300({...size,length:4}));
}
