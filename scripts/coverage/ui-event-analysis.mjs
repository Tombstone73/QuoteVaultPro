import path from 'node:path';
import {createHash} from 'node:crypto';
import ts from 'typescript';

const at = n => `${n.getSourceFile().fileName}:${n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
const unwrap = n => n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) ? unwrap(n.expression) : n;
const constant = d => ts.isVariableDeclaration(d) && (d.parent.flags & ts.NodeFlags.Const);
const callable = n => n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n));
const literal = n => n && (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) || [ts.SyntaxKind.TrueKeyword,ts.SyntaxKind.FalseKeyword,ts.SyntaxKind.NullKeyword].includes(n.kind));
const auditedClient = 'client/src/lib/queryClient.ts';
const pointer = (node,env) => ({node:unwrap(node),env});

function overlaps(method,url,r){
  if(r.method!==method&&r.method!=='ALL'&&!(method==='HEAD'&&r.method==='GET'))return false;
  const parts=url.split('?')[0].toLowerCase().replace(/\/$/,'').split('/'),segments=r.path.toLowerCase().replace(/\/$/,'').split('/');
  for(let i=0;i<segments.length;i++){
    const s=segments[i];if(!/^[\w-]*$/.test(s)&&!/^:\w+$/.test(s))return true;
    if(parts[i]===undefined||(!s.startsWith(':')&&s!==parts[i]))return false;
  }
  return segments.length===parts.length;
}

// Source and runtime are independent inputs. A matching URL alone does not
// identify a live handler; unresolved partial traces are never reconsidered.
export function mountedUiEvent(evidence,rows,mounted){
  if(evidence?.[0]!=='ui-native-request')return evidence??['unresolved-event'];
  const proof=evidence[1],requests=proof.effects.filter(e=>e.kind==='request');
  const confirmed=requests.length&&mounted&&!mounted.unresolved?.length&&requests.every(e=>{
    const method=e.transport.split(' ')[0],matches=mounted.paths.filter(k=>{const i=k.indexOf(' ');return overlaps(method,e.url,{method:k.slice(0,i),path:k.slice(i+1)});});
    const sites=mounted.runtimeSites?.filter(s=>s.transport===e.transport);
    return matches.length===1&&matches[0]===e.transport&&sites?.length===1&&sites[0].at===e.registration&&sites[0].stack?.length&&rows.some(r=>r.live&&r.at===e.registration&&r.key===e.transport);
  });
  return confirmed?evidence:['unresolved-event',{reason:'native attachment not uniquely confirmed by normal mount',partial:proof.effects,via:proof.via}];
}

// Source evidence about an explicit event handler, not proof that a DOM click has no
// default action, or that an endpoint is reachable/authorized for this actor.
export function createUiEventAnalyzer({source,routes}) {
  const checkers = new Map(), files = new Map();
  function checker(sf) {
    if (!checkers.has(sf)) {
      if(checkers.size>=16)checkers.delete(checkers.keys().next().value);
      const opts={noResolve:true,noLib:true,types:[],allowJs:true,jsx:ts.JsxEmit.Preserve};
      const host={getCurrentDirectory:()=>'',getCanonicalFileName:s=>s,useCaseSensitiveFileNames:()=>true,getDefaultLibFileName:()=>'',getNewLine:()=>'\n',fileExists:f=>f===sf.fileName,readFile:f=>f===sf.fileName?sf.text:undefined,writeFile:()=>{},directoryExists:()=>false,getDirectories:()=>[],getSourceFile:f=>f===sf.fileName?sf:undefined};
      checkers.set(sf,ts.createProgram([sf.fileName],opts,host).getTypeChecker());
    }
    return checkers.get(sf);
  }
  function decl(n) {
    const ds=checker(n.getSourceFile()).getSymbolAtLocation(n)?.declarations;
    return ds?.length===1 ? ds[0] : undefined;
  }
  const identifiers=new WeakMap(),stable=new WeakMap(),objects=new WeakMap();
  function uses(d){const sf=d.getSourceFile();if(!identifiers.has(sf)){const table=new Map();function walk(n){if(ts.isIdentifier(n)){let a=table.get(n.text);if(!a)table.set(n.text,a=[]);a.push(n);}ts.forEachChild(n,walk);}walk(sf);identifiers.set(sf,table);}return (identifiers.get(sf).get(d.name.text)??[]).filter(n=>n!==d.name&&decl(n)===d);}
  const written=n=>{const p=n.parent;return ts.isBinaryExpression(p)&&p.left===n&&p.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&p.operatorToken.kind<=ts.SyntaxKind.LastAssignment||ts.isPrefixUnaryExpression(p)||ts.isPostfixUnaryExpression(p)||ts.isDeleteExpression(p)||ts.isForOfStatement(p)||ts.isForInStatement(p);};
  function stableFunction(d){if(!stable.has(d))stable.set(d,!!d.name&&!uses(d).some(n=>written(n)||ts.isArrayLiteralExpression(n.parent)||ts.isShorthandPropertyAssignment(n.parent)));return stable.get(d);}
  function confinedObject(d){if(objects.has(d))return objects.get(d);objects.set(d,false);const ok=uses(d).every(n=>{const p=n.parent;return ts.isPropertyAccessExpression(p)&&p.expression===n&&!written(p)||ts.isVariableDeclaration(p)&&constant(p)&&p.initializer===n&&ts.isIdentifier(p.name)&&confinedObject(p);});objects.set(d,ok);return ok;}
  function load(base) {
    if (!files.has(base)) {
      let hits=[];
      for(const suffix of ['.ts','.tsx','.js','.jsx','/index.ts','/index.tsx']) {
        try {const sf=source(base+suffix);if(sf) hits.push(sf);} catch(e) {if(e.code!=='ENOENT') throw e;}
      }
      files.set(base,hits.length===1?hits[0]:null);
    }
    return files.get(base);
  }
  function imported(d) {
    if (!d || !ts.isImportSpecifier(d) || d.isTypeOnly || d.parent.parent.isTypeOnly) return null;
    const spec=d.parent.parent.parent.moduleSpecifier.text, name=(d.propertyName??d.name).text;
    const base=spec.startsWith('@/')?'client/src/'+spec.slice(2):spec.startsWith('.')?path.posix.join(path.posix.dirname(d.getSourceFile().fileName),spec):null;
    return {spec,name,sf:base?.startsWith('client/src/')?load(base):null};
  }
  let wrapperOK;
  function wrapper(sf) {
    if(sf?.fileName!==auditedClient) return false;
    // apiRequest forwards (method,url,data,init); init can override method. A
    // changed wrapper must be re-reviewed, not accepted by its imported name.
    if(wrapperOK===undefined){const pinned=(f,hash)=>{if(!f)return false;const bytes=Buffer.from(f.text.replace(/\r\n/g,'\n'));return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')===hash;};
      wrapperOK=pinned(sf,'cf282fc047a5264203751e9690231fa4bca3125e')&&pinned(load('client/src/lib/apiConfig'),'af34c0cd1dcc9057d67e8b3d6ec2c6e5ccc67f0d')&&pinned(load('client/src/lib/apiRouting'),'dc3ae7d8ac776da6fd8ccbfedd4fe85efd9fb0c6');}
    return wrapperOK;
  }
  function endpoint(method,url) {
    if(!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)||!/^\/api\/[\w/-]+(?:\?[^#]*)?$/.test(url)||url.includes('//'))return null;
    const candidates=routes.filter(r=>overlaps(method,url,r));
    const exact=candidates.filter(r=>/^\/(?:[\w/-]|:\w+)+$/.test(r.path)),r=exact[0];if(exact.length!==1||!r.handlerEvidence?.at)return null;
    return {route:r,overlaps:candidates.filter(x=>x!==r).map(x=>x.at)};
  }
  return attr=>{
    const traces=[],effects=[],sf=attr.getSourceFile(); let budget=180;
    const fail=(n,reason)=>{throw {unresolved:true,reason,site:at(n??attr)};};
    const step=n=>{if(--budget<=0)fail(n,'trace bound');if(!n)fail(attr,'missing expression');};
    function value(p) {
      const {node:n,env}=p;step(n);
      if(!ts.isIdentifier(n))return p;
      const d=decl(n); if(!d)return p;
      if(env.has(d))return value(env.get(d));
      if(constant(d)&&d.initializer){traces.push(at(d));return value(pointer(d.initializer,env));}
      const imp=imported(d);
      if(imp?.sf?.parseDiagnostics.length)fail(n,'import parse diagnostics');
      if(imp?.sf&&imp.sf.fileName!==auditedClient) {
        const ds=imp.sf.statements.filter(s=>s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)&&!s.modifiers.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword)).flatMap(s=>ts.isVariableStatement(s)?[...s.declarationList.declarations]:[s]).filter(s=>s.name?.text===imp.name);
        if(ds.length===1){const def=ds[0];if(constant(def)&&def.initializer)return value(pointer(def.initializer,new Map()));if(ts.isFunctionDeclaration(def)&&stableFunction(def))return pointer(def,new Map());}
      }
      if(ts.isFunctionDeclaration(d)&&stableFunction(d))return pointer(d,env);
      return p;
    }
    function string(p) {
      const {node:n,env}=value(p);
      if(ts.isStringLiteralLike(n)||ts.isNumericLiteral(n))return n.text;
      if(ts.isTemplateExpression(n))return n.templateSpans.reduce((s,v)=>s+string(pointer(v.expression,env))+v.literal.text,n.head.text);
      fail(n,'non-literal destination or selector');
    }
    function bind(fn,args,env) {
      if(!fn.body||fn.asteriskToken||fn.parameters.some(p=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken))fail(fn,'unbounded parameters');
      const next=new Map(env);fn.parameters.forEach((p,i)=>{if(args[i])next.set(p,args[i]);});traces.push(at(fn));return next;
    }
    function plugin(n) {return ts.isIdentifier(n)?imported(decl(n)):null;}
    // A setter alone proves nothing: re-render can run effects, mount a child
    // or start a query. Certify only a closed component rendering inert DOM.
    function displayState(d,args){
      if(!d||!ts.isBindingElement(d)||!ts.isArrayBindingPattern(d.parent)||d!==d.parent.elements[1]||args.length!==1||!literal(value(args[0]).node))return false;
      const vd=d.parent.parent, init=vd.initializer, statement=vd.parent.parent, block=statement.parent;
      if(!constant(vd)||!init||!ts.isCallExpression(init)||plugin(init.expression)?.spec!=='react'||plugin(init.expression)?.name!=='useState'||init.arguments.length!==1||!literal(init.arguments[0]))return false;
      if(!ts.isBlock(block)||!callable(block.parent)||block.parent.parameters.some(p=>p.initializer||!ts.isIdentifier(p.name))||block.statements.length!==2||block.statements[0]!==statement||statement.declarationList.declarations.length!==1)return false;
      const ret=block.statements[1], state=d.parent.elements[0];if(!ts.isReturnStatement(ret)||!ret.expression||!ts.isBindingElement(state))return false;
      function inert(n){
        n=unwrap(n);if(ts.isJsxText(n)||literal(n))return true;
        if(ts.isJsxExpression(n))return !n.expression||inert(n.expression);
        if(ts.isIdentifier(n))return decl(n)===state;
        if(!ts.isJsxElement(n)&&!ts.isJsxSelfClosingElement(n))return false;
        const open=n.openingElement??n;if(!['div','span','button','p','label','strong'].includes(open.tagName.getText()))return false;
        return open.attributes.properties.every(a=>a===attr||ts.isJsxAttribute(a)&&['className','title','aria-expanded','aria-label','type'].includes(a.name.text)&&a.initializer&&inert(a.initializer))&&(!n.children||n.children.every(inert));
      }
      return inert(ret.expression);
    }
    function hook(p,expected) {
      if(ts.isIdentifier(p.node)){const d=decl(p.node);if(d&&constant(d)&&!confinedObject(d))fail(p.node,'hook object escapes or is modified');}
      const {node:n,env}=value(p);step(n);if(!ts.isCallExpression(n))fail(n,'unknown hook result');
      const f=value(pointer(n.expression,env)), imp=plugin(f.node);
      if(imp?.spec==='@tanstack/react-query'&&imp.name===expected&&n.arguments.length===1)return pointer(n.arguments[0],env);
      if(callable(f.node)){
        const body=f.node.body, ret=body&&ts.isBlock(body)?body.statements.length===1&&ts.isReturnStatement(body.statements[0])&&body.statements[0].expression:body;
        if(ret)return hook(pointer(ret,bind(f.node,n.arguments.map(a=>pointer(a,env)),f.env)),expected);
      }
      fail(n,'unbounded hook');
    }
    function invoke(p,args) {
      const {node:n,env}=value(p);step(n);
      if(ts.isCallExpression(n)){
        const imp=plugin(n.expression);if(imp?.spec==='react'&&imp.name==='useCallback'&&n.arguments.length===2)return invoke(pointer(n.arguments[0],env),args);
      }
      if(!callable(n))fail(n,'unbound callback');
      const ctx=bind(n,args,env);
      run(n.body,ctx);
    }
    function queryAction(receiver,method,args,site){
      const query=method==='refetch', opts=hook(receiver,query?'useQuery':'useMutation'),o=opts.node;
      if(!o||!ts.isObjectLiteralExpression(o)||o.properties.some(p=>!ts.isPropertyAssignment(p)||ts.isComputedPropertyName(p.name)))fail(site,'opaque hook options');
      const field=query?'queryFn':'mutationFn', fns=o.properties.filter(p=>p.name.text===field);if(fns.length!==1)fail(site,'no unique explicit '+field);
      const start=effects.length;traces.push(at(o));invoke(pointer(fns[0].initializer,opts.env),query?[]:args.slice(0,1));
      if(!effects.slice(start).some(e=>e.kind==='request'))fail(site,'hook triggered with no proven native request');
      if(args.length>(query?0:1))fail(site,'additional call options');
      for(const prop of o.properties){if(prop===fns[0])continue;
        if(query&&prop.name.text==='queryKey')continue; // never use a cache key as the request
        if(!query&&['onMutate','onSuccess','onError','onSettled'].includes(prop.name.text)){invoke(pointer(prop.initializer,opts.env),[]);continue;}
        fail(prop,'additional hook options');
      }
    }
    function run(n,env) {
      n=unwrap(n);step(n);
      if(ts.isBlock(n)){for(const s of n.statements){run(s,env);if(ts.isReturnStatement(s))break;}return;}
      if(ts.isReturnStatement(n)||ts.isExpressionStatement(n)||ts.isAwaitExpression(n)||ts.isVoidExpression(n)){if(n.expression)run(n.expression,env);return;}
      if(ts.isVariableStatement(n)){for(const d of n.declarationList.declarations){if(!constant(d)||!ts.isIdentifier(d.name)||!d.initializer)fail(d,'mutable or destructured local');run(d.initializer,env);}return;}
      if(literal(n)||ts.isIdentifier(n)||callable(n))return;
      if(ts.isTemplateExpression(n)){string(pointer(n,env));return;}
      if(ts.isObjectLiteralExpression(n)){for(const p of n.properties){if(ts.isShorthandPropertyAssignment(p))continue;if(!ts.isPropertyAssignment(p)||ts.isComputedPropertyName(p.name))fail(p,'opaque request options');run(p.initializer,env);}return;}
      if(!ts.isCallExpression(n)||n.questionDotToken)fail(n,'unbounded handler expression');
      const fn=n.expression,args=n.arguments.map(a=>pointer(a,env));
      for(const a of n.arguments)run(a,env);
      if(ts.isPropertyAccessExpression(fn)){
        const name=fn.name.text;
        if(['mutate','mutateAsync','refetch'].includes(name))return queryAction(pointer(fn.expression,env),name,args,n);
        const d=ts.isIdentifier(fn.expression)&&decl(fn.expression);
        if(d&&ts.isParameter(d)&&!env.has(d)&&d.parent===unwrap(attr.initializer?.expression)&&/^[a-z]+$/.test(attr.parent.parent.tagName.getText())&&['stopPropagation','preventDefault'].includes(name)&&!args.length){effects.push({kind:'event-control',at:at(n),method:name});return;}
      }
      const target=value(pointer(fn,env)), imp=plugin(target.node);
      if(ts.isCallExpression(target.node)&&!target.node.arguments.length&&args.length===1){const nav=plugin(target.node.expression);if(nav?.spec==='react-router-dom'&&nav.name==='useNavigate'){const url=string(args[0]);if(!/^\/(?!\/|api(?:\/|$))[\w/-]*$/.test(url))fail(n,'unknown navigation target');effects.push({kind:'navigation',url,at:at(target.node)});return;}}
      const nativeFetch=ts.isIdentifier(target.node)&&target.node.text==='fetch'&&!decl(target.node)&&ts.isExternalModule(target.node.getSourceFile());
      if(nativeFetch||wrapper(imp?.sf)&&['apiRequest','apiFetch','apiFetchBlob'].includes(imp.name)){
        let method='GET', url;
        if(imp?.name==='apiRequest'){if(args.length<2||args.length>3)fail(n,'unknown request overrides');method=string(args[0]);url=string(args[1]);}
        else {if(!args.length||args.length>2)fail(n,'unknown fetch arguments');url=string(args[0]);if(args[1]){const o=args[1];if(!ts.isObjectLiteralExpression(o.node)||o.node.properties.some(p=>!ts.isPropertyAssignment(p)||ts.isComputedPropertyName(p.name)||p.name.text==='__proto__'))fail(n,'unknown fetch options');const m=o.node.properties.filter(p=>p.name.text==='method');if(m.length>1)fail(n,'ambiguous method');if(m.length)method=string(pointer(m[0].initializer,o.env));}}
        const match=endpoint(method,url);if(!match)fail(n,'missing or ambiguous server attachment');
        const {route:r,overlaps}=match,record={kind:'request',site:at(n),url,transport:`${method} ${r.path}`,registration:r.at,handler:r.handlerEvidence.at};effects.push(record);
        if(overlaps.length){record.possibleOverlaps=overlaps;fail(n,'opaque route overlaps source attachment');}
        if(!r.inlineEventTarget||r.method!==method)fail(n,'handler implementation or method not bound at registration');
        for(const selector of r.handlerEvidence.discriminators??[]){
          const data=imp?.name==='apiRequest'&&args[2];const obj=data?.node,field=selector.field;
          if(!obj||!ts.isObjectLiteralExpression(obj)||obj.properties.some(p=>!ts.isPropertyAssignment(p)||ts.isComputedPropertyName(p.name)))fail(n,'server branch requires explicit body selector');
          const fields=obj.properties.filter(p=>p.name.text===field);if(fields.length!==1)fail(n,'ambiguous server selector');const selected=string(pointer(fields[0].initializer,data.env));
          if(!selector.values?.includes(selected))fail(n,'selector not accepted by native handler');(record.selectors??=[]).push({field,value:selected,at:selector.at});
        }
        return;
      }
      if(ts.isIdentifier(target.node)){
        const d=decl(target.node),init=d&&ts.isBindingElement(d)&&d.parent.parent.initializer;
        if(init&&constant(d.parent.parent)&&ts.isObjectBindingPattern(d.parent)&&!d.initializer&&!d.dotDotDotToken){const method=(d.propertyName??d.name).text;if(['mutate','mutateAsync','refetch'].includes(method))return queryAction(pointer(init,env),method,args,n);}
        if(displayState(d,args)){effects.push({kind:'display-state',at:at(d)});return;}
        if(init&&constant(d.parent.parent)&&ts.isArrayBindingPattern(d.parent)&&d.parent.elements[1]===d&&ts.isCallExpression(init)&&plugin(init.expression)?.spec==='wouter'&&plugin(init.expression)?.name==='useLocation'&&args.length===1){const url=string(args[0]);if(!/^\/(?!\/|api(?:\/|$))[\w/-]*$/.test(url))fail(n,'unknown navigation target');effects.push({kind:'navigation',url,at:at(init)});return;}
      }
      invoke(target,args);
    }
    try {
      if(sf.parseDiagnostics.length)fail(attr,'client parse diagnostics');
      invoke(pointer(attr.initializer?.expression,new Map()),[]);
      return [effects.some(e=>e.kind==='request')?'ui-native-request':effects.some(e=>e.kind==='navigation')?'ui-navigation':effects.some(e=>e.kind==='display-state')?'ui-display-state':effects.length?'ui-event-control':'ui-callback-no-effect',{effects,via:[...new Set(traces)]}];
    }catch(e){if(!e.unresolved)throw e;return ['unresolved-event',{reason:e.reason,at:e.site,partial:effects,via:[...new Set(traces)]}];}
  };
}
