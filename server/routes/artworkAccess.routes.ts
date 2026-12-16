import { buildContentDisposition } from "../lib/contentDisposition";
import type { Express, RequestHandler } from "express";
import { z } from "zod";
import { defineStaffProtected, defineStaffRead, staffActorFromRequest, StaffOperationError, staffOperationsFor, type StaffOperationActor } from "../operations";
import { fingerprint } from '../operations/readEvidence';
import { withOperationalEventScope, afterOperationalCommit } from '../services/operationalDependencyEvents';
import { db } from '../db';
import { getRequestOrganizationId } from "../tenantContext";
import { ArtworkOriginalAccessError, readArtworkFileForOrganization, type ArtworkAccessVariant } from "../services/artwork/ArtworkFileAccessService";
import { requestArtworkDerivativeRecovery, reviewArtworkRecovery, selectArtworkContent } from "../services/artwork/requestArtworkDerivativeRecovery";

export function registerArtworkAccessRoutes(app: Express, middleware: {
  isAuthenticated: RequestHandler;
  tenantContext: RequestHandler;
  assertInternalUser: (req: any, res: any) => boolean;
}, dependencies: {
  readArtworkFileForOrganization?: typeof readArtworkFileForOrganization;
  requestArtworkDerivativeRecovery?: typeof requestArtworkDerivativeRecovery;
  reviewArtworkRecovery?: typeof reviewArtworkRecovery;
  selectArtworkContent?: typeof selectArtworkContent;
  inspectArtworkPdfSize?: typeof import("../services/artwork/ArtworkPdfSizeService").inspectArtworkPdfSize;
} = {}): void {
  const readArtwork = dependencies.readArtworkFileForOrganization ?? readArtworkFileForOrganization;
  const requestRecovery = dependencies.requestArtworkDerivativeRecovery ?? requestArtworkDerivativeRecovery;
  const select = dependencies.selectArtworkContent ?? selectArtworkContent;
  const review = dependencies.reviewArtworkRecovery ?? reviewArtworkRecovery;
  const registry = staffOperationsFor(app);
  const contentPath='/api/artwork/file-records/:fileRecordId/content';
  const recoveryPath='/api/artwork/file-records/:fileRecordId/recover';
  const fileRecordId=z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);
  const variants=['original','thumbnail','preview'] as const;
  const selection=z.object({fileRecordId,variant:z.enum(variants).default('original')}).strict();
  const retry=selection.extend({variant:z.enum(['thumbnail','preview'])});
  const policy={available:(a:StaffOperationActor)=>a.permissions.includes('assistant.internal_staff'),authorize:()=>{}};
  registry.register(defineStaffRead({...policy,id:'artwork.selectContent',description:'Select tenant artwork original, thumbnail or preview. Reports recorded state and an authenticated staff link; does not fetch bytes or request recovery.',input:selection,transports:[{method:'GET',path:contentPath,kind:'authenticated-binary'}],
    read:(a,i)=>select({...i,organizationId:a.organizationId}),
    evidence:{version:1,requireReceipt:true,capture(data,raw){const i=selection.parse(raw);return {view:variants.indexOf(i.variant),rows:[{ref:i.fileRecordId,fingerprint:fingerprint(data)}]};},async reauthorize(a,p){const variant=variants[p.view];if(!variant||p.rows.length!==1)return false;const [row]=p.rows;return row.fingerprint===fingerprint(await select({organizationId:a.organizationId,fileRecordId:row.ref,variant}));}}}));
  registry.register(defineStaffProtected({...policy,id:'artwork.recoverDerivative',version:'1',description:'Retry eligible missing or stale thumbnail/preview generation for a verified original.',input:retry,transports:[{method:'POST',path:recoveryPath}],effects:['Request generation for the reviewed attachment after commit. Skip if the source, derivative or attachment has changed.'],
    preview:(a,i,tx)=>review({...i,organizationId:a.organizationId},tx),
    authorizeReceipt:async(a,i,tx)=>{await select({...i,organizationId:a.organizationId},tx);},
    async execute(a,i,tx){const args={...i,organizationId:a.organizationId};const snapshot=await review(args,tx);
      afterOperationalCommit(async()=>{try{await requestRecovery(args,snapshot.revision);}catch{console.warn('[ArtworkAccess] Recovery no longer eligible or available',{fileRecordId:i.fileRecordId});}});return {requested:true,...snapshot.details};}}));
  function recover(actor:StaffOperationActor,input:unknown){return withOperationalEventScope(()=>db.transaction(tx=>registry.execute('artwork.recoverDerivative',actor,input,tx)));}
  app.post(recoveryPath,middleware.isAuthenticated,middleware.tenantContext,async(req:any,res)=>{
    if(!middleware.assertInternalUser(req,res))return;
    try{return res.status(202).json(await recover(staffActorFromRequest(req),{...req.body,fileRecordId:req.params.fileRecordId}));}
    catch(error){return res.status(error instanceof StaffOperationError?error.status:503).json({message:error instanceof StaffOperationError?error.message:'Artwork recovery is unavailable.'});}
  });
  const sourceSchema = z.union([
    z.object({ uploadId: z.string().uuid() }).strict(),
    z.object({ fileRecordId: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/) }).strict(),
  ]);
  async function dimensions(organizationId: string, userId: string, source: z.infer<typeof sourceSchema>) {
    const inspect = dependencies.inspectArtworkPdfSize ?? (await import("../services/artwork/ArtworkPdfSizeService")).inspectArtworkPdfSize;
    return inspect({ organizationId, userId, source });
  }
  staffOperationsFor(app).register(defineStaffRead({ id: "artwork.pdfDimensions", description: "Measure PDF page boxes or physical JPEG/TIFF artwork size from embedded resolution. For active chat attachments use source.attachmentId. Staff-supplied finished dimensions can be priced independently.",
    transports: [{ method: "POST", path: "/api/artwork/pdf-size" }], input: z.object({ source: z.union([sourceSchema, z.object({ attachmentId: z.string().uuid() }).strict()]) }).strict(),
    available: () => true, authorize: () => {}, async read(actor, { source }) {
      if ("attachmentId" in source) {
        const context = actor.sourceContext;
        if (!context?.activeAttachmentIds.includes(source.attachmentId)) throw new StaffOperationError(404, "PDF unavailable in the active conversation attachments.");
        const { inspectConversationPdf } = await import("../services/artwork/ArtworkPdfSizeService");
        return inspectConversationPdf({organizationId: actor.organizationId, userId: actor.userId, conversationId: context.conversationId}, source.attachmentId);
      }
      try { return await dimensions(actor.organizationId, actor.userId, source); }
      catch { throw new Error("Dimensions unavailable."); }
    },
  }));
  app.post("/api/artwork/pdf-size", middleware.isAuthenticated, middleware.tenantContext, async (req: any, res) => {
    if (!middleware.assertInternalUser(req, res)) return;
    const organizationId = getRequestOrganizationId(req);
    const userId = req.user?.id ?? req.user?.claims?.sub;
    const source = sourceSchema.safeParse(req.body);
    if (!organizationId || !userId || !source.success) return res.status(400).json({ message: "Dimensions unavailable." });
    res.setHeader("Cache-Control", "no-store");
    try {
      const analysis = await dimensions(organizationId, userId, source.data);
      if (!analysis) return res.status(404).json({ message: "Dimensions unavailable." });
      return res.json({ success: true, data: { analysis } });
    } catch {
      return res.status(422).json({ message: "Dimensions unavailable." });
    }
  });
  app.get("/api/artwork/file-records/:fileRecordId/content", middleware.isAuthenticated, middleware.tenantContext, async (req: any, res) => {
    if (!middleware.assertInternalUser(req, res)) return;
    const organizationId = getRequestOrganizationId(req);
    const parsed = z.object({ fileRecordId: z.string().trim().min(1) }).safeParse(req.params);
    if (!organizationId || !parsed.success) return res.status(404).json({ message: "Artwork file is unavailable." });

    const variant: ArtworkAccessVariant = req.query?.variant === "thumbnail"
      ? "thumbnail"
      : req.query?.variant === "preview"
        ? "preview"
        : "original";
    try {
      const actor=staffActorFromRequest(req);
      const selected=await registry.read('artwork.selectContent',actor,{fileRecordId:parsed.data.fileRecordId,variant}) as Awaited<ReturnType<typeof select>>;
      const artwork = await readArtwork({ organizationId:actor.organizationId, fileRecordId:selected.fileRecordId, variant:selected.variant });
      if (!artwork) {
        if (variant !== "original") {
          try {
            await recover(actor,{fileRecordId:selected.fileRecordId,variant});
          } catch (recoveryError) {
            if(!(recoveryError instanceof StaffOperationError))console.warn("[ArtworkAccess] Could not request derivative recovery", {fileRecordId:selected.fileRecordId});
          }
        }
        return res.status(404).json({ message: "Artwork file is unavailable." });
      }

      const filename = /^[^/:\\?#\x00-\x1f]{1,255}$/.test(artwork.filename)?artwork.filename.replace(/"/g,'_'):'artwork';
      res.setHeader("Cache-Control", "private, max-age=60");
      res.setHeader("Content-Disposition", buildContentDisposition(req.query?.download === "1" ? "attachment" : "inline", filename));
      res.type(artwork.mimeType);
      return res.send(artwork.buffer);
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:'Artwork file is unavailable.'});
      if (error instanceof ArtworkOriginalAccessError) {
        console.error("[ArtworkAccess] Original unavailable", { fileRecordId: parsed.data.fileRecordId, organizationId, code: error.code });
        return res.status(error.statusCode).json({
          code: error.code,
          message: error.code === "ARTWORK_ORIGINAL_MISSING"
            ? "The original artwork is unavailable. Ask for a new upload before production."
            : error.code === "ARTWORK_ORIGINAL_RESTORING"
              ? "The original artwork is archived or restoring. Request restoration, then retry."
            : "Artwork storage is temporarily unavailable. Retry the download.",
        });
      }
      console.error("[ArtworkAccess] Failed to read canonical artwork", { fileRecordId: parsed.data.fileRecordId, organizationId, error });
      return res.status(503).json({ code: "ARTWORK_STORAGE_UNAVAILABLE", message: "Artwork storage is temporarily unavailable. Retry the download." });
    }
  });
}
