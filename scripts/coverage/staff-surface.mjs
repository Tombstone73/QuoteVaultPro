import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {nativeProxyTracer} from './native-proxy.mjs';
import {wrapperEdges} from './wrapper-edges.mjs';
import {adapterDecision} from './adapter-decisions.mjs';
import {loopMounts} from './loop-mounts.mjs';
import {checkoutCallers} from './checkout-callers.mjs';
import {createUiEventAnalyzer} from './ui-event-analysis.mjs';

const walk = (node, visit) => { visit(node); ts.forEachChild(node, child => walk(child, visit)); };
const text = n => n?.getText().replace(/\s+/g, ' ') ?? '';
const line = n => n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1;
const loc = n => `${n.getSourceFile().fileName}:${line(n)}`;
const verbs = /^(get|post|put|patch|delete|all|head|options)$/;
const unwrap = n => n && (ts.isAsExpression(n) || ts.isParenthesizedExpression(n)) ? unwrap(n.expression) : n;

function formSpreadEvidence(sf) {
  const forms=new Map();
  function add(map,k,v) { map.set(k,map.has(k) ? null : v); }
  walk(sf,n => {
    if (!ts.isVariableDeclaration(n) || !n.initializer) return;
    if(ts.isIdentifier(n.name)&&ts.isCallExpression(n.initializer)&&text(n.initializer.expression)==='useForm'&&sf.statements.some(s=>ts.isImportDeclaration(s)&&s.moduleSpecifier.text==='react-hook-form'&&s.importClause?.namedBindings?.elements?.some(e=>e.name.text==='useForm')))add(forms,n.name.text,n);
  });
  const formRef=(name,n)=>{const d=forms.get(name);if(!d)return null;for(let p=n;p;p=p.parent){if(ts.isFunctionLike(p)&&p.parameters.some(v=>text(v.name)===name))return null;if(p===d.parent.parent.parent)return loc(d);}return null;};
  return n=>{const e=n.expression;if(ts.isCallExpression(e)&&ts.isPropertyAccessExpression(e.expression)&&e.expression.name.text==='register'&&ts.isStringLiteralLike(e.arguments[0]??{})&&e.arguments.slice(1).every(a=>ts.isObjectLiteralExpression(a)&&a.properties.every(p=>ts.isPropertyAssignment(p)&&['required','valueAsNumber','min','max'].includes(text(p.name))&&[ts.SyntaxKind.TrueKeyword,ts.SyntaxKind.FalseKeyword,ts.SyntaxKind.NumericLiteral,ts.SyntaxKind.StringLiteral].includes(p.initializer.kind)))){const at=formRef(text(e.expression.expression),e);if(at)return ['form-field-binding',e.arguments[0].text,at];}return null;};
}

function uiTransport(call) {
  const fn = text(call.expression), [first, second] = call.arguments;
  function pattern(expr) {
    if (!expr) return '';
    if (ts.isStringLiteralLike(expr)) return expr.text;
    if (ts.isTemplateExpression(expr)) return expr.head.text + expr.templateSpans.map(s => ':value' + s.literal.text).join('');
    if (ts.isCallExpression(expr) && /^(apiUrl|resolveCanonicalApiRequestUrl)$/.test(text(expr.expression))) return pattern(expr.arguments[0]);
    return '';
  }
  if (/^use/.test(fn)) return null; // Query keys may be cache identifiers, not network requests.
  let method, url;
  if (fn === 'apiRequest') { method = pattern(first); url = pattern(second); }
  else {
    url = pattern(first);
    method = !second ? 'GET' : ts.isObjectLiteralExpression(second) && !second.properties.some(ts.isSpreadAssignment) ?
      pattern(second.properties.find(p => text(p.name) === 'method')?.initializer) || (second.properties.some(p => text(p.name) === 'method') ? '?' : 'GET') : '?';
  }
  return /^\/api\//.test(url) && /^[A-Z]+$/.test(method) ? `${method} ${url.split('?')[0]}` : null;
}

