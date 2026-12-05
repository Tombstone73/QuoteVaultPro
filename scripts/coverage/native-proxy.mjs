import ts from 'typescript';
import path from 'node:path';

const fail=()=>{throw new Error('outside proven adapter subset');};
const tag=type=>({type}), data=tag('data'),req=tag('request'),res=tag('response'),actor=tag('actor');
const shape=v=>v.type==='literal'?JSON.stringify(v.value):v.shape??v.type;
const lit=value=>({type:'literal',value});
const fn=n=>ts.isArrowFunction(n)||ts.isFunctionExpression(n)||ts.isFunctionDeclaration(n);
const unwrap=n=>n&&(ts.isParenthesizedExpression(n)||ts.isAsExpression(n)||ts.isNonNullExpression(n))?unwrap(n.expression):n;
const visit=(n,f)=>{f(n);ts.forEachChild(n,c=>visit(c,f));};

// Interpret only the adapter language: immutable locals, data extraction, lexical
// closures, response formatting, known registry and db methods. Never execute app code.
export function nativeProxyTracer(scope,receiver,imports,load) {
  const sf=scope.getSourceFile(),pos=n=>`${n.getSourceFile().fileName}:${n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line+1}`;
  const outer=new Map(),reject=tag('unsupported');
  for(const [name,[mod,exp]] of imports)outer.set(name,{type:'import',mod,exp});
  outer.set(receiver,tag('app'));
  for(const s of sf.statements)if(ts.isFunctionDeclaration(s)&&s.name)outer.set(s.name.text,{type:'closure',n:s,env:outer});
  for(const p of scope.parameters??[])if(ts.isIdentifier(p.name)&&p.name.text!==receiver)outer.set(p.name.text,reject);
  for(const s of sf.statements)if(ts.isVariableStatement(s)&&s.declarationList.flags&ts.NodeFlags.Const)for(const d of s.declarationList.declarations)if(ts.isIdentifier(d.name)&&d.initializer)outer.set(d.name.text,{type:'thunk',n:d.initializer,env:new Map(outer)});
  const roots=scope.body?.statements??scope.statements??[];
  for(const s of roots){
    if(ts.isFunctionDeclaration(s)&&s.name)outer.set(s.name.text,{type:'closure',n:s,env:outer});
    if(ts.isVariableStatement(s))for(const d of s.declarationList.declarations){
      if(ts.isIdentifier(d.name))outer.set(d.name.text,(s.declarationList.flags&ts.NodeFlags.Const)&&d.initializer?{type:'thunk',n:d.initializer,env:outer}:reject);
      else for(const e of d.name.elements)if(ts.isIdentifier(e.name??{}))outer.set(e.name.text,reject);
    }
  }
  const isImport=(v,mod,exp)=>v?.type==='import'&&v.mod===mod&&v.exp===exp;
  const exports=new Map();
  function importedValue(v){
    if(!load||v?.type!=='import'||!v.mod.startsWith('server/')||v.mod==='server/db'||v.mod==='server/operations'||v.mod.endsWith('/zod'))return v;
    const key=v.mod+'#'+v.exp;if(exports.has(key))return exports.get(key);exports.set(key,v);
    let target;try{target=load(v.mod+'.ts');}catch{return v;}
    const env=new Map();let exported=false;
    for(const s of target.statements){
      if(ts.isImportDeclaration(s))for(const e of s.importClause?.namedBindings?.elements??[])env.set(e.name.text,{type:'import',mod:path.posix.normalize(path.posix.join(path.posix.dirname(target.fileName),s.moduleSpecifier.text)),exp:(e.propertyName??e.name).text});
      if(ts.isFunctionDeclaration(s)&&s.name){env.set(s.name.text,{type:'closure',n:s,env});if(s.name.text===v.exp&&s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))exported=true;}
      if(ts.isVariableStatement(s))for(const d of s.declarationList.declarations){if(!ts.isIdentifier(d.name))continue;env.set(d.name.text,d.initializer&&(s.declarationList.flags&ts.NodeFlags.Const)?{type:'thunk',n:d.initializer,env}:reject);if(d.name.text===v.exp&&s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))exported=true;}
    }
    const result=exported?env.get(v.exp):v;exports.set(key,result);return result;
  }
  return handler=>{
    let steps=0,dispatches=0;
    function call(f,args,trail){
      if(f.type!=='closure')fail();
      const env=new Map(f.env);
      for(const [i,p] of f.n.parameters.entries()){
        if(!ts.isIdentifier(p.name)||p.dotDotDotToken)fail();
        env.set(p.name.text,args[i]??(p.initializer?expr(p.initializer,env,trail):reject));
      }
      const b=f.n.body, path=[...trail,`${f.n.parent?.name?.getText()??'callback'} @ ${pos(f.n)}`];
      return ts.isBlock(b)?block(b,env,path):expr(b,env,path);
    }
    function expr(node,env,path){
      const n=unwrap(node);if(!n||++steps>220)fail();
      if(ts.isIdentifier(n)){
        const v=importedValue(env.get(n.text));
        if(!v||v===reject)fail();return v.type==='thunk'?expr(v.n,v.env,path):v;
      }
      if(ts.isStringLiteralLike(n))return lit(n.text);if(ts.isNumericLiteral(n))return lit(Number(n.text));
      if(n.kind===ts.SyntaxKind.TrueKeyword||n.kind===ts.SyntaxKind.FalseKeyword)return lit(n.kind===ts.SyntaxKind.TrueKeyword);
      if(n.kind===ts.SyntaxKind.NullKeyword)return lit(null);
      if(fn(n))return {type:'closure',n,env:new Map(env)};
      if(ts.isAwaitExpression(n)){const v=expr(n.expression,env,path);return v.type==='result'?{...v,awaited:true}:v;}
      if(ts.isTemplateExpression(n))return lit(n.templateSpans.reduce((s,x)=>{const v=expr(x.expression,env,path);if(v.type!=='literal')fail();return s+v.value+x.literal.text;},n.head.text));
      if(ts.isPropertyAccessExpression(n)){
        const v=expr(n.expression,env,path);
        if(n.name.text==='id'&&v.type==='definition')return lit(v.id);
        if(v===req&&['body','query','params'].includes(n.name.text)||v.type==='data'||v===actor)return {type:'data',shape:`${shape(v)}.${n.name.text}`};
        fail();
      }
      if(ts.isObjectLiteralExpression(n)||ts.isArrayLiteralExpression(n)){
        if(ts.isObjectLiteralExpression(n)){
          const keys=new Set();for(const p of n.properties){if(!p.name)continue;const k=p.name.text;if(!k||keys.has(k))fail();keys.add(k);}
        }
        const values=ts.isArrayLiteralExpression(n)?n.elements.map(x=>expr(x,env,path)):n.properties.map(p=>{
          if(ts.isShorthandPropertyAssignment(p))return expr(p.name,env,path);
          if(ts.isPropertyAssignment(p)&&!ts.isComputedPropertyName(p.name))return expr(p.initializer,env,path);
          if(ts.isSpreadAssignment(p))return expr(p.expression,env,path);fail();});
        if(values.some(v=>!['data','literal','result','schema'].includes(v.type)))fail();
        const result=values.find(v=>v.type==='result');if(result){if(!ts.isObjectLiteralExpression(n)||n.properties.some(ts.isSpreadAssignment)||values.some(v=>!['literal','result'].includes(v.type))||values.filter(v=>v.type==='result').length!==1)fail();return {...result,projection:'{'+n.properties.map((p,i)=>p.name.text+':'+(values[i].type==='result'?values[i].projection:shape(values[i]))).join(',')+'}'};}
        if(ts.isObjectLiteralExpression(n)&&!n.properties.some(ts.isSpreadAssignment)){
          const literals={};n.properties.forEach((p,i)=>{const key=p.name.text,v=values[i];if(v.type==='literal')literals[key]=v.value;for(const [suffix,value] of Object.entries(v.literals??{}))literals[key+'.'+suffix]=value;});
          return {type:'data',literals,literalOnly:values.every(v=>v.type==='literal'),shape:'{'+n.properties.map((p,i)=>p.name.text+':'+shape(values[i])).join(',')+'}'};
        }return {type:'data',shape:ts.isArrayLiteralExpression(n)?'['+values.map(shape).join(',')+']':'{'+n.properties.map((p,i)=>ts.isSpreadAssignment(p)?'...'+shape(values[i]):p.name.text+':'+shape(values[i])).join(',')+'}'};
      }
      if(ts.isBinaryExpression(n)){
        const l=expr(n.left,env,path),r=expr(n.right,env,path);
        if(n.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken&&l.type==='literal'&&r.type==='literal')return lit(l.value===r.value);
        if(n.operatorToken.kind===ts.SyntaxKind.QuestionQuestionToken&&[l,r].every(v=>['literal','data'].includes(v.type)))return {type:'data',shape:`(${shape(l)}??${shape(r)})`};
        fail();
      }
      if(ts.isConditionalExpression(n)){
        const c=expr(n.condition,env,path);if(c.type!=='literal')fail();return expr(c.value?n.whenTrue:n.whenFalse,env,path);
      }
      if(!ts.isCallExpression(n)||n.questionDotToken)fail();
      const f=n.expression;
      if(ts.isPropertyAccessExpression(f)){
        const target=expr(f.expression,env,path),method=f.name.text,args=n.arguments.map(a=>expr(a,env,path));
        if(isImport(target,'server/db','db')&&method==='transaction'&&(args.length===1||args.length===2&&args[1].type==='data')){const tx=tag('tx');tx.active=true;const out=call(args[0],[tx],[...path,'transaction @ '+pos(n)]);tx.active=false;return out;}
        if(target.type==='registry'&&['read','execute'].includes(method)){
          const [id,a,input,tx]=args;if(id?.type!=='literal'||typeof id.value!=='string'||a!==actor||!input||!['data','literal'].includes(input.type)||
            (method==='execute'?(args.length!==4||!tx?.active):args.length!==3))fail();
          dispatches++;return {type:'result',id:id.value,kind:method==='read'?'read':'protected',literals:input.literals,inputShape:shape(input),projection:'$result',via:[...path,`${method} @ ${pos(n)}`]};
        }
        if(target===res&&['json','send'].includes(method)&&args.length===1){if(args[0].type==='result'&&!args[0].awaited)fail();return {...args[0],sent:true};}
        // Validate only pure Zod construction chains, never arbitrary .parse methods.
        if(target.type==='import'&&target.mod.endsWith('/zod')&&target.exp==='z'&&['object','string','number','boolean','enum'].includes(method))return tag('schema');
        if(target.type==='schema'&&['strict','optional','nullable','min','max','int','default'].includes(method)&&args.every(a=>a.type==='literal'))return target;
        if(target.type==='schema'&&method==='parse'&&args.length===1&&args[0].type==='data')return {type:'data',shape:`${f.expression.getText()}.parse(${shape(args[0])})`};
        fail();
      }
      const target=expr(f,env,path);
      if(isImport(target,'server/operations','defineStaffRead')||isImport(target,'server/operations','defineStaffProtected')){
        const obj=n.arguments[0];if(!obj||!ts.isObjectLiteralExpression(obj))fail();
        const last=obj.properties.findLast(p=>ts.isSpreadAssignment(p)||ts.isComputedPropertyName(p.name??{})||p.name?.getText()==='id');
        if(!last||!ts.isPropertyAssignment(last)||last.name.getText()!=='id'||!ts.isStringLiteralLike(last.initializer))fail();return {type:'definition',id:last.initializer.text};
      }
      const args=n.arguments.map(a=>expr(a,env,path));
      if(isImport(target,'server/operations','staffOperationsFor')&&args.length===1&&args[0]?.type==='app')return tag('registry');
      if(isImport(target,'server/operations','staffActorFromRequest')&&args.length===1&&args[0]===req)return actor;
      return call(target,args,path);
    }
    function safeCatch(clause,env){
      if(!clause)return;
      // Error-only formatting: reject nested functions, storage, recovery success,
      // reassignment, and arbitrary calls even when hidden in a response payload.
      const response=[...env].filter(([,v])=>v===res).map(([k])=>k);
      const errorName=clause.variableDeclaration?.name.getText();
      // This shared formatter only selects error fields, logs, and sends a failure.
      // Match its entire executable body; a direct fallback in it invalidates proof.
      const only=clause.block.statements.length===1&&clause.block.statements[0];
      if(only&&ts.isReturnStatement(only)&&only.expression&&ts.isCallExpression(only.expression)){
        const site=only.expression,helper=env.get(site.expression.getText());
        if(helper?.type==='closure'&&helper.n.parameters.map(p=>p.name.getText()).join(',')==='res,err'&&site.arguments.length===2&&response.includes(site.arguments[0].getText())&&site.arguments[1].getText()===errorName&&helper.n.body.getText().replace(/\s+/g,'')==='{conststatus=(errasany)?.status||500;constcode=(errasany)?.code;constmessage=(errasany)?.message||"Requestfailed.";if(status>=500){console.error("[CustomerPortalAccessRoutes]",err);}returnres.status(status).json({success:false,code,message});}')return;
      }
      visit(clause.block,n=>{
        if(fn(n)||ts.isNewExpression(n)||ts.isAwaitExpression(n)||ts.isVariableDeclaration(n)||ts.isElementAccessExpression(n)||ts.isThrowStatement(n)||ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.EqualsToken)fail();
        if(ts.isCallExpression(n)){
          const f=n.expression;if(ts.isIdentifier(f)&&env.get(f.text)?.exp==='fromZodError'&&env.get(f.text)?.mod.endsWith('/zod-validation-error')&&n.arguments[0]?.getText()===errorName)return;
          if(ts.isPropertyAccessExpression(f)){
            if(f.expression.getText()==='console'&&f.name.text==='error')return;
            if(response.includes(f.expression.getText())&&f.name.text==='status'&&n.arguments.length===1){const v=n.arguments[0];if(ts.isNumericLiteral(v)&&Number(v.text)>=400&&Number(v.text)<600||v.getText()===`${errorName}.status`||ts.isConditionalExpression(v)&&v.whenTrue.getText()===`${errorName}.status`&&ts.isNumericLiteral(v.whenFalse)&&Number(v.whenFalse.text)>=400)return;}
            if(f.name.text==='json'&&ts.isCallExpression(f.expression)&&ts.isPropertyAccessExpression(f.expression.expression)&&response.includes(f.expression.expression.expression.getText())&&f.expression.expression.name.text==='status')return;
          }fail();
        }
      });
    }
    function block(b,env,path){
      let last,completedWrite;
      for(let i=0;i<b.statements.length;i++){
        const s=b.statements[i];
        if(ts.isTryStatement(s)&&i===b.statements.length-1&&!s.finallyBlock){safeCatch(s.catchClause,env);return block(s.tryBlock,new Map(env),path);}
        if(ts.isVariableStatement(s)&&s.declarationList.flags&ts.NodeFlags.Const){
          for(const d of s.declarationList.declarations){if(!d.initializer)fail();const v=expr(d.initializer,env,path);
            if(ts.isIdentifier(d.name))env.set(d.name.text,v);
            else if(ts.isObjectBindingPattern(d.name)&&v.type==='data'){const used=[];for(const e of d.name.elements){if(!ts.isIdentifier(e.name)||e.initializer||e.propertyName&&!ts.isIdentifier(e.propertyName))fail();const key=(e.propertyName??e.name).text;env.set(e.name.text,{type:'data',shape:e.dotDotDotToken?`omit(${shape(v)},${used.join(',')})`:shape(v)+'.'+key});used.push(key);}}
            else fail();}
        }else if(ts.isReturnStatement(s)||ts.isExpressionStatement(s)){
          if(i===b.statements.length-2&&ts.isExpressionStatement(s)&&ts.isAwaitExpression(s.expression)){completedWrite=expr(s.expression,env,path);if(completedWrite.kind!=='protected')fail();continue;}
          if(i!==b.statements.length-1)fail();last=expr(s.expression,env,path);
          if(ts.isExpressionStatement(s)&&!(ts.isCallExpression(s.expression)&&ts.isPropertyAccessExpression(s.expression.expression)&&env.get(s.expression.expression.expression.getText())===res))fail();
        }else fail();
      }
      return last?.type==='data'&&last.sent&&last.literalOnly&&completedWrite?{...completedWrite,sent:true,projection:shape(last),ack:true}:last??reject;
    }
    try{
      // Outer bindings belong to the registrar only. Do not capture names from a
      // different enclosing block/loop/factory when identifying a mounted handler.
      for(let p=handler.parent;p&&p!==scope;p=p.parent)if(fn(p)||ts.isBlock(p)&&p!==scope.body)return [];
      const h=expr(handler,outer,[]),out=call(h,[req,res,reject],[]);return out.type==='result'&&out.sent&&dispatches===1&&(out.ack||['$result','{success:true,data:$result}','{data:$result}','{success:true}'].includes(out.projection))?[{id:out.id,kind:out.kind,literals:out.literals,inputShape:out.inputShape,projection:out.projection,actor:'staffActorFromRequest(request)',via:out.via}]:[];
    }catch{return [];}
  };
}
