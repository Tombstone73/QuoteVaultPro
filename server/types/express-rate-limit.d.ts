declare module "express-rate-limit" {
  import type { Request, RequestHandler } from "express";

  type RateLimitOptions = {
    windowMs: number;
    max: number;
    standardHeaders?: boolean;
    legacyHeaders?: boolean;
    keyGenerator?: (req: Request) => string;
    message?: unknown;
    store?: MemoryStore;
  };

  export function ipKeyGenerator(ip: string): string;
  export class MemoryStore {
    increment(key:string): Promise<{totalHits:number;resetTime:Date}>;
  }

  const rateLimit: (options: RateLimitOptions) => RequestHandler;
  export default rateLimit;
}