// Start with the native entrypoint. No operation catalog, gateway, or list of API paths is an input.
import {transferReviews} from './transfer-review.mjs';
export function census(root, overrides = new Map(), { semantic = false } = {}) {
  const cache = new Map(), routes = [], issues = [], ui = [], middleware = [], visited = new Set(), uiRequests = [];
  function source(file) {
    if (!cache.has(file)) cache.set(file, ts.createSourceFile(file, overrides.get(file) ?? fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true));
    return cache.get(file);
  }
  function strings(node, scope, depth = 0) {
    const n = unwrap(node);
    if (!n || depth > 7) return [];
    if (ts.isStringLiteralLike(n)) return [n.text];
    const join = (a,b) => a.flatMap(v => b.map(w => v + w));
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) return join(strings(n.left, scope, depth+1), strings(n.right, scope, depth+1));
    if (ts.isTemplateExpression(n)) return n.templateSpans.reduce((paths, span) => join(paths, strings(span.expression, scope, depth+1)).map(v => v + span.literal.text), [n.head.text]);
    if (ts.isArrayLiteralExpression(n)) return n.elements.flatMap(v => strings(v, scope, depth + 1).length ? strings(v, scope, depth + 1) : [`?${text(v)}`]);
    if (ts.isIdentifier(n)) {
      let result = [];
      const sf=n.getSourceFile();for(const s of sf.statements.filter(ts.isImportDeclaration)){const binding=s.importClause?.namedBindings?.elements?.find(b=>b.name.text===n.text);if(!binding||!s.moduleSpecifier.text.startsWith('.'))continue;
        // Do not confuse a shadowed local with the imported constant.
        let shadow=false;walk(scope,v=>{if((ts.isVariableDeclaration(v)||ts.isParameter(v))&&text(v.name)===n.text)shadow=true;});if(shadow)continue;
        const f=path.posix.join(path.posix.dirname(sf.fileName),s.moduleSpecifier.text)+'.ts';if(!fs.existsSync(path.join(root,f)))continue;
        const d=source(f).statements.filter(v=>ts.isVariableStatement(v)&&v.declarationList.flags&ts.NodeFlags.Const&&v.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)).flatMap(v=>[...v.declarationList.declarations]).find(v=>text(v.name)===(binding.propertyName??binding.name).text);if(d?.initializer&&ts.isStringLiteralLike(d.initializer))return [d.initializer.text];}
      for (let parent=n.parent; parent; parent=parent.parent) {
        if (ts.isForOfStatement(parent) && parent.initializer.declarations?.some(d => text(d.name) === n.text)) return strings(parent.expression, scope, depth+1);
        if(ts.isForOfStatement(parent)) {
          const binding=parent.initializer.declarations?.[0]?.name, tuples=unwrap(parent.expression);
          if(binding&&ts.isArrayBindingPattern(binding)&&text(binding.elements[0]?.name)===n.text&&ts.isCallExpression(tuples)&&text(tuples.expression)==='Object.entries'&&ts.isIdentifier(tuples.arguments[0]??{})){
            const sf=n.getSourceFile(),name=tuples.arguments[0].text;
            for(const imp of sf.statements.filter(ts.isImportDeclaration)){const spec=imp.importClause?.namedBindings?.elements?.find(e=>e.name.text===name);if(!spec||!imp.moduleSpecifier.text.startsWith('.'))continue;
              const f=path.posix.join(path.posix.dirname(sf.fileName),imp.moduleSpecifier.text)+'.ts';const exp=source(f).statements.filter(s=>ts.isVariableStatement(s)&&s.declarationList.flags&ts.NodeFlags.Const&&s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)).flatMap(s=>[...s.declarationList.declarations]).find(d=>text(d.name)===(spec.propertyName??spec.name).text);
              const obj=unwrap(exp?.initializer);if(obj&&ts.isObjectLiteralExpression(obj)&&obj.properties.every(p=>ts.isPropertyAssignment(p)&&(ts.isIdentifier(p.name)||ts.isStringLiteralLike(p.name))&&ts.isStringLiteralLike(p.initializer)))return obj.properties.map(p=>p.name.text);
            }
          }
          if(binding && ts.isArrayBindingPattern(binding) && ts.isArrayLiteralExpression(tuples)) {
            const i=binding.elements.findIndex(e=>text(e.name)===n.text);
            if(i>=0)return tuples.elements.flatMap(tuple=>ts.isArrayLiteralExpression(tuple)?strings(tuple.elements[i],scope,depth+1):[]);
          }
        }
        if ((ts.isArrowFunction(parent) && ts.isVariableDeclaration(parent.parent)) || ts.isFunctionDeclaration(parent)) {
          const i = parent.parameters.findIndex(p => text(p.name) === n.text);
          if (i >= 0) {
            const fn = text(ts.isFunctionDeclaration(parent)?parent.name:parent.parent.name);
            walk(scope, call => { if (ts.isCallExpression(call) && text(call.expression) === fn) result.push(...strings(call.arguments[i], scope, depth+1)); });
            return result;
          }
        }
      }
      walk(scope, v => {
        if (!ts.isVariableDeclaration(v) || text(v.name) !== n.text) return;
        const loop = v.parent?.parent;
        result = strings(v.initializer ?? (ts.isForOfStatement(loop) ? loop.expression : undefined), scope, depth + 1);
      });
      return result;
    }
    return [];
  }
  function scan(file, name = '', receiver = 'app', caller) {
    const key = `${file}#${name}:${receiver}`+(caller?'@'+loc(caller):'');
    if (visited.has(key)) return;
    visited.add(key);
    const sf = source(file), scope = name ? sf.statements.find(s => s.name?.text === name) : sf;
    if (!scope) { issues.push(`unresolved registrar ${key}`); return; }
    // Instance-specific factory parameters. Resolve only literal call arguments and
    // straight-line const paths; never derive a mount from operation metadata.
    const argument=id=>caller?.arguments[scope.parameters.findIndex(p=>text(p.name)===id)];
    function boundPath(n,depth=0){if(!n||depth>4)return;if(ts.isStringLiteralLike(n))return n.text;
      if(ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.PlusToken){const a=boundPath(n.left,depth+1),b=boundPath(n.right,depth+1);if(a!==undefined&&b!==undefined)return a+b;}
      if(ts.isPropertyAccessExpression(n)){const obj=argument(text(n.expression));if(obj&&ts.isObjectLiteralExpression(obj)&&obj.properties.every(p=>!ts.isSpreadAssignment(p)&&!ts.isComputedPropertyName(p.name??{}))){const ps=obj.properties.filter(p=>text(p.name)===n.name.text);if(ps.length===1&&ts.isStringLiteralLike(ps[0].initializer??{}))return ps[0].initializer.text;}}
      if(ts.isIdentifier(n)){const ds=scope.body.statements.filter(s=>ts.isVariableStatement(s)&&(s.declarationList.flags&ts.NodeFlags.Const)).flatMap(s=>[...s.declarationList.declarations]).filter(d=>text(d.name)===n.text);if(ds.length===1)return boundPath(ds[0].initializer,depth+1);}}
    const imports = new Map(), receivers = new Map([[receiver, ['']]]), arrays = new Map(), localFns=new Map();
    const remember = (name,fn) => localFns.set(name,localFns.has(name)?null:fn);
    for(const s of sf.statements) if(ts.isFunctionDeclaration(s) && s.name) remember(s.name.text,s);
    walk(scope, n => {
      if (ts.isVariableDeclaration(n) && n.initializer && ts.isArrayLiteralExpression(n.initializer)) arrays.set(text(n.name),n.initializer);
      if(ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer)||ts.isFunctionExpression(n.initializer))) remember(n.name.text,n.initializer);
    });
    const guardText = (n, depth=0) => {
      if(caller&&ts.isSpreadElement(n)){const arg=argument(text(n.expression));if(arg&&ts.isArrayLiteralExpression(arg)&&arg.elements.every(ts.isIdentifier))return arg.elements.map(text);issues.push(`${loc(n)} unresolved bound guards`);}
      if (depth<3 && ts.isSpreadElement(n) && arrays.has(text(n.expression))) return [text(n), ...arrays.get(text(n.expression)).elements.flatMap(g => guardText(g,depth+1))];
      return [text(n).slice(0,90)];
    };
    for (const s of sf.statements) if (ts.isImportDeclaration(s)) {
      for (const spec of s.importClause?.namedBindings?.elements ?? []) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), s.moduleSpecifier.text));
        imports.set(spec.name.text, [target, (spec.propertyName ?? spec.name).text]);
      }
    }
    const traceProxy=nativeProxyTracer(scope,receiver,imports,source),traceEdges=semantic?wrapperEdges(scope,receiver,source):null;
    const loopMount=loopMounts(scope,receiver,source);issues.push(...loopMount.issues);
    for(const s of loopMount.sites){const calls=new Set();for(const node of [s.handler,s.callback].filter(Boolean))walk(node,n=>{if(ts.isCallExpression(n))calls.add(text(n.expression));});
      // Secondary evidence only: the handler must reference this iteration's op.id.
      const dispatch=[s.handler,s.callback].filter(Boolean).some(node=>/\.(?:execute|read)\(op\.id\s*,/.test(node.getText()));
      routes.push({method:s.method,path:s.path,at:s.at,guards:s.guards,expectedStack:s.expectedStack,registrar:key,handler:'loop-bound handler',aliasOf:null,allocation:s.allocation,proxy:[],handlerEvidence:{at:loc(s.handler),reference:'loop-bound handler',calls:[...calls].sort(),literalCalls:dispatch?s.effects.map(x=>'effect:'+x):[],effectAt:s.effectAt,discriminators:[]}});}
    walk(scope, n => {
      if (!ts.isCallExpression(n) || text(n.expression) !== `${receiver}.use`) return;
      const [p, child] = n.arguments;
      middleware.push([loc(n), text(p).slice(0, 100), text(child).slice(0, 70)]);
      if (child && ts.isIdentifier(child)) receivers.set(child.text, [...(receivers.get(child.text) ?? []), ...(strings(p, sf).length ? strings(p, sf) : [`?${text(p)}`])]);
    });
    walk(scope, n => {
      if (!ts.isCallExpression(n)) return;
      for(let p=n.parent;p&&p!==scope;p=p.parent)if(loopMount.handled.has(p))return;
      const expr = n.expression, args = n.arguments;
      if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
        const prefix = receivers.get(text(expr.expression));
        if (!prefix) return;
        const methods = ts.isPropertyAccessExpression(expr) ? [expr.name.text] : strings(expr.argumentExpression, scope);
        if (!methods.length || methods.includes('route')) issues.push(`${loc(n)} unresolved route registration: ${text(expr)}`);
        for (const method of methods.filter(m => verbs.test(m))) {
          if (method === 'get' && args.length === 1 && text(args[0]).match(/^["']env["']$/)) continue;
          if(caller&&(!ts.isArrowFunction(args.at(-1))||n.parent.parent!==scope.body)){issues.push(`${loc(n)} unresolved bound handler`);continue;}
          const bound=caller?boundPath(args[0]):undefined;
          const paths = caller?(bound===undefined?[]:[bound]):strings(args[0], sf);
          if(caller&&!paths.length)issues.push(`${loc(n)} unresolved bound path`);
          for (const base of prefix) for (const p of paths.length ? paths : [`?${text(args[0])}`]) {
            const endpoint = `${base}${base && p === '/' ? '' : p}`;
            const guards = args.slice(1, -1).flatMap(a => guardText(a));
            const aliasOf = ts.isArrayLiteralExpression(args[0]) && p !== paths[0] ? `${method.toUpperCase()} ${base}${paths[0]}` : null;
            const row = { method: method.toUpperCase(), path: endpoint, at: loc(n), guards, handler: text(args.at(-1)).slice(0, 80), registrar: key, aliasOf };
            if(caller){row.allocation=loc(n);row.expectedStack=[...guards,'<anonymous>'];row.boundAt=loc(caller);}
            if(file==='server/routes/debug.routes.ts'&&scope.body?.statements.some(s=>s.end<n.pos&&ts.isIfStatement(s)&&text(s.expression).replace(/\s+/g,'')==="process.env.NODE_ENV!=='development'"&&ts.isReturnStatement(s.thenStatement)))row.developmentOnly=true;
            row.proxy=traceProxy(args.at(-1));
            if(traceEdges)row.wrapperFlow=traceEdges(args.at(-1));
            const boundHandler=ts.isIdentifier(args.at(-1)) ? localFns.get(text(args.at(-1))) : null;
            const statements=(boundHandler ?? args.at(-1))?.body?.statements;
            if (statements?.length===1 && ts.isReturnStatement(statements[0]) && /^res\.status\((404|405|409|410|501)\)\.json\(\{/.test(text(statements[0].expression))) row.refusal=text(statements[0]).slice(0,200);
            if(statements?.length===1 && ts.isReturnStatement(statements[0]) && statements[0].expression && ts.isCallExpression(statements[0].expression)) {
              const target=localFns.get(text(statements[0].expression.expression)), inner=target?.body?.statements;
              if(inner?.length===1 && ts.isReturnStatement(inner[0]) && /^res\.status\((404|405|409|410|501)\)\.json\(\{/.test(text(inner[0].expression))) row.refusal=`${loc(target)} ${text(inner[0]).slice(0,160)}`;
            }
            if (semantic) {
              const handler = args.at(-1), calls = new Set(), literalCalls=new Set(), discriminators=[];
              // Bind sibling callbacks to their individual route, not the whole registrar.
              for(let parent=n.parent;parent && parent!==scope;parent=parent.parent){
                if(ts.isFunctionDeclaration(parent)||ts.isArrowFunction(parent)){
                  const fn=ts.isFunctionDeclaration(parent)?text(parent.name):ts.isVariableDeclaration(parent.parent)?text(parent.parent.name):'';
                  const k=parent.parameters.findIndex(param=>text(param.name)==='path');
                  if(!fn||k<0)continue;
                  walk(scope,site=>{if(!ts.isCallExpression(site)||text(site.expression)!==fn)return;
                    const val=site.arguments[k];if(!val||!ts.isStringLiteralLike(val)||!(p===val.text || p.endsWith('/'+val.text)))return;
                    site.arguments.forEach((arg,i)=>{
                      if(ts.isStringLiteralLike(arg) && i!==k) literalCalls.add(`binding:${text(parent.parameters[i]?.name)}=${arg.text}`);
                      if(ts.isArrowFunction(arg))walk(arg.body,v=>{if(ts.isCallExpression(v)){calls.add(`callback:${text(v.expression)}`);for(const a of v.arguments)if(ts.isIdentifier(a)||ts.isPropertyAccessExpression(a))literalCalls.add(`callback:${text(v.expression)}(${text(a)})`);}});
                    });
                  });
                }
                if(ts.isForOfStatement(parent)){
                  const names=parent.initializer.declarations?.[0]?.name,tuples=unwrap(parent.expression);
                  if(!names || !ts.isArrayBindingPattern(names)||!ts.isArrayLiteralExpression(tuples))continue;
                  for(const tuple of tuples.elements)if(ts.isArrayLiteralExpression(tuple)&&ts.isStringLiteralLike(tuple.elements[0])&&tuple.elements[0].text===p)tuple.elements.slice(1).forEach((v,i)=>literalCalls.add(`binding:${text(names.elements[i+1]?.name)}=${text(v)}`));
                }
              }
              walk(boundHandler?.body ?? handler, c => {
                if(ts.isPropertyAssignment(c) && text(c.name)==='finalized' && c.initializer.kind===ts.SyntaxKind.FalseKeyword)literalCalls.add('finalized=false');
                if(ts.isPropertyAssignment(c) && ['kind','type','toState','deleteState','actionType','action','mode','status','provider','service'].includes(text(c.name)) && ts.isStringLiteralLike(c.initializer)) literalCalls.add(`${text(c.name)}=${c.initializer.text}`);
                if (!ts.isCallExpression(c)) return;
                const fn = text(c.expression);
                if(fn==='res.status' && c.arguments[0] && ts.isNumericLiteral(c.arguments[0]))literalCalls.add(`res.status:${c.arguments[0].text}`);
                if(fn==='res.redirect' && c.arguments[0] && ts.isStringLiteralLike(c.arguments[0]))literalCalls.add(`res.redirect:${c.arguments[0].text}`);
                if (ts.isPropertyAccessExpression(c.expression) && ['from','insert','update','delete'].includes(c.expression.name.text) && c.arguments[0] && ts.isIdentifier(c.arguments[0])) literalCalls.add(`${c.expression.name.text}:${text(c.arguments[0])}`);
                if(fn==='z.discriminatedUnion' && ts.isStringLiteralLike(c.arguments[0]) && ts.isArrayLiteralExpression(c.arguments[1])) {
                  const field=c.arguments[0].text, values=[];
                  for(const option of c.arguments[1].elements) {
                    if(!ts.isCallExpression(option) || !ts.isObjectLiteralExpression(option.arguments[0])) continue;
                    const prop=option.arguments[0].properties.find(p=>text(p.name)===field);
                    if (prop?.initializer && ts.isCallExpression(prop.initializer) && text(prop.initializer.expression)==='z.literal' && ts.isStringLiteralLike(prop.initializer.arguments[0])) values.push(prop.initializer.arguments[0].text);
                  }
                  if(values.length===c.arguments[1].elements.length) discriminators.push({field,values,at:loc(c),schema:'z.discriminatedUnion'});
                }
                if (/^(?:[\w$]+\.)*[\w$]+$/.test(fn)) for(const arg of c.arguments) if(ts.isStringLiteralLike(arg) && /^[\w.-]{1,64}$/.test(arg.text)) literalCalls.add(`${fn}:${arg.text}`);
                if (/^(?:[\w$]+\.)*[\w$]+$/.test(fn)) for(const arg of c.arguments) if(ts.isIdentifier(arg) || (ts.isPropertyAccessExpression(arg) && /^[\w$]+(?:\.[\w$]+){1,2}$/.test(text(arg)))) literalCalls.add(`${fn}(${text(arg)})`);
                // The inbound owner accepts multiple business decisions at one URL.
                // Resolve the actual parser used by the handler, not an operation list.
                if (/^inbound(?:AttachmentTrustAction|RecordTrustAction|OrderIgnoreAction|OrderBulkAction)Schema\.parse$/.test(fn) || (file.endsWith('/productionRuns.routes.ts') && /^transitionSchema\.(safeParse|parse)$/.test(fn))) {
                  const schema=fn.split('.')[0], api=schema==='transitionSchema'?sf:source('shared/inboundOrdersApi.ts');
                  walk(api, v=>{
                    if (!ts.isVariableDeclaration(v) || text(v.name)!==schema || !v.initializer) return;
                    walk(v.initializer, p=>{
                      if (!ts.isPropertyAssignment(p) || text(p.name)!=='action' || !ts.isCallExpression(p.initializer) || text(p.initializer.expression)!=='z.enum') return;
                      const values=strings(p.initializer.arguments[0],api);
                      if(values.length) discriminators.push({field:'action',values,at:loc(p),schema});
                    });
                  });
                  if (!discriminators.length) issues.push(`${loc(c)} unresolved action schema: ${schema}`);
                }
                if (/^(?:[\w$]+\.)*[\w$]+$/.test(fn) && !/^(res\.|console\.|Array\.|Object\.|Number\.|String$|Boolean$|Number$|Date\.|getRequestOrganizationId$|getUserId$|assertInternalUser$)/.test(fn) && !/\.(parse|map|filter|trim|toLowerCase|json|status)$/.test(fn)) calls.add(fn);
              });
              if(caller){const opt=argument('options');const id=opt&&ts.isObjectLiteralExpression(opt)&&opt.properties.find(p=>p.name?.text==='id')?.initializer;if(id&&ts.isStringLiteralLike(id))literalCalls.add('options.id='+id.text);}
              row.handlerEvidence = { at:loc(boundHandler ?? handler), reference:ts.isIdentifier(handler) || ts.isCallExpression(handler) ? text(handler).slice(0,100) : 'inline', calls:[...calls].sort(), literalCalls:[...literalCalls].sort(), discriminators };
              row.inlineEventTarget=ts.isArrowFunction(handler)||ts.isFunctionExpression(handler);
              row.adapterDecision=adapterDecision(file,`${row.method} ${row.path}`,handler.getText());
            }
            routes.push(row);
          }
        }
      } else if (args.some(a => text(a) === receiver)) {
        const called = text(expr), i = args.findIndex(a => text(a) === receiver);
        if (called === 'createServer' && imports.get(called)?.[0] === 'server/http') return; // node:http server, not an Express registrar
        // setupAuth is selected via dynamic import in routes.ts; both deployment branches count.
        const targets = called === 'setupAuth' && file === 'server/routes.ts' ? [['server/localAuth', called], ['server/replitAuth', called]] : [imports.get(called) ?? [file.replace(/\.ts$/, ''), called]];
        for (const [mod, fn] of targets) {
          const dest = fs.existsSync(path.join(root, `${mod}/index.ts`)) ? `${mod}/index.ts` : `${mod}.ts`;
          if (!fs.existsSync(path.join(root, dest))) { issues.push(`${loc(n)} unresolved app consumer: ${called}`); continue; }
          const f = source(dest).statements.find(s => s.name?.text === fn);
          if (!f?.parameters?.[i]) { issues.push(`${loc(n)} unresolved app consumer: ${called}`); continue; }
          scan(dest, fn, text(f.parameters[i].name),dest==='server/operations/paymentReadiness.ts'&&fn==='paymentReadinessCheck'?n:undefined);
        }
      }
    });
  }
  scan('server/index.ts');
  const analyzeEvent=createUiEventAnalyzer({source,routes});
  // All application client sources, including components whose runtime reachability is unknown.
  function client(dir) {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name, 'en'))) {
      const file = `${dir}/${e.name}`;
      if (e.isDirectory()) { if (!['tests','__tests__','__mocks__'].includes(e.name)) client(file); continue; }
      if (!/\.[jt]sx?$/.test(file) || /\.(test|spec|d)\.[jt]sx?$/.test(file)) continue;
      const sf=source(file), spreadEvidence=formSpreadEvidence(sf);
      walk(sf, n => {
        if (ts.isJsxAttribute(n) && /^on[A-Z]/.test(text(n.name))) ui.push(['event', loc(n), text(n.parent.parent.tagName), text(n.name), text(n.initializer).slice(0, 120),analyzeEvent(n)]);
        if (ts.isJsxAttribute(n) && text(n.parent.parent.tagName) === 'Route' && text(n.name) === 'path') ui.push(['page', loc(n), text(n.initializer)]);
        if (ts.isJsxAttribute(n) && /^(href|action|formAction)$/.test(text(n.name))) ui.push(['link',loc(n),text(n.name),text(n.initializer).slice(0,120)]);
        // Include API paths even in custom hooks, generated links, query keys and wrappers
        // unknown to the request recognizer. This is a reference, never an inferred verb.
        if ((ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) && (n.text ?? n.head?.text ?? '').startsWith('/api/')) ui.push(['api-reference',loc(n),text(n).slice(0,140)]);
        if (ts.isCallExpression(n) && /^(?:(?:window|globalThis)\.)?(?:fetch|apiFetch(?:Blob)?|apiRequest|useMutation|useQuery|useInfiniteQuery)$/.test(text(n.expression))) {
          const transport = uiTransport(n);
          let hook=null;const opts=n.arguments[0];if(/^use(?:Query|Mutation|InfiniteQuery)$/.test(text(n.expression))&&opts&&ts.isObjectLiteralExpression(opts)&&!opts.properties.some(ts.isSpreadAssignment)){
            const p=opts.properties.find(p=>['queryFn','mutationFn'].includes(text(p.name)));const refs=[];
            if(p)walk(p,v=>{if(ts.isCallExpression(v)&&uiTransport(v))refs.push([uiTransport(v),loc(v)]);});if(refs.length)hook=['hook-request-sites',refs];
            if(!p&&text(n.expression)==='useQuery'){
              const q=opts.properties.find(p=>text(p.name)==='queryKey')?.initializer;
              if(q&&ts.isArrayLiteralExpression(q)&&q.elements.length===1&&ts.isStringLiteralLike(q.elements[0])&&q.elements[0].text.startsWith('/api/'))hook=['default-query-key-reference',q.elements[0].text]; // key only; not network or parity proof
            }
          }
          ui.push(['call', loc(n), text(n.expression), transport, text(n.arguments[0]).slice(0, 120), text(n.arguments[1]).slice(0, 120),hook]);
          if (semantic && transport) {
            let owner = '<module>';
            for (let p=n.parent;p;p=p.parent) {
              if (ts.isFunctionDeclaration(p) && p.name) { owner=p.name.text; break; }
              if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && p.initializer && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer))) { owner=p.name.text; break; }
            }
            uiRequests.push({transport,at:loc(n),owner});
          }
        }
        if (ts.isJsxSpreadAttribute(n)) ui.push(['spread',loc(n),text(n.expression).slice(0,120),spreadEvidence(n)]);
      });
    }
  }
  client('client/src');
  if(semantic&&fs.existsSync(path.join(root,'client/src/components/payments/StripePayDialog.tsx')))uiRequests.push(...checkoutCallers(f=>overrides.get(f)??fs.readFileSync(path.join(root,f),'utf8')));
  const transfers = semantic ? transferReviews(routes, file => overrides.get(file) ?? fs.readFileSync(path.join(root,file),'utf8')) : undefined;
  return { routes, ui, middleware, issues, registrars: [...visited].sort(), uiRequests, transfers, reviewSource:file=>source(file).text };
}
