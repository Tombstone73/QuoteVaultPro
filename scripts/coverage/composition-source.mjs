import ts from 'typescript';
import fs from 'node:fs';

// Bound the runtime sample matrix to actual leaf-read expressions in reachable
// composition handlers. Unknown dynamic selectors are errors, not ignored edges.
export function compositionSource(content){
  if(content===undefined){const sources=['../../server/services/investigation/staffInvestigation.ts','../../server/operations/orders.ts'].map(p=>compositionSource(fs.readFileSync(new URL(p,import.meta.url),'utf8')));return {edges:Object.assign({},...sources.map(s=>s.edges)),errors:sources.flatMap(s=>s.errors)};}
  const sf=ts.createSourceFile('staffInvestigation.ts',content,ts.ScriptTarget.Latest,true);
  const walk=(n,f)=>{f(n);ts.forEachChild(n,c=>walk(c,f));};
  const functions=new Map(),vars=new Map(),registrations=[],errors=[];
  const unwrap=n=>ts.isAsExpression(n)||ts.isParenthesizedExpression(n)?unwrap(n.expression):n;
  walk(sf,n=>{if(ts.isVariableDeclaration(n)&&n.initializer){vars.set(n.name.getText(),unwrap(n.initializer));if(ts.isArrowFunction(n.initializer))functions.set(n.name.getText(),n.initializer.body);}
    if(ts.isCallExpression(n)&&n.expression.getText()==='ops.registerComposedRead')registrations.push(n);});
  const table=vars.get('sources'),selectors=[];
  if(table&&ts.isObjectLiteralExpression(table))for(const p of table.properties){const tuple=p.initializer;if(!tuple||!ts.isArrayLiteralExpression(tuple)||tuple.elements.slice(0,2).some(n=>!ts.isStringLiteralLike(n)))errors.push('unresolved investigation selector table');else selectors.push(tuple.elements.slice(0,2).map(n=>n.text));}
  const edges={};
  for(const site of registrations){const obj=site.arguments[0]?.arguments?.[0]??site.arguments[0];if(!obj||!ts.isObjectLiteralExpression(obj)){errors.push('unresolved composed registration');continue;}
    const reader=obj.properties.find(p=>p.name?.getText()==='read'),id=obj.properties.find(p=>p.name?.getText()==='id')?.initializer?.text;
    let body=reader?.body??reader?.initializer?.body;
    if(!body&&reader?.initializer&&ts.isIdentifier(reader.initializer)) {
      let enclosing=site.parent;
      while(enclosing&&!ts.isBlock(enclosing)&&!ts.isSourceFile(enclosing))enclosing=enclosing.parent;
      const declarations=enclosing?.statements.filter(s=>ts.isFunctionDeclaration(s)&&s.name?.text===reader.initializer.text)??[];
      if(declarations.length===1)body=declarations[0].body;
    }
    if(!id||!body){errors.push('unresolved composition body');continue;}
    const leaves=new Set(),visited=new Set();function scan(b){if(visited.has(b))return;visited.add(b);walk(b,n=>{
      if(!ts.isCallExpression(n))return;const fn=n.expression.getText();if(functions.has(fn))scan(functions.get(fn));
      if(!['ops.read','ops.readWithReceipt'].includes(fn))return;const a=n.arguments[0],literal=vars.get(a.getText());
      if(ts.isStringLiteralLike(a))leaves.add(a.text);
      else if(ts.isPropertyAccessExpression(a)&&a.name.text==='id'&&vars.get(a.expression.getText())?.expression?.getText()==='defineStaffRead'){
        const key=vars.get(a.expression.getText()).arguments[0]?.properties?.find(p=>p.name?.getText()==='id')?.initializer;if(key&&ts.isStringLiteralLike(key))leaves.add(key.text);else errors.push(`${id}: unresolved read ID ${a.getText()}`);
      }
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
