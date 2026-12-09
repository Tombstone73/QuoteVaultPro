import ts from 'typescript';
import {createHash} from 'node:crypto';

// Select complete syntax nodes, never a substring in a route comment or a
// positive callee that could coexist with a new write in the same handler.
const registrar='server/routes/attachments.routes.ts';
const common={
  'server/routes.ts':['call:registerAttachmentRoutes','auth'],
  'server/localAuth.ts':['isAuthenticated'], 'server/replitAuth.ts':['isAuthenticated'],
  'server/tenantContext.ts':['existingTenantContext','resolveTenantContext','getRequestOrganizationId'],
};
const staging={...common,
  'server/services/chunkedUploads.ts':['loadOwnedUpload','loadUploadSessionMeta','saveUploadSessionMeta','sessionDir','getTempRoot','metaPath','chunkPath','chunksDir'],
  'client/src/lib/uploads/chunkedAttachmentUpload.ts':['uploadChunks','uploadAttachmentViaChunked','uploadTemporaryOrderAttachmentViaChunked'],
  'client/src/components/OrderArtworkPanel.tsx':['uploadFiles','handleFileUpload'],
};
const adapters=['LocalFilesystem','TitanManaged','Supabase','S3Compatible'];
export const byteSites=[
  ['PUT /api/uploads/:uploadId/chunks/:chunkIndex','Owned session part and progress only; no attachment linkage.',{
    [registrar]:['getUserId'],...staging,
    'server/services/chunkedUploads.ts':[...staging['server/services/chunkedUploads.ts'],'writeUploadChunkFromStream'],
  },'5ad8235326184e22d591e526a610dc523aaed2439d86c8484472d9b65b3da03a'],
  ['POST /api/uploads/:uploadId/finalize','Rechecks the owned parent and session, assembles and hashes bytes. The client links the file in a separate POST.',{
    [registrar]:['getUserId','assertQuoteEditable','getQuoteWorkflowState'],...staging,
    'server/services/chunkedUploads.ts':[...staging['server/services/chunkedUploads.ts'],'finalizeUploadSession'],
    'server/utils/fileStorage.ts':['generateStoredFilename','generateRelativePath','getAbsolutePath','ensureDirectory'],
    'server/storage/orders.repo.ts':['getOrderById'],
  },'5d397aa57d973c7ad44c7ddd928930417af094424f149bf3fcafa2112a4c9a04'],
  ['GET /objects/:objectPath(*)','Authenticated provider/local/GCS byte delivery, not ACL publication or derivative regeneration.',{
    [registrar]:['objectReadContext','getUserId','tryResolveProviderHandle','getFrameAncestors','logThumb4xx','isNotFoundError'],...common,
    'server/tenantContext.ts':[...common['server/tenantContext.ts'],'portalContext'],
    'server/services/customerPortalAccessService.ts':['getActivePortalContext','isPortalCustomerIdentity'],
    'server/services/portalStorefront.service.ts':['canPortalAccessStorefrontImage'],
    'server/objectStorage.ts':['getObjectEntityFile','canAccessObjectEntity','downloadObject'],
    'server/objectAcl.ts':['canAccessObject','getObjectAclPolicy','isPermissionAllowed','createObjectAccessGroup'],
    'server/storage/storageProviderConfig.repo.ts':['getByIdForOrganization'],
    'server/lib/signedUrlCache.ts':['getSignedUrlFromCache','setSignedUrlInCache','getSignedUrlMeta','patchSignedUrlMeta'],
    'server/supabaseStorage.ts':['getSignedDownloadUrl'],
    'server/services/storage/StorageRegistry.ts':['getAdapter','adapters'],
    ...Object.fromEntries(adapters.map(n=>[`server/services/storage/adapters/${n}StorageAdapter.ts`,['getDownloadHandle']])),
    'client/src/lib/apiConfig.ts':['resolveObjectsPublicUrl','objectsUrl'],
    'client/src/components/orders/OrdersArtworkPreviewCell.tsx':['jsx:src:resolveObjectsPublicUrl'],
  },'7830554973c38760f4a2850019a2461c6e156e48c68cdbd9b9ec5100d15ed1e5'],
];

