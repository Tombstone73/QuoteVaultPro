import ts from 'typescript';

// Resolve only concrete URL branches used by StripePayDialog. Never infer a
// transport from a registry ID, suffix match, or the existence of a GO adapter.
export function checkoutCallers(load){
  const dialog='client/src/components/payments/StripePayDialog.tsx',diagnostics='client/src/lib/stripePaymentDiagnostics.ts';
  const parse=f=>ts.createSourceFile(f,load(f),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX),at=n=>`${n.getSourceFile().fileName}:${n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line+1}`;
  const walk=(n,fn)=>{fn(n);ts.forEachChild(n,c=>walk(c,fn));};const sf=parse(dialog),rows=[];
  const parents=['client/src/pages/invoice-detail.tsx','client/src/components/invoices/MultiInvoicePaymentDialog.tsx','client/src/pages/portal/invoice-detail.tsx','client/src/pages/portal/invoices.tsx'];
  for(const f of parents){walk(parse(f),site=>{if(!(ts.isJsxSelfClosingElement(site)||ts.isJsxOpeningElement(site))||site.tagName.getText()!=='StripePayDialog')return;
    const attrs=new Map(site.attributes.properties.map(p=>[p.name?.text,p.initializer]));const base=attrs.get('apiBasePath')?.text,group=attrs.get('groupedApiBasePath')?.text??'/api/portal/payments/stripe';
    if(!['/api/invoices','/api/portal/invoices'].includes(base)||site.attributes.properties.some(ts.isJsxSpreadAttribute))return;
    const modes=!attrs.has('groupedInitiation')?[false]:attrs.get('groupedInitiation')?[false,true]:[true];
    for(const grouped of modes){const env={apiBasePath:base,'props.apiBasePath':base,'props.invoiceId':':id','props.groupedApiBasePath':attrs.has('groupedApiBasePath')?group:'','props.groupedInitiation':grouped};
      function val(n,depth=0){if(!n||depth>4)return;const k=n.getText();if(Object.hasOwn(env,k))return env[k];if(ts.isStringLiteralLike(n))return n.text;
        if(ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.BarBarToken){const l=val(n.left,depth+1);return l===undefined?undefined:l||val(n.right,depth+1);}
        if(ts.isConditionalExpression(n)){const c=val(n.condition,depth+1);return c===undefined?undefined:val(c?n.whenTrue:n.whenFalse,depth+1);}
        if(ts.isTemplateExpression(n)){let s=n.head.text;for(const sp of n.templateSpans){const v=val(sp.expression,depth+1);if(typeof v!=='string')return;s+=v+sp.literal.text;}return s;}
        if(ts.isIdentifier(n)){for(let p=n.parent;p;p=p.parent)if(ts.isBlock(p)){const ds=p.statements.filter(ts.isVariableStatement).flatMap(s=>s.declarationList.flags&ts.NodeFlags.Const?[...s.declarationList.declarations]:[]).filter(d=>d.name.getText()===k&&d.end<n.pos);if(ds.length===1)return val(ds[0].initializer,depth+1);}}
      }
      walk(sf,n=>{if(!ts.isCallExpression(n)||n.expression.getText()!=='apiFetch')return;const url=val(n.arguments[0]),opts=n.arguments[1];if(typeof url!=='string'||!url.startsWith('/api/')||!opts||!ts.isObjectLiteralExpression(opts))return;const prop=opts.properties.find(p=>p.name?.text==='method'),method=prop?val(prop.initializer):'GET';if(!['GET','POST'].includes(method))return;
        // The grouped recovery control only exists in the grouped checkout UI.
        if(!grouped&&url===group+'/recover')return;
        rows.push({transport:method+' '+url,at:at(n),owner:`StripePayDialog via ${at(site)} (${grouped?'grouped':'single'})`});});
      const ds=parse(diagnostics);if(sf.text.includes('createStripePaymentDiagnostics(apiBasePath, props.invoiceId, props.groupedInitiation)'))walk(ds,n=>{if(ts.isCallExpression(n)&&n.expression.getText()==='apiFetch'&&n.arguments[0].getText()==='`${apiBasePath}/${encodeURIComponent(invoiceId)}/payments/stripe/diagnostics`'&&n.arguments[1]?.properties?.some(p=>p.name?.text==='method'&&p.initializer?.text==='POST'))rows.push({transport:'POST '+base+'/:id/payments/stripe/diagnostics',at:at(n),owner:'Stripe diagnostics via '+at(site)});});
    }
  });}return rows;
}
