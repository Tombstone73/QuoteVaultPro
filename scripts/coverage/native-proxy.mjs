import ts from 'typescript';

// Conservative proof for the straight-line handler/adapter subset. Unsupported
// branches, factories, shadowing, and dynamic IDs are gaps, not proxy evidence.
export function nativeProxyTracer(scope, receiver, imports) {
  const sf=scope.getSourceFile(), vars=new Map(), names=new Map();
  const pos=n=>`${sf.fileName}:${sf.getLineAndCharacterOfPosition(n.getStart()).line+1}`;
  const text=n=>n?.getText()??'';
  const imported=(n,mod,name)=>imports.get(text(n))?.join('#')===`${mod}#${name}`;
  function collect(n) {
    if(ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const k=n.name.text;
      names.set(k,(names.get(k)??0)+1);
      if(n.parent.flags&ts.NodeFlags.Const) vars.set(k,n.initializer);
    }
    ts.forEachChild(n,collect);
  }
  collect(scope);
  const resolve=n=>n && ts.isIdentifier(n) && names.get(n.text)===1 ? vars.get(n.text):null;
  function registry(n) {
    const init=resolve(n)??n;
    return init && ts.isCallExpression(init) && imported(init.expression,'server/operations','staffOperationsFor') && text(init.arguments[0])===receiver;
  }
  return handler=>{
    const proof=[];
    function run(n,env,trail,depth=0) {
      if(!n || depth>6)return;
      if(ts.isAwaitExpression(n)||ts.isParenthesizedExpression(n))return run(n.expression,env,trail,depth);
      if(!ts.isCallExpression(n))return;
      const fn=n.expression;
      if(ts.isPropertyAccessExpression(fn) && ['execute','read'].includes(fn.name.text) && registry(fn.expression)) {
        const input=n.arguments[0], id=env.get(text(input))??(ts.isStringLiteralLike(input)?input.text:undefined);
        if(id && n.arguments[1] && ts.isCallExpression(n.arguments[1]) && imported(n.arguments[1].expression,'server/operations','staffActorFromRequest')) proof.push({id,kind:fn.name.text==='read'?'read':'protected',via:[...trail,`${text(fn)} @ ${pos(n)}`]});
        return;
      }
      if(ts.isPropertyAccessExpression(fn) && fn.name.text==='transaction' && imported(fn.expression,'server/db','db')) {
        const cb=n.arguments[0];
        if(cb && ts.isArrowFunction(cb)) body(cb.body,env,[...trail,`transaction @ ${pos(cb)}`],depth+1);
        return;
      }
      const helper=resolve(fn);
      if(helper && (ts.isArrowFunction(helper)||ts.isFunctionExpression(helper))) {
        const inner=new Map();
        helper.parameters.forEach((p,i)=>{const arg=n.arguments[i];if(arg)inner.set(text(p.name),ts.isStringLiteralLike(arg)?arg.text:env.get(text(arg)));});
        body(helper.body,inner,[...trail,`${text(fn)} @ ${pos(helper)}`],depth+1);
      }
    }
    function body(b,env,trail,d) {
      if(!ts.isBlock(b))return run(b,env,trail,d);
      if(b.statements.length===1 && ts.isTryStatement(b.statements[0]) && !b.statements[0].finallyBlock) b=b.statements[0].tryBlock;
      // Only credit awaited or returned calls on unconditional success paths. Mixed
      // handlers with a direct storage/SQL write in the success block fail closed.
      const sites=[];
      for(const s of b.statements){
        if(ts.isVariableStatement(s)) { for(const v of s.declarationList.declarations) if(v.initializer && ts.isAwaitExpression(v.initializer))sites.push(v.initializer); }
        else if(ts.isExpressionStatement(s)||ts.isReturnStatement(s)) {
          const e=s.expression;if(!e)return;
          if(ts.isAwaitExpression(e))sites.push(e);
          else if(ts.isCallExpression(e) && ['res.json','res.send','res.end'].includes(text(e.expression))) {for(const arg of e.arguments)if(ts.isAwaitExpression(arg))sites.push(arg);}
          else if(ts.isReturnStatement(s))sites.push(e); else return;
          if(ts.isReturnStatement(s))break;
        }else return;
      }
      if(sites.length===1)run(sites[0],env,trail,d);
    }
    const h=resolve(handler)??handler;
    if(h && (ts.isArrowFunction(h)||ts.isFunctionExpression(h)))body(h.body,new Map(),[pos(h)],0);
    return proof;
  };
}
