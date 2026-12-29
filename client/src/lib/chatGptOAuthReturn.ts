import { parseChatGptOAuthContinuation } from "@shared/chatGptOAuthHandoff";
import { DEVELOPMENT_API_ORIGIN, expectedApiOriginForWebHost } from "@shared/deploymentOrigins";
import { checkApiConfig, getApiUrl } from "./apiConfig";

/** Return only to a known PH OAuth operation on this web deployment's canonical API. */
export function employeeOAuthReturnTo(value: string | null): string | null {
  if (typeof window === "undefined" || !checkApiConfig().isValid) return null;
  try {
    const apiOrigin = new URL(getApiUrl("/"), window.location.origin).origin;
    if (apiOrigin !== (expectedApiOriginForWebHost(window.location.hostname) ?? DEVELOPMENT_API_ORIGIN)) return null;
    return parseChatGptOAuthContinuation(value, apiOrigin)?.href ?? null;
  } catch { return null; }
}
