/** Ory challenges are opaque IDs. Ory's admin API validates their authenticity. */
export const MAX_ORY_CHALLENGE_LENGTH = 4096;
export const CHATGPT_OAUTH_ROOT = "/api/ai/connections/chatgpt/oauth";
export const CHATGPT_V3_PILOT_ROOT = "/api/ai/connections/chatgpt-v3";

export type ChatGptOAuthOperation = "login" | "consent";

export function isOryChallenge(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 8 || value.length > MAX_ORY_CHALLENGE_LENGTH) return false;
  const match = /^[A-Za-z0-9._~-]+={0,2}$/.exec(value);
  return match?.[0] === value;
}

export function parseChatGptOAuthContinuation(
  value: string | null | undefined,
  apiOrigin: string,
): { operation: ChatGptOAuthOperation; challenge: string; href: string } | null {
  if (!value) return null;
  try {
    const origin = new URL(apiOrigin);
    const localHttp = origin.protocol === "http:" && ["localhost", "127.0.0.1"].includes(origin.hostname);
    if (origin.protocol !== "https:" && !localHttp) return null;
    if (origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password) return null;
    if (!value.startsWith("/") && !/^https?:\/\//i.test(value)) return null;
    // Accept an older relative handoff only for these exact API paths, then send it to the canonical API origin.
    const url = new URL(value, origin);
    if (url.origin !== origin.origin || url.username || url.password || url.hash) return null;
    const paths = apiOrigin === 'https://api-dev.printershero.com'
      ? [CHATGPT_OAUTH_ROOT, `${CHATGPT_V3_PILOT_ROOT}/oauth`] : [CHATGPT_OAUTH_ROOT];
    const operation = paths.some(root => url.pathname === `${root}/login`) ? "login"
      : paths.some(root => url.pathname === `${root}/consent`) ? "consent" : null;
    if (!operation) return null;
    const key = operation === "login" ? "login_challenge" : "consent_challenge";
    if (Array.from(url.searchParams).length !== 1) return null;
    const challenge = url.searchParams.get(key);
    if (!isOryChallenge(challenge)) return null;
    const canonical = new URL(url.pathname, origin);
    canonical.searchParams.set(key, challenge);
    return { operation, challenge, href: canonical.href };
  } catch { return null; }
}
