export interface Pbv2PricingExcerpt {
  path: string;
  startLine: number;
  endLine: number;
  digest: string;
  excerpt: string;
}
export function buildPbv2PricingReference(root?: string): Record<"matrix" | "preview", Pbv2PricingExcerpt[]>;
