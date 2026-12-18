import {centerJoint,referenceWithDust,referenceWithoutDust} from '../../centerJoint.ts';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
// Split collinear paths at all observed endpoints, retaining multiplicity.
// This catches duplicate and missing cuts regardless of original PDF grouping.
export function compare(actual,expected) {
 const all = [...actual,...expected];
 const ends = all.flatMap(([,x,y,u,v])=>[[x,y],[u,v]]);
 function pieces(lines) {
  const result=[];
  for(const [op,x,y,u,v] of lines) {
   const dx=u-x,dy=v-y;
   assert.ok(dx||dy);
   const pos = ([a,b])=>(a-x)*dx+(b-y)*dy;
   const points = ends.filter(([a,b])=>(a-x)*dy===(b-y)*dx &&
    pos([a,b])>=0 && pos([a,b])<=dx*dx+dy*dy).sort((a,b)=>pos(a)-pos(b));
   for(let i=1;i<points.length;i++){
    const a=points[i-1].join(),b=points[i].join();
    if(a!==b)result.push([op,...[a,b].sort()].join(':'));
   }
  }
  assert.equal(new Set(result).size,result.length);
  return result.sort();
 }
 assert.deepEqual(pieces(actual),pieces(expected));
}
for(const [name,profile,length,width,height,w,h] of [
 ['without',referenceWithoutDust,8.5,6.25,2.25,17.375,17.75],
 ['with',referenceWithDust,20,18.5,1,26.375,40.25]
]){
 const fixture=JSON.parse(readFileSync(new URL('./fixtures/'+name+'.json',import.meta.url)));
 const blank=centerJoint({length,width,height},profile);
 compare(blank.lines,fixture.lines);
 assert.equal(blank.width,w);
 assert.equal(blank.height,h);
 console.log(name,w,h,blank.area,blank.lines.length,fixture.lines.length);
 const yard=centerJoint({length:24.25,width:18.25,height:3},profile);
 console.log('yard trial',yard.width,yard.height);
 assert.throws(()=>centerJoint({length,width,height},{...profile,jointGap:100}));
}
