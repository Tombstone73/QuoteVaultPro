import ts from 'typescript';
import fs from 'node:fs';

// Bound the runtime sample matrix to actual leaf-read expressions in reachable
// composition handlers. Unknown dynamic selectors are errors, not ignored edges.
export function compositionSource(content=fs.readFileSync(new URL('../../server/services/investigation/staffInvestigation.ts',import.meta.url),'utf8')){
  const sf=ts.createSourceFile('staffInvestigation.ts',content,ts.ScriptTarget.Latest,true);
  const walk=(n,f)=>{f(n);ts.forEachChild(n,c=>walk(c,f));};
  const functions=new Map(),vars=new Map(),registrations=[],errors=[];
  const unwrap=n=>ts.isAsExpression(n)||ts.isParenthesizedExpression(n)?unwrap(n.expression):n;
  walk(sf,n=>{if(ts.isVariableDeclaration(n)&&n.initializer){vars.set(n.name.getText(),unwrap(n.initializer));if(ts.isArrowFunction(n.initializer))functions.set(n.name.getText(),n.initializer.body);}
    if(ts.isCallExpression(n)&&n.expression.getText()==='ops.registerComposedRead')registrations.push(n);});
  const table=vars.get('sources'),selectors=[];
  if(table&&ts.isObjectLiteralExpression(table))for(const p of table.properties){const tuple=p.initializer;if(!tuple||!ts.isArrayLiteralExpression(tuple)||tuple.elements.slice(0,2).some(n=>!ts.isStringLiteralLike(n)))errors.push('unresolved investigation selector table');else selectors.push(tuple.elements.slice(0,2).map(n=>n.text));}
  const edges={};
  for(const site of registrations){const obj=site.arguments[0]?.arguments?.[0];if(!obj||!ts.isObjectLiteralExpression(obj)){errors.push('unresolved composed registration');continue;}
    const id=obj.properties.find(p=>p.name?.getText()==='id')?.initializer?.text,body=obj.properties.find(p=>p.name?.getText()==='read')?.body;
    if(!id||!body){errors.push('unresolved composition body');continue;}
    const leaves=new Set(),visited=new Set();function scan(b){if(visited.has(b))return;visited.add(b);walk(b,n=>{
      if(!ts.isCallExpression(n))return;const fn=n.expression.getText();if(functions.has(fn))scan(functions.get(fn));
      if(!['ops.read','ops.readWithReceipt'].includes(fn))return;const a=n.arguments[0],literal=vars.get(a.getText());
      if(ts.isStringLiteralLike(a))leaves.add(a.text);
      else if(literal&&ts.isStringLiteralLike(literal))leaves.add(literal.text);
      else if(a.getText()==='sources[type][0]')selectors.forEach(s=>leaves.add(s[0]));
      else if(a.getText()==='op'&&b.getText().includes('const [,op,key] = sources[r.type]'))selectors.forEach(s=>leaves.add(s[1]));
      else errors.push(`${id}: untraced source selector ${a.getText()}`);
    });}scan(body);
    // History delegates document IDs directly to timeline.events, not to detail().
    // Narrow the shared detail helper only for this syntactically guarded branch.
    const documents=vars.get('documents');
    if(id==='investigation.history'&&body.getText().replace(/\s+/g,'').includes('if(!documents.safeParse(i.resource.type).success){const{row,ref}=awaitdetail(a,i.resource);')&&documents?.expression?.getText()==='z.enum'){
      const docKinds=documents.arguments[0]?.elements?.map(x=>x.text)??[];
      for(const p of table.properties)if(docKinds.includes(p.name.text))leaves.delete(p.initializer.elements[1].text);
    }
    edges[id]=[...leaves].sort();
  }return {edges,errors};
}
