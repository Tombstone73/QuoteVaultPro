import path from 'node:path';
import {fileURLToPath} from 'node:url';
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
  function attachment(e){if(!mounted||mounted.unresolved?.length)return null;
    const method=e.transport.split(' ')[0],matches=mounted.paths.filter(k=>{const i=k.indexOf(' ');return overlaps(method,e.url,{method:k.slice(0,i),path:k.slice(i+1)});});
    const sites=mounted.runtimeSites?.filter(s=>s.transport===e.transport);
    return matches.length===1&&matches[0]===e.transport&&sites?.length===1&&sites[0].at===e.registration&&sites[0].stack?.length&&rows.find(r=>r.live&&r.at===e.registration&&r.key===e.transport);
  }
  if(evidence?.[0]==='unresolved-event'&&evidence[1]?.ownership?.length){const proof=evidence[1];return [evidence[0],{...proof,ownership:proof.ownership.map(edge=>{
    if(edge.kind!=='possible-request'||!edge.exactSourceAttachment)return edge;
    const r=attachment({...edge.candidates[0],url:edge.urlPattern});if(!r)return edge;
    return {...edge,confirmedAttachment:r.at,verifiedHandlerDispatch:r.ids?.length===1&&r.declared?.length===1&&r.ids[0]===r.declared[0]?r.ids[0]:null};
  })}];}
  if(evidence?.[0]!=='ui-native-request')return evidence??['unresolved-event'];
  const proof=evidence[1],requests=proof.effects.filter(e=>e.kind==='request');
  const confirmed=requests.length&&requests.every(attachment);
  return confirmed?evidence:['unresolved-event',{reason:'native attachment not uniquely confirmed by normal mount',partial:proof.effects,via:proof.via}];
}

