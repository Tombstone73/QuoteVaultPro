import { describe, expect, it } from "@jest/globals";
import { CHATGPT_OAUTH_ROOT, CHATGPT_V3_PILOT_ROOT, isOryChallenge, MAX_ORY_CHALLENGE_LENGTH, parseChatGptOAuthContinuation } from "@shared/chatGptOAuthHandoff";

const api = "https://api-dev.printershero.com";
const longChallenge = `${"Ab9_-".repeat(320)}==`;

describe("Ory OAuth handoff validation", () => {
  it("accepts a bounded long padded opaque challenge for either operation", () => {
    expect(isOryChallenge(longChallenge)).toBe(true);
    expect(isOryChallenge("opaque.id~part==")).toBe(true);
    for (const operation of ["login", "consent"] as const) {
      const key = `${operation}_challenge`;
      const relative = `${CHATGPT_OAUTH_ROOT}/${operation}?${key}=${encodeURIComponent(longChallenge)}`;
      expect(parseChatGptOAuthContinuation(relative, api)).toEqual({ operation, challenge: longChallenge, href: `${api}${relative}` });
      expect(parseChatGptOAuthContinuation(`${api}${relative}`, api)?.href).toBe(`${api}${relative}`);
    }
  });

  it("rejects malformed, excessive, duplicate, cross-environment and open-redirect inputs", () => {
    expect(isOryChallenge("a".repeat(MAX_ORY_CHALLENGE_LENGTH + 1))).toBe(false);
    for (const value of [
      `${CHATGPT_OAUTH_ROOT}/login?login_challenge=bad%0A`,
      `${CHATGPT_OAUTH_ROOT}/login?login_challenge=abc+defghi`,
      `${CHATGPT_OAUTH_ROOT}/login?login_challenge=abcdefghi===`,
      `${CHATGPT_OAUTH_ROOT}/login?login_challenge=${"a".repeat(MAX_ORY_CHALLENGE_LENGTH + 1)}`,
      `${CHATGPT_OAUTH_ROOT}/login?login_challenge=abcdefgh&login_challenge=ijklmnop`,
      `${CHATGPT_OAUTH_ROOT}/login?login_challenge=abcdefgh&next=https://evil.example`,
      `${CHATGPT_OAUTH_ROOT}/consent?login_challenge=abcdefgh`,
      `${CHATGPT_OAUTH_ROOT}/status?login_challenge=abcdefgh`,
      `https://api.printershero.com${CHATGPT_OAUTH_ROOT}/login?login_challenge=abcdefgh`,
      `https://evil.example${CHATGPT_OAUTH_ROOT}/login?login_challenge=abcdefgh`,
      `//evil.example${CHATGPT_OAUTH_ROOT}/login?login_challenge=abcdefgh`,
      `${api}${CHATGPT_OAUTH_ROOT}/login?login_challenge=abcdefgh#fragment`,
    ]) expect(parseChatGptOAuthContinuation(value, api)).toBeNull();
  });

  it('keeps the DEV V3 pilot handoff out of MAIN and rejects PROD-to-DEV returns', () => {
    const main = 'https://api.printershero.com';
    const pilot = `${CHATGPT_V3_PILOT_ROOT}/oauth/consent?consent_challenge=abcdefgh`;
    expect(parseChatGptOAuthContinuation(pilot, api)?.href).toBe(api + pilot);
    expect(parseChatGptOAuthContinuation(pilot, main)).toBeNull();
    const production = `${main}${CHATGPT_OAUTH_ROOT}/login?login_challenge=abcdefgh`;
    expect(parseChatGptOAuthContinuation(production, main)?.operation).toBe('login');
    expect(parseChatGptOAuthContinuation(production, api)).toBeNull();
  });
});
