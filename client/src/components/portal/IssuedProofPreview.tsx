import { Download, Loader2 } from "lucide-react";
import type { IssuedProofDocument } from "@shared/issuedProofArtwork";
import { AttachmentViewerDialog } from "@/components/AttachmentViewerDialog";
import { Button } from "@/components/ui/button";
import { usePortalDownload } from "@/hooks/usePortalDownload";

export function IssuedProofPreview({ fileUrl, downloadUrl, document }: {
  fileUrl: string;
  downloadUrl: string;
  document: IssuedProofDocument;
}) {
  const { download, downloading } = usePortalDownload();
  const isPdf = document.mimeType === "application/pdf";
  const sameArtwork = document.artwork.some(group => group.side === "Both");
  const views = [
    ...document.artwork.map((group, index) => {
      const side = group.side === "Both" || group.side === "Artwork" ? "Artwork" : group.side + " artwork";
      const label = group.lineLabel ? side + " · " + group.lineLabel
        : document.artwork.length > 1 && side === "Artwork" ? side + " " + (index + 1) : side;
      return { ...group, id: String(group.firstPage), label };
    }),
    { id: "document", label: "Proof document", firstPage: 1 },
  ];

  return (
    <div className="min-w-0 space-y-3" aria-label="Issued proof viewer">
      {sameArtwork && <p className="text-sm text-muted-foreground">Same artwork on both sides</p>}
      {document.artwork.length === 0 && (
        <p className="text-sm text-muted-foreground">
          A separate artwork view is unavailable because this proof was issued without dedicated artwork pages.
        </p>
      )}
      <div className="flex h-[min(78dvh,880px)] min-h-[420px] flex-col overflow-hidden rounded-md border sm:min-h-[500px]">
        <AttachmentViewerDialog
          key={fileUrl}
          attachment={{ id: document.filename, fileName: document.filename, mimeType: document.mimeType, originalUrl: fileUrl }}
          pdfViews={isPdf ? views : undefined}
          hideFileActions
          inline
          open
          onOpenChange={() => {}}
        />
      </div>
      <Button variant="outline" disabled={downloading} onClick={() => void download(downloadUrl, document.filename)}>
        {downloading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
        Download Proof File
      </Button>
    </div>
  );
}