// Source evidence about an explicit event handler, not proof that a DOM click has no
// default action, or that an endpoint is reachable/authorized for this actor.
export function createUiEventAnalyzer({source,routes,clientFiles}) {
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
    const c=checker(n.getSourceFile()),ds=(ts.isShorthandPropertyAssignment(n.parent)&&n.parent.name===n?c.getShorthandAssignmentValueSymbol(n.parent):c.getSymbolAtLocation(n))?.declarations;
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
  function library(n){if(ts.isIdentifier(n))return imported(decl(n));if(ts.isPropertyAccessExpression(n)&&ts.isIdentifier(n.expression)){const d=decl(n.expression);if(d&&ts.isNamespaceImport(d)&&!d.parent.isTypeOnly)return {spec:d.parent.parent.moduleSpecifier.text,name:n.name.text};}return null;}
  function isHook(n,spec,name){if(!n||!ts.isCallExpression(n))return false;const imp=library(n.expression);return imp?.spec===spec&&imp.name===name;}
  function statePair(d){if(!d||!ts.isBindingElement(d)||!ts.isArrayBindingPattern(d.parent)||d.parent.elements[1]!==d||d.initializer||!ts.isVariableDeclaration(d.parent.parent)||!constant(d.parent.parent)||!isHook(d.parent.parent.initializer,'react','useState'))return null;const first=d.parent.elements[0];return ts.isBindingElement(first)&&ts.isIdentifier(first.name)?first:null;}
  function ancestor(n,pred){for(let p=n.parent;p;p=p.parent)if(pred(p))return p;return null;}
  const readCache=new WeakMap();
  function stateReads(state){if(readCache.has(state))return readCache.get(state);const seen=new Set(),edges=[];
    function scan(d,depth){if(seen.has(d)||depth>5)return;seen.add(d);for(const use of uses(d)){
      let site=use,kind='other consumer',detail='';for(let p=use.parent;p&&!ts.isFunctionLike(p);p=p.parent){
        if(ts.isJsxAttribute(p)){site=p;kind='rendered prop';detail=`${p.parent.parent.tagName.getText()}.${p.name.getText()}`;break;}
        if(ts.isCallExpression(p)){site=p;kind='call argument or receiver';detail=p.expression.getText().slice(0,90);break;}
        if(ts.isVariableDeclaration(p)&&constant(p)&&ts.isIdentifier(p.name)&&p.initializer===use){scan(p,depth+1);kind='alias';site=p;detail=p.name.text;break;}
        if(ts.isJsxExpression(p)&&!ts.isJsxAttribute(p.parent)){site=p;kind='rendered expression';break;}
      }
      edges.push({kind,detail,at:at(site)});
    }}scan(state,0);readCache.set(state,edges);return edges;
  }
  function component(tag){if(!ts.isIdentifier(tag))return null;let d=decl(tag);const imp=imported(d);if(imp?.sf){const decls=imp.sf.statements.flatMap(s=>ts.isVariableStatement(s)?[...s.declarationList.declarations]:[s]).filter(v=>v.name?.text===imp.name);if(decls.length!==1)return null;d=decls[0];const exported=(ts.isVariableDeclaration(d)?d.parent.parent:d).modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)||imp.sf.statements.some(s=>ts.isExportDeclaration(s)&&!s.moduleSpecifier&&s.exportClause?.elements?.some(e=>!e.propertyName&&e.name.text===imp.name));if(!exported)return null;}
    if(!d)return null;if(ts.isFunctionDeclaration(d))return d;if(!constant(d))return null;const v=unwrap(d.initializer);return callable(v)?v:isHook(v,'react','forwardRef')&&callable(v.arguments[0])?v.arguments[0]:null;
  }
  // Open-world index for review only. JSX use is resolved against the actual
  // imported binding. Dynamic/re-exported consumers are not assumed absent.
  let importers;const instances=new WeakMap();
  function renderedAt(fn){if(instances.has(fn))return instances.get(fn);const result=[];instances.set(fn,result);
    const vd=ts.isFunctionDeclaration(fn)?fn:ts.isVariableDeclaration(fn.parent)?fn.parent:null;if(!vd?.name||!ts.isIdentifier(vd.name))return result;
    const sf=vd.getSourceFile(),s=ts.isVariableDeclaration(vd)?vd.parent.parent:vd;
    const names=new Set();if(s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))names.add(s.modifiers.some(m=>m.kind===ts.SyntaxKind.DefaultKeyword)?'default':vd.name.text);
    for(const a of sf.statements){if(ts.isExportDeclaration(a)&&!a.moduleSpecifier)for(const e of a.exportClause?.elements??[])if((e.propertyName??e.name).text===vd.name.text)names.add(e.name.text);if(ts.isExportAssignment(a)&&ts.isIdentifier(a.expression)&&decl(a.expression)===vd)names.add('default');}
    const collect=d=>{for(const n of uses(d))if((ts.isJsxOpeningElement(n.parent)||ts.isJsxSelfClosingElement(n.parent))&&n.parent.tagName===n)result.push(n.parent);};collect(vd);if(!names.size)return result;
    if(!importers){importers=new Map();const root=fileURLToPath(new URL('../../',import.meta.url));const files=clientFiles??ts.sys.readDirectory(path.join(root,'client/src'),['.tsx','.jsx'],['**/tests/**','**/__tests__/**','**/__mocks__/**'],['**/*']).map(f=>path.relative(root,f).replaceAll('\\','/'));
      for(const file of files){if(/\.(test|spec|d)\.[jt]sx?$/.test(file))continue;let mod;try{mod=source(file);}catch(e){if(e.code!=='ENOENT')throw e;}if(!mod||mod.parseDiagnostics.length)continue;
        for(const i of mod.statements){if(!ts.isImportDeclaration(i)||!i.importClause||i.importClause.isTypeOnly)continue;const spec=i.moduleSpecifier.text,base=spec.startsWith('@/')?'client/src/'+spec.slice(2):spec.startsWith('.')?path.posix.join(path.posix.dirname(file),spec):null;if(!base)continue;
          let set=importers.get(base);if(!set)importers.set(base,set=[]);if(i.importClause.name)set.push({name:'default',binding:i.importClause});for(const e of i.importClause.namedBindings?.elements??[])if(!e.isTypeOnly)set.push({name:(e.propertyName??e.name).text,binding:e});
        }
      }
    }
    const base=sf.fileName.replace(/\.[jt]sx?$/,'');for(const key of new Set([base,base.replace(/\/index$/,'')]))if(load(key)===sf)for(const i of importers.get(key)??[])if(names.has(i.name))collect(i.binding);return result;
  }
  // Prove forwarding for a concrete instance. Rest-spreads are safe only when
  // owned by this parameter, unmodified, and not overridden on the element.
  function forwarded(open,key,depth=0){if(depth>4||!depth&&open.attributes.properties.some(ts.isJsxSpreadAttribute))return null;
    if(/^[a-z]+$/.test(open.tagName.getText()))return {tag:open.tagName.getText(),via:[]};
    const fn=component(open.tagName),param=fn?.parameters[0];if(!param||param.initializer||!ts.isObjectBindingPattern(param.name))return null;
    const named=param.name.elements.find(d=>(d.propertyName??d.name).text===key),rest=param.name.elements.find(d=>d.dotDotDotToken);
    const body=fn.body,ret=body&&ts.isBlock(body)?body.statements.at(-1):body,expr=unwrap(ret&&ts.isReturnStatement(ret)?ret.expression:ret);
    if(!expr||(!ts.isJsxSelfClosingElement(expr)&&!ts.isJsxElement(expr)))return null;
    const target=expr.openingElement??expr,properties=target.attributes.properties;
    if(rest&&uses(rest).some(n=>!ts.isJsxSpreadAttribute(n.parent)))return null;
    const relevant=properties.filter(a=>ts.isJsxSpreadAttribute(a)||a.name.text===key);
    if(relevant.some(a=>ts.isJsxSpreadAttribute(a)&&(!rest||!ts.isIdentifier(a.expression)||decl(a.expression)!==rest)))return null;
    if(named){if(named.initializer||relevant.filter(a=>ts.isJsxAttribute(a)).length!==1)return null;const e=relevant.find(a=>ts.isJsxAttribute(a)).initializer?.expression;if(!e||!ts.isIdentifier(e)||decl(e)!==named||uses(named).some(n=>n!==e))return null;}
    else if(!rest||relevant.length!==1||!ts.isJsxSpreadAttribute(relevant[0]))return null;
    let tag=target.tagName.getText();if(!/^[a-z]+$/.test(tag)){
      const def=ts.isIdentifier(target.tagName)&&decl(target.tagName),init=def&&constant(def)&&def.initializer;
      if(init&&ts.isConditionalExpression(init)&&ts.isIdentifier(init.condition)){const flag=decl(init.condition),name=flag&&(flag.propertyName??flag.name)?.text;if(flag?.parent!==param.name||!name||open.attributes.properties.some(a=>ts.isJsxSpreadAttribute(a)||a.name?.text===name)||flag.initializer?.kind!==ts.SyntaxKind.FalseKeyword||!ts.isStringLiteral(init.whenFalse))return null;tag=init.whenFalse.text;}
      else {const next=forwarded(target,key,depth+1);return next&&{tag:next.tag,via:[at(fn),...next.via]};}
    }return /^[a-z]+$/.test(tag)?{tag,via:[at(fn),at(target)]}:null;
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
    const traces=[],effects=[],ownership=[],sf=attr.getSourceFile(); let budget=220;
    const ownerKeys=new Set();const owner=(kind,n,data={})=>{const key=[kind,n.getSourceFile().fileName,n.pos,data.method,data.urlPattern].join('#');if(!ownerKeys.has(key)){ownerKeys.add(key);ownership.push({kind,at:at(n),column:n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).character+1,...data});}};
    const receiver=forwarded(attr.parent.parent,attr.name.getText());if(receiver?.via.length)owner('forwarded-control',attr,receiver);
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
      if(ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.PlusToken&&ts.isStringLiteralLike(n.left))return n.left.text+string(pointer(n.right,env));
      fail(n,'non-literal destination or selector');
    }
    function bind(fn,args,env) {
      if(!fn.body||fn.asteriskToken||fn.parameters.some(p=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken))fail(fn,'unbounded parameters');
      const next=new Map(env);fn.parameters.forEach((p,i)=>{if(args[i])next.set(p,args[i]);});traces.push(at(fn));return next;
    }
    function plugin(n) {return library(n);}
    function stateTarget(p){if(!p?.node||!ts.isIdentifier(p.node))return;const v=value(p),d=ts.isIdentifier(v.node)&&decl(v.node),s=statePair(d);if(s){owner('react-state-target',d,{value:s.name.text,consumers:stateReads(s)});return d;}}
    function propOwners(n,env,args){
      const root=ts.isPropertyAccessExpression(n)?n.expression:n,d=ts.isIdentifier(root)&&decl(root);
      const p=d&&ts.isBindingElement(d)&&ts.isParameter(d.parent.parent)?d.parent.parent:d&&ts.isParameter(d)?d:null;
      if(!p||p.initializer||!callable(p.parent)||p!==p.parent.parameters[0])return false;
      const key=d===p?(ts.isPropertyAccessExpression(n)?n.name.text:null):(d.propertyName??d.name).text;if(!key)return false;
      owner('component-callback-prop',d,{prop:key,component:at(p.parent)});
      const f=p.parent,vd=ts.isFunctionDeclaration(f)?f:ts.isVariableDeclaration(f.parent)&&constant(f.parent)?f.parent:null;
      if(!vd?.name||!ts.isIdentifier(vd.name)||!ts.isExternalModule(vd.getSourceFile())||vd.getSourceFile().statements.some(s=>ts.isExportDeclaration(s)&&s.exportClause?.elements?.some(e=>(e.propertyName??e.name).text===vd.name.text)||ts.isExportAssignment(s))||vd.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)||vd.parent?.parent?.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)||d.initializer)return false;
      const sites=uses(vd);if(!sites.length||sites.length>30||sites.some(v=>!(ts.isJsxOpeningElement(v.parent)||ts.isJsxSelfClosingElement(v.parent)||ts.isJsxClosingElement(v.parent))||v.parent.tagName!==v))return false;
      const instances=sites.filter(v=>!ts.isJsxClosingElement(v.parent));if(!instances.length)return false;
      for(const site of instances){const attrs=site.parent.attributes.properties;if(attrs.some(ts.isJsxSpreadAttribute))return false;const matches=attrs.filter(a=>a.name.text===key);if(matches.length!==1||!matches[0].initializer?.expression)return false;traces.push(at(matches[0]));invoke(pointer(matches[0].initializer.expression,env),args);}return true;
    }
    // A setter alone proves nothing: re-render can run effects, mount a child
    // or start a query. Certify only a closed component rendering inert DOM.
    function displayState(d,args){
      if(!statePair(d)||args.length!==1)return false;
      const incoming=args[0].node,field=receiver&&ts.isPropertyAccessExpression(incoming)&&['checked','value'].includes(incoming.name.text)&&ts.isPropertyAccessExpression(incoming.expression)&&['target','currentTarget'].includes(incoming.expression.name.text)&&ts.isIdentifier(incoming.expression.expression)&&decl(incoming.expression.expression)?.parent===unwrap(attr.initializer?.expression);
      if(!field&&!literal(value(args[0]).node))return false;
      const vd=d.parent.parent, init=vd.initializer, statement=vd.parent.parent, block=statement.parent;
      if(!constant(vd)||!init||!ts.isCallExpression(init)||plugin(init.expression)?.spec!=='react'||plugin(init.expression)?.name!=='useState'||init.arguments.length!==1||!literal(init.arguments[0]))return false;
      if(!ts.isBlock(block)||!callable(block.parent)||block.parent.parameters.some(p=>p.initializer||!ts.isIdentifier(p.name)))return false;
      const ret=block.statements.at(-1), state=d.parent.elements[0],states=new Set();if(!ret||!ts.isReturnStatement(ret)||!ret.expression||!ts.isBindingElement(state))return false;
      for(const s of block.statements.slice(0,-1)){if(!ts.isVariableStatement(s))return false;for(const v of s.declarationList.declarations){if(!constant(v))return false;if(ts.isIdentifier(v.name)&&callable(v.initializer))continue;if(!ts.isArrayBindingPattern(v.name)||v.name.elements.length!==2||!statePair(v.name.elements[1])||v.name.elements.some(b=>b.initializer||b.dotDotDotToken)||v.initializer.arguments.length!==1||!literal(v.initializer.arguments[0]))return false;states.add(v.name.elements[0]);}}
      function inert(n){
        n=unwrap(n);if(ts.isJsxText(n)||literal(n))return true;
        if(ts.isJsxExpression(n))return !n.expression||inert(n.expression);
        if(ts.isIdentifier(n))return states.has(decl(n));
        if(ts.isJsxFragment(n))return n.children.every(inert);
        if(ts.isConditionalExpression(n))return inert(n.condition)&&inert(n.whenTrue)&&inert(n.whenFalse);
        if(ts.isBinaryExpression(n)&&[ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.EqualsEqualsEqualsToken,ts.SyntaxKind.BarBarToken].includes(n.operatorToken.kind))return inert(n.left)&&inert(n.right);
        if(ts.isPrefixUnaryExpression(n)&&n.operator===ts.SyntaxKind.ExclamationToken)return inert(n.operand);
        if(!ts.isJsxElement(n)&&!ts.isJsxSelfClosingElement(n))return false;
        const open=n.openingElement??n;if(!['div','span','button','p','label','strong','dialog','input','select','textarea','option','section','fieldset'].includes(open.tagName.getText()))return false;
        return open.attributes.properties.every(a=>a===attr||ts.isJsxAttribute(a)&&(['className','title','aria-expanded','aria-label','type','open','hidden','value','checked','disabled'].includes(a.name.text)&&a.initializer&&inert(a.initializer)||['onClick','onChange','onInput','onKeyDown'].includes(a.name.text)&&callable(a.initializer?.expression)))&&(!n.children||n.children.every(inert));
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
        if(ts.isPropertyAccessExpression(n.expression)&&n.expression.name.text==='handleSubmit'&&ts.isIdentifier(n.expression.expression)){
          const f=decl(n.expression.expression);if(f&&constant(f)&&isHook(f.initializer,'react-hook-form','useForm')){
             // The invalid callback is an alternative, not a second effect of
             // a successful submission. Only the MAY traversal follows both.
             owner('form-submit',n,{form:at(f)});if(n.arguments.length===1){invoke(pointer(n.arguments[0],env),[]);
              if(!f.initializer.arguments.length&&uses(f).every(v=>{const access=v.parent,call=access.parent;if(!ts.isPropertyAccessExpression(access)||access.expression!==v||!ts.isCallExpression(call)||call.expression!==access)return false;return call===n||access.name.text==='register'&&call.arguments.length===1&&ts.isStringLiteralLike(call.arguments[0]);})){effects.push({kind:'event-control',at:at(n),method:'bounded form validation and submit'});return;}
            }fail(n,'form validation, subscriptions or submit result not closed');
          }
        }
      }
      if(!callable(n)){stateTarget(pointer(n,env));if(propOwners(n,env,args))return;}
      if(!callable(n))fail(n,'unbound callback');
      const ctx=bind(n,args,env);
      run(n.body,ctx);
    }
    function queryAction(receiver,method,args,site){
      const query=method==='refetch', opts=hook(receiver,query?'useQuery':'useMutation'),o=opts.node;
      if(!o||!ts.isObjectLiteralExpression(o)||o.properties.some(p=>!ts.isPropertyAssignment(p)||ts.isComputedPropertyName(p.name)))fail(site,'opaque hook options');
      const field=query?'queryFn':'mutationFn', fns=o.properties.filter(p=>p.name.text===field);if(fns.length!==1)fail(site,'no unique explicit '+field);
      owner(query?'query-callback':'mutation-callback',site,{callback:at(fns[0])});const start=effects.length;traces.push(at(o));invoke(pointer(fns[0].initializer,opts.env),query?[]:args.slice(0,1));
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
      if(ts.isBlock(n)){let conditionalExit=false;for(const s of n.statements){const count=effects.length,exit=run(s,env);if(conditionalExit)for(const effect of effects.slice(count))effect.conditional=true;if(exit==='stop')return 'stop';if(exit==='may-stop')conditionalExit=true;}return conditionalExit?'may-stop':undefined;}
      if(ts.isIfStatement(n)||ts.isConditionalExpression(n)){const condition=n.condition??n.expression;run(condition,env);const yes=n.thenStatement??n.whenTrue,no=n.elseStatement??n.whenFalse;
        if(condition.kind===ts.SyntaxKind.TrueKeyword)return run(yes,env);if(condition.kind===ts.SyntaxKind.FalseKeyword)return no?run(no,env):undefined;
        const start=effects.length,a=run(yes,env),b=no&&run(no,env);for(const effect of effects.slice(start))effect.conditional=true;return a==='stop'&&b==='stop'?'stop':a||b?'may-stop':undefined;}
      if(ts.isBinaryExpression(n)&&[ts.SyntaxKind.EqualsEqualsEqualsToken,ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(n.operatorToken.kind)){run(n.left,env);run(n.right,env);return;}
      if(ts.isPrefixUnaryExpression(n)&&n.operator===ts.SyntaxKind.ExclamationToken){run(n.operand,env);return;}
      if(ts.isReturnStatement(n)){if(n.expression)run(n.expression,env);return 'stop';}
      if(ts.isExpressionStatement(n)||ts.isAwaitExpression(n)||ts.isVoidExpression(n)){if(n.expression)run(n.expression,env);return;}
      if(ts.isVariableStatement(n)){for(const d of n.declarationList.declarations){if(!constant(d)||!ts.isIdentifier(d.name)||!d.initializer)fail(d,'mutable or destructured local');run(d.initializer,env);}return;}
      if(literal(n)||ts.isIdentifier(n)||callable(n))return;
      if(ts.isTemplateExpression(n)){string(pointer(n,env));return;}
      const browserLocation=x=>ts.isPropertyAccessExpression(x)&&x.name.text==='location'&&ts.isIdentifier(x.expression)&&x.expression.text==='window'&&!decl(x.expression)&&ts.isExternalModule(sf);
      const documentNavigation=(expr,site)=>{run(expr,env);const url=string(pointer(expr,env));if(!/^\/(?!\/|api(?:[/?#]|$))[\w/-]*(?:[?#][\w=&%.-]*)?$/.test(url))fail(site,'not a literal internal page navigation');effects.push({kind:'navigation',at:at(site),url});};
      if(ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.EqualsToken&&ts.isPropertyAccessExpression(n.left)&&n.left.name.text==='href'&&browserLocation(n.left.expression))return documentNavigation(n.right,n);
      if(ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)&&['assign','replace'].includes(n.expression.name.text)&&browserLocation(n.expression.expression)&&n.arguments.length===1)return documentNavigation(n.arguments[0],n);
      if(ts.isObjectLiteralExpression(n)){for(const p of n.properties){if(ts.isShorthandPropertyAssignment(p))continue;if(!ts.isPropertyAssignment(p)||ts.isComputedPropertyName(p.name))fail(p,'opaque request options');run(p.initializer,env);}return;}
      if(ts.isPropertyAccessExpression(n)&&['value','checked','key'].includes(n.name.text)&&receiver){const obj=n.expression,ev=n.name.text==='key'?obj:ts.isPropertyAccessExpression(obj)&&['target','currentTarget'].includes(obj.name.text)?obj.expression:null;
        if(ev&&ts.isIdentifier(ev)&&decl(ev)?.parent===unwrap(attr.initializer?.expression)&&!env.has(decl(ev)))return;}
      if(!ts.isCallExpression(n))fail(n,'unbounded handler expression');
      const fn=n.expression,args=n.arguments.map(a=>pointer(a,env));
      stateTarget(pointer(fn,env));
      fieldOwner(fn);
      if(n.questionDotToken){if(ts.isIdentifier(fn)||ts.isPropertyAccessExpression(fn)){const d=ts.isIdentifier(fn)?decl(fn):ts.isIdentifier(fn.expression)&&decl(fn.expression);if(d&&(ts.isBindingElement(d)||ts.isParameter(d)))owner('optional-callback',d,{callee:fn.getText()});}fail(n,'optional callback or receiver');}
      for(const a of n.arguments)run(a,env);
      if(ts.isPropertyAccessExpression(fn)){
        const name=fn.name.text;
        if(['mutate','mutateAsync','refetch'].includes(name))return queryAction(pointer(fn.expression,env),name,args,n);
        const d=ts.isIdentifier(fn.expression)&&decl(fn.expression);
        if(d&&ts.isParameter(d)&&!env.has(d)&&d.parent===unwrap(attr.initializer?.expression)&&receiver&&['stopPropagation','preventDefault'].includes(name)&&!args.length){effects.push({kind:'event-control',at:at(n),method:name});return;}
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
        const payload=imp?.name==='apiRequest'?args[2]?.node:args[1]?.node.properties?.find(p=>p.name?.text==='body')?.initializer;
        if(payload)record.payload={at:at(payload),shape:ts.isObjectLiteralExpression(payload)?'object':'expression',...(ts.isObjectLiteralExpression(payload)?{fields:payload.properties.map(p=>p.name?.text??'<spread>')}:{}),outcome:'not witnessed'};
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
    function fieldOwner(fn){if(!ts.isPropertyAccessExpression(fn)||!['onChange','onBlur'].includes(fn.name.text)||!ts.isIdentifier(fn.expression))return;
      const field=decl(fn.expression),param=field&&ts.isBindingElement(field)&&field.parent.parent;if(!param||!ts.isParameter(param)||(field.propertyName??field.name).text!=='field'||!callable(param.parent))return;
      const jsx=param.parent.parent,render=ts.isJsxExpression(jsx)&&jsx.parent;if(!render||!ts.isJsxAttribute(render)||render.name.text!=='render')return;
      const open=render.parent.parent;if(open.attributes.properties.some(ts.isJsxSpreadAttribute))return;const direct=library(open.tagName);let controller=direct?.spec==='react-hook-form'&&direct.name==='Controller'?open:null;
      if(!controller){const comp=component(open.tagName),p=comp?.parameters[0],rest=p&&ts.isObjectBindingPattern(p.name)&&p.name.elements.length===1&&p.name.elements[0];if(!rest?.dotDotDotToken||!comp.body)return;
        const children=[];function walk(n){if(ts.isJsxSelfClosingElement(n)){const imp=library(n.tagName);if(imp?.spec==='react-hook-form'&&imp.name==='Controller'&&n.attributes.properties.length===1){const spread=n.attributes.properties[0];if(ts.isJsxSpreadAttribute(spread)&&ts.isIdentifier(spread.expression)&&decl(spread.expression)===rest)children.push(n);}}ts.forEachChild(n,walk);}walk(comp.body);if(children.length!==1)return;controller=children[0];}
      const attrs=open.attributes.properties,control=attrs.find(a=>a.name.text==='control')?.initializer?.expression,fieldName=attrs.find(a=>a.name.text==='name')?.initializer,form=control&&ts.isPropertyAccessExpression(control)&&control.name.text==='control'&&ts.isIdentifier(control.expression)&&decl(control.expression);
      if(form&&constant(form)&&isHook(form.initializer,'react-hook-form','useForm'))owner('controlled-form-field',fn,{controller:at(controller),form:at(form),field:fieldName&&ts.isStringLiteralLike(fieldName)?fieldName.text:null,consumers:uses(form).filter(v=>ts.isPropertyAccessExpression(v.parent)&&['handleSubmit','watch','subscribe'].includes(v.parent.name.text)).map(v=>({kind:v.parent.name.text,at:at(v)}))});
    }
    // A second, bounded MAY traversal preserves source edges hidden behind an
    // unsupported guard/lifecycle callback. It cannot change the strict class.
    // In particular a dynamic URL is a pattern, not a native attachment.
    function review(){
      budget=900;let steps=450;const seen=new Set(),empty=new Map();
      function attempt(f){try{return f();}catch(e){if(!e.unresolved)throw e;}}
      function propertyValue(p){if(!p?.node||--steps<0)return;const v=attempt(()=>value(p));if(!v)return;
        if(!ts.isPropertyAccessExpression(v.node))return v;const obj=propertyValue(pointer(v.node.expression,v.env));if(!obj||!ts.isObjectLiteralExpression(obj.node)||obj.node.properties.some(s=>!ts.isPropertyAssignment(s)||ts.isComputedPropertyName(s.name)))return;
        const matches=obj.node.properties.filter(s=>s.name.text===v.node.name.text);return matches.length===1?pointer(matches[0].initializer,obj.env):null;}
      function pattern(p){if(!p?.node)return;const known=attempt(()=>string(p));if(known!==undefined)return known;
        const v=attempt(()=>value(p));if(!v)return;const n=v.node;if(ts.isTemplateExpression(n))return n.head.text+n.templateSpans.map(s=>(attempt(()=>string(pointer(s.expression,v.env)))??'{dynamic}')+s.literal.text).join('');
        if(ts.isCallExpression(n)){const i=plugin(n.expression);if(i?.sf?.fileName==='client/src/lib/apiConfig.ts'&&['apiUrl','resolveCanonicalApiRequestUrl'].includes(i.name)&&wrapper(load('client/src/lib/queryClient')))return pattern(pointer(n.arguments[0],v.env));}
      }
      function callback(p,args,trail){if(--steps<0||!p?.node)return;const v=attempt(()=>value(p));if(!v)return;const f=v.node;
        if(ts.isCallExpression(f)){if(isHook(f,'react','useCallback'))return callback(pointer(f.arguments[0],v.env),args,trail);
          if(ts.isPropertyAccessExpression(f.expression)&&f.expression.name.text==='handleSubmit'&&ts.isIdentifier(f.expression.expression)){const d=decl(f.expression.expression);if(d&&constant(d)&&isHook(d.initializer,'react-hook-form','useForm')){owner('form-submit',f,{form:at(d)});for(const a of f.arguments)callback(pointer(a,v.env),[],trail.concat(at(f)));}}return;}
        if(trail.length>10)return;
        if(!callable(f)){if(ts.isIdentifier(f))attempt(()=>stateTarget(v));const root=ts.isPropertyAccessExpression(f)?f.expression:f,d=ts.isIdentifier(root)&&decl(root),param=d&&ts.isBindingElement(d)&&ts.isParameter(d.parent.parent)?d.parent.parent:d&&ts.isParameter(d)?d:null;
          if(!param||!callable(param.parent)||param.parent.parameters[0]!==param||seen.has(param.parent))return;
          const key=d===param?(ts.isPropertyAccessExpression(f)?f.name.text:null):(d.propertyName??d.name).text;if(!key)return;const sites=renderedAt(param.parent),opts=[];
          for(const open of sites.slice(0,40)){const ps=open.attributes.properties,attrs=ps.filter(a=>ts.isJsxAttribute(a)&&a.name.text===key);if(attrs.length===1&&!ps.some(ts.isJsxSpreadAttribute)&&attrs[0].initializer?.expression)opts.push(attrs[0]);}
          if(opts.length){owner('rendered-callback-owner',d,{prop:key,sites:opts.map(at),knownInstances:sites.length,closedWorld:false});seen.add(param.parent);for(const prop of opts)callback(pointer(prop.initializer.expression,new Map()),args,trail.concat(at(prop)));seen.delete(param.parent);}return;}
        if(!f.body||seen.has(f))return;seen.add(f);const ctx=new Map(v.env);f.parameters.forEach((param,i)=>{if(args[i]&&ts.isIdentifier(param.name)&&!param.initializer&&!param.dotDotDotToken)ctx.set(param,args[i]);});visit(f.body,ctx,trail.concat(at(f)));seen.delete(f);
      }
      function visit(n,env,trail){if(!n||--steps<0||budget<=0||callable(n)||ts.isClassLike(n))return;
        if(ts.isBlock(n)){for(const s of n.statements){visit(s,env,trail);if(ts.isReturnStatement(s)||ts.isThrowStatement(s))break;}return;}
        if(ts.isIfStatement(n)||ts.isConditionalExpression(n)){const cond=n.expression??n.condition;visit(cond,env,trail);if(cond.kind!==ts.SyntaxKind.FalseKeyword)visit(n.thenStatement??n.whenTrue,env,trail);if(cond.kind!==ts.SyntaxKind.TrueKeyword)visit(n.elseStatement??n.whenFalse,env,trail);return;}
        if(!ts.isCallExpression(n)){ts.forEachChild(n,c=>visit(c,env,trail));return;}
         const args=n.arguments.map(a=>pointer(a,env));fieldOwner(n.expression);for(const a of n.arguments)visit(a,env,trail);
         // Field edits feed form state, not necessarily a submitted operation. Keep
         // the exact form and its consumers as MAY evidence only.
         const access=n.expression;
         if(ts.isPropertyAccessExpression(access)&&access.name.text==='setValue'&&ts.isIdentifier(access.expression)&&n.arguments.length>=2&&ts.isStringLiteralLike(n.arguments[0])){
           const form=decl(access.expression);
           if(form&&constant(form)&&isHook(form.initializer,'react-hook-form','useForm')&&confinedObject(form)){
             const field=n.arguments[0].text,consumers=[];
             for(const use of uses(form)){const p=use.parent,call=p.parent;
               if(!ts.isPropertyAccessExpression(p)||!ts.isCallExpression(call)||call.expression!==p)continue;
               if(p.name.text==='handleSubmit'||['watch','getValues'].includes(p.name.text)&&(!call.arguments.length||ts.isStringLiteralLike(call.arguments[0])&&call.arguments[0].text===field))consumers.push({kind:p.name.text,at:at(call)});
             }
             owner('form-field-write',n,{form:at(form),field,consumers,outcome:'not witnessed'});
           }
         }
        const t=attempt(()=>value(pointer(n.expression,env)));if(!t)return;const f=t.node,imp=plugin(f);
        const native=ts.isIdentifier(f)&&f.text==='fetch'&&!decl(f)&&ts.isExternalModule(f.getSourceFile());
        if(native||wrapper(imp?.sf)&&['apiRequest','apiFetch','apiFetchBlob'].includes(imp.name)){
          const api=imp?.name==='apiRequest',o=args[1]?.node,props=o&&ts.isObjectLiteralExpression(o)&&o.properties.every(p=>ts.isPropertyAssignment(p)&&!ts.isComputedPropertyName(p.name)&&p.name.text!=='__proto__')?[...o.properties]:null;
          const methods=props?.filter(p=>p.name.text==='method'),method=api?(args.length>3?undefined:pattern(args[0])):!o?'GET':methods?.length===0?'GET':methods?.length===1?pattern(pointer(methods[0].initializer,env)):undefined;
          const url=pattern(args[api?1:0]),payload=api?args[2]?.node:props?.find(p=>p.name.text==='body')?.initializer;
          const match=method&&url&&!url.includes('{dynamic}')&&endpoint(method,url);
          const candidates=match?[{transport:method+' '+match.route.path,registration:match.route.at,handler:match.route.handlerEvidence.at}]:[];
          if(method&&url?.startsWith('/api/')&&url.includes('{dynamic}')){const parts=url.split('?')[0].split('/');for(const r of routes){if(r.method!==method||!r.inlineEventTarget)continue;const ps=r.path.split('/');if(ps.length===parts.length&&ps.every((s,i)=>s===parts[i]||/^:\w+$/.test(s))&&candidates.length<8)candidates.push({transport:r.method+' '+r.path,registration:r.at,handler:r.handlerEvidence?.at});}}
          owner('possible-request',n,{method:method??null,urlPattern:url??null,body:payload?at(payload):null,candidates,exactSourceAttachment:!!(match&&match.route.inlineEventTarget&&match.route.method===method&&!match.overlaps.length),via:trail,outcome:'not witnessed'});return;
        }
        const d=ts.isIdentifier(f)&&decl(f),bind=d&&ts.isBindingElement(d)&&ts.isObjectBindingPattern(d.parent)&&constant(d.parent.parent)&&d.parent.parent.initializer;
        const method=ts.isPropertyAccessExpression(f)?f.name.text:bind?(d.propertyName??d.name).text:null;
        const router=isHook(f,'react-router-dom','useNavigate')||d&&ts.isBindingElement(d)&&ts.isArrayBindingPattern(d.parent)&&d.parent.elements[1]===d&&constant(d.parent.parent)&&isHook(d.parent.parent.initializer,'wouter','useLocation');
        if(router){let dest=args[0]&&propertyValue(args[0]);if(dest&&ts.isCallExpression(dest.node)){const b=propertyValue(pointer(dest.node.expression,dest.env));if(b&&callable(b.node)&&b.node.body&&!ts.isBlock(b.node.body))dest=pointer(b.node.body,b.env);}
          owner('router-navigation',n,{destination:dest?pattern(dest)??null:null,via:trail});return;}
        if(['refetch','mutate','mutateAsync'].includes(method)){const q=method==='refetch',obj=attempt(()=>hook(pointer(bind||f.expression,t.env),q?'useQuery':'useMutation'));
          if(obj?.node&&ts.isObjectLiteralExpression(obj.node)&&obj.node.properties.every(p=>ts.isPropertyAssignment(p)&&!ts.isComputedPropertyName(p.name))){const props=obj.node.properties.filter(p=>p.name.text===(q?'queryFn':'mutationFn'));if(props.length===1){owner(q?'query-callback':'mutation-callback',n,{callback:at(props[0])});callback(pointer(props[0].initializer,obj.env),args,trail.concat(at(n)));}}return;
        }
        if(ts.isPropertyAccessExpression(f)&&f.name.text==='focus'&&ts.isPropertyAccessExpression(f.expression)&&f.expression.name.text==='current'&&ts.isIdentifier(f.expression.expression)){const ref=decl(f.expression.expression);if(ref&&constant(ref)&&isHook(ref.initializer,'react','useRef')){const targets=uses(ref).filter(v=>ts.isJsxExpression(v.parent)&&ts.isJsxAttribute(v.parent.parent)&&v.parent.parent.name.text==='ref').map(v=>({tag:v.parent.parent.parent.parent.tagName.getText(),at:at(v)}));owner('focus-ref',n,{ref:at(ref),targets});}}
        if(f.expression&&ts.isCallExpression(f.expression))visit(f.expression,env,trail);callback(t,args,trail);
      }
      callback(pointer(attr.initializer?.expression,empty),[],[]);
    }
    try {
      if(sf.parseDiagnostics.length)fail(attr,'client parse diagnostics');
      invoke(pointer(attr.initializer?.expression,new Map()),[]);
      return [effects.some(e=>e.kind==='request')?'ui-native-request':effects.some(e=>e.kind==='navigation')?'ui-navigation':effects.some(e=>e.kind==='display-state')?'ui-display-state':effects.length?'ui-event-control':'ui-callback-no-effect',{effects,via:[...new Set(traces)],ownership}];
    }catch(e){if(!e.unresolved)throw e;const via=[...new Set(traces)];if(!sf.parseDiagnostics.length)review();return ['unresolved-event',{reason:e.reason,at:e.site,partial:effects,via,ownership}];}
  };
}
