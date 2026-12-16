import { z } from "zod";

const artworkPageGroup = z.object({
  side: z.enum(["Artwork", "Front", "Back", "Both"]),
  firstPage: z.number().int().min(2),
  pageCount: z.number().int().positive(),
  lineLabel: z.string().optional(),
});

export type IssuedProofArtwork = z.infer<typeof artworkPageGroup>;

export type IssuedProofDocument = { filename: string; mimeType: string | null; artwork: IssuedProofArtwork[] };
export type IssuedProofLineItem = { lineItemId: string; productName: string | null; orderedSize: string | null; quantity: number | null };

const marker = "PH proof artwork pages v1: ";

// This manifest indexes pages in the released artifact. It never references
// live line artwork or authorizes access to another file.
export function describeIssuedProofArtwork(groups: IssuedProofArtwork[]): string {
  return groups.length ? "\n" + marker + JSON.stringify(groups) : "";
}

export function readIssuedProofArtwork(description: string | null): IssuedProofArtwork[] {
  const entry = description?.split("\n").find(line => line.startsWith(marker));
  if (!entry) return [];
  try {
    return z.array(artworkPageGroup).parse(JSON.parse(entry.slice(marker.length)));
  } catch {
    return [];
  }
}
