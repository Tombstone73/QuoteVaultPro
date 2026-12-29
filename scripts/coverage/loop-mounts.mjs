import ts from 'typescript';
import path from 'node:path';
const loc=n=>`${n.getSourceFile().fileName}:${n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line+1}`;
const unsupported=n=>{throw Error(`unsupported mount expression ${n?.getText()?.slice(0,100)}`);};
// Demand-driven evaluation of path, method and branch expressions only. Business
// functions are never executed. A declaration's transport array is not an output.
export function loopMounts(scope,receiver,source){
  const sites=[],issues=[],handled=new Set(),modules=new Map();let steps=0;
  const lazy=f=>{let ready=false,v;return ()=>{if(!ready){v=f();ready=true;}return v;};};
  function bind(ss,env){for(const s of ss){
    if(ts.isFunctionDeclaration(s)&&s.name)env.set(s.name.text,()=>({fn:s,env}));
    if(ts.isVariableStatement(s))for(const d of s.declarationList.declarations){
      const get=lazy(()=>{if(!(s.declarationList.flags&ts.NodeFlags.Const))unsupported(d);return val(d.initializer,env);});
      if(ts.isIdentifier(d.name))env.set(d.name.text,get);
      else if(ts.isObjectBindingPattern(d.name))for(const e of d.name.elements)env.set(e.name.getText(),()=>prop(get(),(e.propertyName??e.name).getText()));
    }
  }}
  function module(sf){if(modules.has(sf))return modules.get(sf);const env=new Map();modules.set(sf,env);bind(sf.statements,env);
    for(const s of sf.statements)if(ts.isImportDeclaration(s))for(const e of s.importClause?.namedBindings?.elements??[]){const name=(e.propertyName??e.name).text,mod=s.moduleSpecifier.text;
      env.set(e.name.text,lazy(()=>{const resolved=path.posix.join(path.posix.dirname(sf.fileName),mod);if(['defineStaffRead','defineStaffProtected'].includes(name)&&/^server\/operations(?:\/index)?$/.test(resolved))return {constructorName:name};if(!mod.startsWith('.'))unsupported(s);return module(source(resolved+'.ts')).get(name)();}));}
    for(const s of sf.statements)if(ts.isImportDeclaration(s)&&s.importClause?.namedBindings&&ts.isNamespaceImport(s.importClause.namedBindings)&&s.moduleSpecifier.text.startsWith('.')){
      const ns=s.importClause.namedBindings.name.text;env.set(ns,lazy(()=>{const target=source(path.posix.join(path.posix.dirname(sf.fileName),s.moduleSpecifier.text)+'.ts'),e=module(target),obj=Object.create(null);for(const [k,get]of e)if(target.statements.some(st=>st.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)&&(st.name?.text===k||st.declarationList?.declarations.some(d=>d.name.text===k))))Object.defineProperty(obj,k,{enumerable:true,get});return obj;}));}
    return env;
  }
  function prop(obj,key){if(!obj||!Object.hasOwn(obj,key))throw Error('unresolved property '+key);return obj[key];}
  function invoke(f,args){if(!f?.fn)throw Error('unknown factory');const env=new Map(f.env);f.fn.parameters.forEach((p,i)=>{
    if(ts.isIdentifier(p.name))env.set(p.name.text,args[i]??(()=>val(p.initializer,env)));
    else if(ts.isArrayBindingPattern(p.name))p.name.elements.forEach((e,j)=>env.set(e.name.getText(),()=>args[i]()[j]));else unsupported(p);
  });const b=f.fn.body;if(!ts.isBlock(b))return val(b,env);bind(b.statements,env);
    const returns=b.statements.filter(ts.isReturnStatement);if(returns.length!==1||returns[0]!==b.statements.at(-1)||b.statements.slice(0,-1).some(s=>!ts.isFunctionDeclaration(s)&&!ts.isVariableStatement(s)))unsupported(b);
    return val(returns[0].expression,env);}
  function val(n,env){if(!n||++steps>20000)unsupported(n);if(ts.isAsExpression(n)||ts.isParenthesizedExpression(n)||ts.isSatisfiesExpression(n))return val(n.expression,env);
    if(ts.isStringLiteralLike(n))return n.text;if(ts.isNumericLiteral(n))return Number(n.text);
    if(n.kind===ts.SyntaxKind.TrueKeyword||n.kind===ts.SyntaxKind.FalseKeyword)return n.kind===ts.SyntaxKind.TrueKeyword;
    if(ts.isIdentifier(n)){const get=env.get(n.text);if(!get)unsupported(n);return get();}
    if(ts.isArrowFunction(n)||ts.isFunctionExpression(n))return {fn:n,env};
    if(ts.isTemplateExpression(n))return n.templateSpans.reduce((p,s)=>p+val(s.expression,env)+s.literal.text,n.head.text);
    if(ts.isArrayLiteralExpression(n))return n.elements.flatMap(e=>ts.isSpreadElement(e)?val(e.expression,env):[val(e,env)]);
    if(ts.isObjectLiteralExpression(n)){const obj=Object.create(null);for(const p of n.properties){if(ts.isSpreadAssignment(p))unsupported(p);if(!p.name||ts.isComputedPropertyName(p.name))unsupported(p);Object.defineProperty(obj,p.name.text,{enumerable:true,get:lazy(()=>val(p.initializer??p.name,env))});}return obj;}
    if(ts.isConditionalExpression(n))return val(val(n.condition,env)?n.whenTrue:n.whenFalse,env);
    if(ts.isBinaryExpression(n)){const a=val(n.left,env);if(n.operatorToken.kind===ts.SyntaxKind.AmpersandAmpersandToken)return a&&val(n.right,env);const b=val(n.right,env);if(n.operatorToken.kind===ts.SyntaxKind.PlusToken)return a+b;if(n.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken)return a===b;}
    if(ts.isElementAccessExpression(n))return prop(val(n.expression,env),val(n.argumentExpression,env));
    if(ts.isPropertyAccessExpression(n))return prop(val(n.expression,env),n.name.text);
    if(ts.isCallExpression(n)){const f=n.expression,args=n.arguments.map(a=>lazy(()=>val(a,env)));
      if(f.getText()==='Object.values')return Object.values(args[0]());
      if(ts.isPropertyAccessExpression(f)){const base=val(f.expression,env);if(f.name.text==='map'&&Array.isArray(base))return base.map(v=>invoke(args[0](),[()=>v]));if(f.name.text==='toLowerCase'&&typeof base==='string')return base.toLowerCase();if(f.name.text==='startsWith'&&typeof base==='string')return base.startsWith(args[0]());}
      const callee=val(f,env);if(callee?.constructorName){const obj=n.arguments[0];if(!ts.isObjectLiteralExpression(obj))unsupported(n);
        const kind=callee.constructorName==='defineStaffRead'?'read':'protected';
        const effect=obj.properties.findLast(p=>p.name?.getText()===(kind==='read'?'read':'execute'));
        const names=new Set();function gather(b,depth=0){if(depth>2)return;const visit=p=>{if(ts.isCallExpression(p)){const f=p.expression.getText();if(/^[\w.()]+$/.test(f)&&f.length<80)names.add(f);if(ts.isIdentifier(p.expression)&&env.has(f))try{const fn=env.get(f)();if(fn?.fn)gather(fn.fn.body,depth+1);}catch{/* unsupported captured effect remains opaque */}}ts.forEachChild(p,visit);};visit(b);}
        if(effect){const body=effect.body??effect.initializer??effect;gather(body);if(ts.isIdentifier(body))names.add(body.text);}
        return {kind,effectAt:effect&&loc(effect),effects:[...names].sort(),get transports(){
          // Only skip statically known metadata that leaves the operation and its handler intact.
          for(const property of [...obj.properties].reverse()) {
            if(ts.isSpreadAssignment(property)) {
              const spread=val(property.expression,env);
              if(spread!=null&&['transports','read','execute','id','kind'].some(key=>Object.hasOwn(spread,key)))unsupported(property);
            } else if(ts.isComputedPropertyName(property.name??{}))unsupported(property);
            else if(property.name?.text==='transports')return val(property.initializer??property.name,env);
          }
          unsupported(obj);
        }};}
      return invoke(callee,args);
    }unsupported(n);
  }
  const base=new Map(module(scope.getSourceFile()));bind(scope.body?.statements??[],base);
  const readsTransport=n=>ts.isElementAccessExpression(n)&&ts.isPropertyAccessExpression(n.expression)&&n.expression.name.text==='transports'&&n.argumentExpression?.getText()==='0'||!!ts.forEachChild(n,readsTransport);
  for(const loop of scope.body?.statements??[]){if(!ts.isForOfStatement(loop)||!ts.isBlock(loop.statement))continue;
    const formLoop=ts.isCallExpression(loop.expression)&&loop.expression.expression.getText()==='Object.values'&&ts.isPropertyAccessExpression(loop.expression.arguments[0]??{})&&loop.expression.arguments[0].name.text==='forms';
    if(!readsTransport(loop.statement)&&!formLoop)continue;
    handled.add(loop);const start=sites.length;try{
      const binding=loop.initializer.declarations?.[0]?.name,tuple=binding&&ts.isArrayBindingPattern(binding),input=new Map(base),guardsByName=new Map();
      if(!binding||!(loop.initializer.flags&ts.NodeFlags.Const))unsupported(loop.initializer);
      if(formLoop){for(const s of scope.body.statements){if(s===loop)break;if(ts.isVariableStatement(s)&&s.declarationList.flags&ts.NodeFlags.Const)for(const d of s.declarationList.declarations)if(ts.isObjectBindingPattern(d.name)&&scope.parameters.some(p=>p.name.getText()===d.initializer?.getText()))for(const e of d.name.elements)if(ts.isIdentifier(e.name)&&!e.dotDotDotToken&&!e.initializer)input.set(e.name.text,()=>e.name.text);}}
      if(tuple){
        if(binding.elements.length!==2||binding.elements.some(e=>!ts.isBindingElement(e)||!ts.isIdentifier(e.name)||e.initializer||e.dotDotDotToken))unsupported(binding);
        // Only literal [operation, [guard,...]] rows; no mutable policy arrays or arbitrary spread iterables.
        let rows=loop.expression;while(ts.isAsExpression(rows)||ts.isParenthesizedExpression(rows))rows=rows.expression;
        if(!ts.isArrayLiteralExpression(rows)||!rows.elements.every(e=>ts.isArrayLiteralExpression(e)&&e.elements.length===2&&ts.isIdentifier(e.elements[0])&&ts.isArrayLiteralExpression(e.elements[1])&&e.elements[1].elements.every(ts.isIdentifier)))unsupported(rows);
        for(const s of scope.body.statements){if(s===loop)break;if(!ts.isVariableStatement(s)||!(s.declarationList.flags&ts.NodeFlags.Const))continue;
          for(const d of s.declarationList.declarations)if(ts.isObjectBindingPattern(d.name)&&scope.parameters.some(p=>ts.isIdentifier(p.name)&&p.name.text===d.initializer?.getText())){
            for(const e of d.name.elements)if(ts.isIdentifier(e.name)&&!e.initializer&&!e.dotDotDotToken&&(!e.propertyName||ts.isIdentifier(e.propertyName))){const guard={guard:(e.propertyName??e.name).text};guardsByName.set(e.name.text,guard);input.set(e.name.text,()=>guard);}
          }
        }
      }
      const entries=val(loop.expression,input),name=tuple?binding.elements[0].name.text:binding.text;if(!Array.isArray(entries)||!name)unsupported(loop);
      for(const entry of entries){const env=new Map(input),item=tuple?entry[0]:entry;env.set(name,()=>item);if(tuple)env.set(binding.elements[1].name.text,()=>entry[1]);const routeBindings=new Map();
        function statement(s){
          if(ts.isBlock(s)){for(const child of s.statements)statement(child);return;}
          if(ts.isVariableStatement(s)){bind([s],env);for(const d of s.declarationList.declarations){const i=d.initializer;if(i&&ts.isCallExpression(i)&&i.expression.getText()===receiver+'.route')routeBindings.set(d.name.getText(),{path:val(i.arguments[0],env),at:loc(i)});}return;}
          if(ts.isIfStatement(s)){const branch=val(s.expression,env)?s.thenStatement:s.elseStatement;if(branch)statement(branch);return;}
          if(ts.isContinueStatement(s))throw skip;
          if(!ts.isExpressionStatement(s)||!ts.isCallExpression(s.expression))unsupported(s);const n=s.expression,f=n.expression;
          if(ts.isPropertyAccessExpression(f)&&f.name.text==='register')return;
          if(!ts.isPropertyAccessExpression(f)&&!ts.isElementAccessExpression(f))unsupported(s);
          const obj=f.expression.getText(),route=routeBindings.get(obj);if(!route&&obj!==receiver)unsupported(s);
          const method=ts.isElementAccessExpression(f)?val(f.argumentExpression,env):f.name.text;if(!/^(get|patch|post|put|delete)$/.test(method))unsupported(s);
          const args=[...n.arguments],paths=route?route.path:val(args.shift(),env),handler=args.pop();if(!handler)unsupported(s);
          let candidate;if(ts.isCallExpression(handler))candidate=invoke(val(handler.expression,env),handler.arguments.map(a=>lazy(()=>val(a,env))));else candidate=val(handler,env);if(!candidate?.fn)unsupported(handler);
          const guards=args.flatMap(a=>{if(tuple){const spread=ts.isSpreadElement(a),arg=spread?a.expression:a;if(!ts.isIdentifier(arg)||spread&&arg.text!==binding.elements[1].name.text)unsupported(a);
              const guards=spread?val(arg,env):[val(arg,env)];if(!Array.isArray(guards)||guards.some(v=>![...guardsByName.values()].includes(v)))unsupported(a);return guards.map(v=>v.guard);}
            if(!ts.isSpreadElement(a))return [a.getText()];const g=a.expression;
            if(formLoop){const actual=val(g,env);if(!Array.isArray(actual)||actual.some(v=>typeof v!=='string'))unsupported(g);return actual;}
            const projected=new Map(env);for(const p of scope.parameters)if(ts.isObjectBindingPattern(p.name))for(const e of p.name.elements)projected.set(e.name.getText(),()=>e.name.getText());
            for(const s of scope.body.statements)if(ts.isVariableStatement(s))for(const d of s.declarationList.declarations)if(ts.isObjectBindingPattern(d.name)&&scope.parameters.some(p=>p.name.getText()===d.initializer?.getText()))for(const e of d.name.elements)projected.set(e.name.getText(),()=>e.name.getText());
            // A local policy array may close over middleware parameters.
            if(ts.isIdentifier(g)&&loop.statement.statements.some(s=>ts.isVariableStatement(s)&&s.declarationList.declarations.some(d=>d.name.getText()===g.text)))bind(loop.statement.statements.filter(ts.isVariableStatement),projected);
            return val(g,projected);});
          for(const p of [paths].flat()){if(typeof p!=='string'||!p.startsWith('/'))unsupported(s);sites.push({method:method.toUpperCase(),path:p,at:loc(n),allocation:route?.at??loc(n),handler:candidate.fn,guards,expectedStack:tuple||formLoop?[...guards,candidate.fn.name?.text??'<anonymous>']:undefined,effects:item.effects??[],effectAt:item.effectAt,callback:ts.isCallExpression(handler)?handler.arguments.find(ts.isArrowFunction):null});}
        }
        const skip={};try{statement(loop.statement);}catch(e){if(e!==skip)throw e;}
      }
    }catch(e){sites.length=start;issues.push(`${loc(loop)} unresolved loop mount: ${e.message}`);}
  }return {sites,issues,handled};
}
