import ts from 'typescript';
import path from 'node:path';

// Static call edges, NOT success/authorization proofs. Resolve lexical names in
// their defining module. Never visit a stored callback merely because it exists.
const walk=(n,f)=>{f(n);ts.forEachChild(n,c=>walk(c,f));};
const unwrap=n=>n&&(ts.isAsExpression(n)||ts.isParenthesizedExpression(n)||ts.isNonNullExpression(n))?unwrap(n.expression):n;
const func=n=>n&&(ts.isFunctionExpression(n)||ts.isArrowFunction(n)||ts.isFunctionDeclaration(n));
const loc=n=>{const f=n.getSourceFile(),p=f.getLineAndCharacterOfPosition(n.getStart());return `${f.fileName}:${p.line+1}:${p.character+1}`;};
const val=(n,env)=>({n:unwrap(n),env});
const raw=s=>({s});
export function wrapperEdges(scope,receiver,load){
  const modules=new Map(),blocked=raw('<unresolved>');
  function bind(ss,env){for(const s of ss){if(ts.isFunctionDeclaration(s)&&s.name)env.set(s.name.text,val(s,env));
    if(ts.isVariableStatement(s))for(const d of s.declarationList.declarations){if(ts.isIdentifier(d.name))env.set(d.name.text,s.declarationList.flags&ts.NodeFlags.Const?val(d.initializer,env):blocked);else for(const e of d.name.elements)if(e.name)env.set(e.name.getText(),blocked);}}}
  function module(sf){if(modules.has(sf.fileName))return modules.get(sf.fileName);const env=new Map();modules.set(sf.fileName,env);
    for(const s of sf.statements)if(ts.isImportDeclaration(s)&&s.moduleSpecifier.text.startsWith('.'))for(const e of s.importClause?.namedBindings?.elements??[]){const mod=path.posix.normalize(path.posix.join(path.posix.dirname(sf.fileName),s.moduleSpecifier.text)).replace(/^server\/operations\/index$/,'server/operations');env.set(e.name.text,{mod,name:(e.propertyName??e.name).text});}
    bind(sf.statements,env);return env;}
  const root=new Map(module(scope.getSourceFile()));root.set(receiver,raw('$app'));for(const p of scope.parameters??[])if(p.name.getText()!==receiver)root.set(p.name.getText(),blocked);bind(scope.body?.statements??[],root);
  const imported=new Map();function exportOf(v){const k=v.mod+'#'+v.name;if(imported.has(k))return imported.get(k);let result;try{const sf=load(v.mod+'.ts'),s=sf.statements.find(s=>s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)&&(s.name?.text===v.name||s.declarationList?.declarations.some(d=>d.name.getText()===v.name)));if(s)result=module(sf).get(v.name);}catch{/* unresolved module remains opaque */}imported.set(k,result);return result;}
  function resolve(v,depth=0){if(!v||depth>9)return blocked;if(v.mod)return v;if(ts.isIdentifier(v.n??{})){const found=v.env.get(v.n.text);if(found)return resolve(found,depth+1);}return v;}
  function render(v,d=0){v=resolve(v);if(v.s)return v.s;if(v.mod)return v.mod+'#'+v.name;if(!v.n||d>7)return '<unresolved>';
    const n=v.n,env=v.env,r=x=>render(val(x,env),d+1);
    if(ts.isStringLiteralLike(n))return JSON.stringify(n.text);
    if(ts.isPropertyAccessExpression(n))return r(n.expression)+'.'+n.name.text;
    if(ts.isCallExpression(n)){let f=resolve(val(n.expression,env));return (f.mod?f.mod+'#'+f.name:r(n.expression))+'('+n.arguments.map(r).join(',')+')';}
    if(ts.isObjectLiteralExpression(n))return '{'+n.properties.map(p=>ts.isSpreadAssignment(p)?'...'+r(p.expression):ts.isPropertyAssignment(p)?p.name.getText()+':'+r(p.initializer):ts.isShorthandPropertyAssignment(p)?p.name.text+':'+r(p.name):'<unresolved>').join(',')+'}';
    if(ts.isTemplateExpression(n)){const parts=n.templateSpans.map(p=>r(p.expression));if(parts.every(s=>s.startsWith('"')&&s.endsWith('"')))return JSON.stringify(n.templateSpans.reduce((s,p,i)=>s+JSON.parse(parts[i])+p.literal.text,n.head.text));return n.getText();}
    return n.getText().replace(/\s+/g,' ').slice(0,220);}
  return handler=>{const edges=[],services=[],unresolved=new Set();let budget=350;
    function enter(f,args,chain,consumer,guards){f=resolve(f);if(f.mod)f=resolve(exportOf(f));if(!func(f.n)||chain.length>7)return;const n=f.n,where=loc(n);if(chain.includes(where)||--budget<0)return;
      const env=new Map(f.env);for(const [i,p]of n.parameters.entries()){if(!ts.isIdentifier(p.name))return;env.set(p.name.text,args[i]??(p.initializer?val(p.initializer,env):blocked));}
      const next=[...chain,where];const b=unwrap(n.body);if(!b)return;
      if(func(b)){return {n:b,env};}
      function scan(p,local,conditions){if(!p||--budget<0)return;if(func(p))return;
        if(ts.isBlock(p)){const inner=new Map(local);bind(p.statements,inner);for(const st of p.statements)scan(st,inner,conditions);return;}
        if(ts.isIfStatement(p)||ts.isConditionalExpression(p)){scan(p.expression??p.condition,local,conditions);const condition=(p.expression??p.condition).getText();scan(p.thenStatement??p.whenTrue,local,[...conditions,condition]);scan(p.elseStatement??p.whenFalse,local,[...conditions,'!('+condition+')']);return;}
        if(ts.isTryStatement(p)){scan(p.tryBlock,local,conditions);if(p.catchClause)scan(p.catchClause.block,local,[...conditions,'exception']);if(p.finallyBlock)scan(p.finallyBlock,local,conditions);return;}
        if(ts.isCallExpression(p)){const name=p.expression,site=loc(p),v=x=>val(x,local),repr=x=>render(v(x));
          if(ts.isPropertyAccessExpression(name)){
            const method=name.name.text,base=repr(name.expression);
            if(['execute','read','preview'].includes(method)&&base==='server/operations#staffOperationsFor($app)'){
              edges.push({method,id:repr(p.arguments[0]),actor:repr(p.arguments[1]),input:repr(p.arguments[2]),transaction:p.arguments[3]?repr(p.arguments[3]):null,chain:[...next,site],conditions,consumer,statement:p.parent.getText().replace(/\s+/g,' ').slice(0,280)});
            }else if(method==='transaction'&&base==='server/db#db'&&func(unwrap(p.arguments[0]))){enter(v(p.arguments[0]),[raw('$transaction@'+site)],next,consumer,conditions);}
          }else if(ts.isIdentifier(name)){const target=resolve(v(name));
            if(target.mod==='server/services/operationalDependencyEvents'&&target.name==='withOperationalEventScope'&&func(unwrap(p.arguments[0]))){
              // Callback invocation is conditional evidence: record the definition
              // and do not assert post-commit effects or error handling are equivalent.
              const def=exportOf(target);if(def?.n&&def.n.body.getText().includes('await work()'))enter(v(p.arguments[0]),[],next,consumer,[...conditions,'scope callback @ '+loc(def.n)]);
            }else if(target.mod?.startsWith('server/services/')){const def=exportOf(target);if(def?.n)services.push({callee:target.mod+'#'+target.name,at:site,definition:loc(def.n),args:p.arguments.map(repr),chain:next,conditions});}
            else if(target.mod?.startsWith('server/operations/')||func(target.n)){const returned=enter(target,p.arguments.map(v),next,consumer,conditions);if(returned&&ts.isReturnStatement(p.parent))return returned;}
          }
        }
        ts.forEachChild(p,c=>{scan(c,local,conditions);});
      }
      scan(b,env,guards);
    }
    // Resolve decorator construction first; don't treat factory arguments as req/res.
    const n=unwrap(handler);let h=val(n,root);if(ts.isCallExpression(n)){const returned=enter(val(n.expression,root),n.arguments.map(a=>val(a,root)),[],null,[]);if(!returned)return null;h=returned;}
    const actual=resolve(h);if(!func(actual.n))return null;
    enter(h,[raw('$request'),raw('$response'),raw('$next')],[],actual.n.body.getText().replace(/\s+/g,' ').slice(0,580),[]);
    if(!edges.length&&!services.length)return null;
    return {edges:edges.slice(0,20),services:services.slice(0,12),truncated:budget<0||edges.length>20||services.length>12,scope:'lexical call sites only; dominance, outcome, and effects require separate proof'};
  };
}