export const travelerSite=['POST /api/orders/:orderId/traveler-print','Existing staff membership; after window.print(), the browser reports dialog opening. A scoped PRINT audit is not proof of physical output or a dispatchable print action.',{
  'server/routes/orders.routes.ts':[], 'server/routes.ts':['call:registerOrderRoutes','auth'],
  'server/tenantContext.ts':['existingTenantContext','resolveTenantContext'],
  'server/localAuth.ts':['isAuthenticated'], 'server/replitAuth.ts':['isAuthenticated'],
  'server/operations/index.ts':['staffActorFromRequest'],
  'client/src/pages/order-traveler.tsx':['handlePrint','jsx:handlePrint'],
  'client/src/hooks/useProduction.ts':['logTravelerPrint'],
},'ddd063e89e4764fe9f8b083e425f77782239223fba4e0c2fd8e9589fe874bd63'];

export function byteDigest(site,load) {
  const [transport,,files]=site, evidence=[];
  for(const [file,selectors] of Object.entries(files)) {
    const sf=ts.createSourceFile(file,load(file).replaceAll('\r\n','\n'),ts.ScriptTarget.Latest,true,file.endsWith('.tsx')?ts.ScriptKind.TSX:ts.ScriptKind.TS);
    if(sf.parseDiagnostics.length) throw Error(`Invalid ${file}`);
    const imports=new Map(),nodes=new Map();
    const add=(key,n)=>nodes.set(key,[...(nodes.get(key)??[]),n]);
    function visit(n) {
      if(ts.isVariableDeclaration(n))add('variable:'+n.name.getText(sf),n);
      if(ts.isCallExpression(n)) {
        const callee=n.expression.getText(sf),arg=n.arguments[0];
        if(callee.startsWith('app.')&&arg&&ts.isStringLiteral(arg)) add(`${callee.slice(4).toUpperCase()} ${arg.text}`,n);
        if(callee==='router.post'&&arg&&ts.isStringLiteral(arg))add(`router.post ${arg.text}`,n);
        add('call:'+callee,n);
      } else if((ts.isFunctionDeclaration(n)||ts.isMethodDeclaration(n)||ts.isVariableDeclaration(n)||ts.isPropertyDeclaration(n)||ts.isPropertyAssignment(n))&&n.name) add(n.name.getText(sf),n);
      else if(ts.isJsxAttribute(n)) {
        if(n.name.getText(sf)==='onClick' && n.initializer?.expression && ts.isIdentifier(n.initializer.expression))add('jsx:'+n.initializer.expression.text,n.parent.parent);
        const calls=new Set();
        function inside(x){if(ts.isCallExpression(x))calls.add(x.expression.getText(sf));ts.forEachChild(x,inside);}
        inside(n);for(const name of calls)add('jsx:'+n.name.getText(sf)+':'+name,n);
      }
      if(ts.isImportDeclaration(n)) {
        const b=n.importClause?.namedBindings;
        if(b&&ts.isNamedImports(b)) for(const s of b.elements) imports.set(s.name.text,[s.getText(sf),n.moduleSpecifier.text]);
      }
      ts.forEachChild(n,visit);
    }
    visit(sf);
    for(const key of [...(file===Object.keys(files)[0]?[site[4]??transport]:[]),...selectors]) {
      const matches=nodes.get(key)??[];
      if(matches.length!==1)throw Error(`${file}: ${key} resolves ${matches.length} times`);
      const node=matches[0],edges=new Set();
      function refs(n){if(ts.isIdentifier(n)&&imports.has(n.text)) edges.add(n.text);ts.forEachChild(n,refs);}
      refs(node);
      evidence.push([file,key,node.getText(sf),[...edges].sort().map(name=>imports.get(name))]);
    }
  }
  return createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
}
