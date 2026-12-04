import { beforeEach, describe, expect, jest, test } from "@jest/globals";

let configuredApi = "https://api-dev.printershero.com";
let validConfig = true;
jest.mock("./apiConfig", () => ({
  checkApiConfig: () => ({ isValid: validConfig }),
  getApiUrl: (path: string) => `${configuredApi}${path}`,
}));

import { employeeOAuthReturnTo } from "./chatGptOAuthReturn";

const challenge = `${"Ab9_-".repeat(300)}==`;
const path = `/api/ai/connections/chatgpt/oauth/login?login_challenge=${encodeURIComponent(challenge)}`;

beforeEach(() => { configuredApi = "https://api-dev.printershero.com"; validConfig = true; });

describe("employee post-login OAuth continuation", () => {
  test("routes a long padded relative or absolute handoff to the DEV Railway API", () => {
    expect(employeeOAuthReturnTo(path)).toBe(`https://api-dev.printershero.com${path}`);
    expect(employeeOAuthReturnTo(`https://api-dev.printershero.com${path}`)).toBe(`https://api-dev.printershero.com${path}`);
  });

  test("rejects MAIN, unrelated, malformed and invalid deployment destinations", () => {
    expect(employeeOAuthReturnTo(`https://api.printershero.com${path}`)).toBeNull();
    expect(employeeOAuthReturnTo("https://evil.example/api/ai/connections/chatgpt/oauth/login?login_challenge=abcdefgh")).toBeNull();
    expect(employeeOAuthReturnTo("/dashboard")).toBeNull();
    configuredApi = "https://api.printershero.com";
    expect(employeeOAuthReturnTo(path)).toBeNull();
    configuredApi = "https://api-dev.printershero.com";
    validConfig = false;
    expect(employeeOAuthReturnTo(path)).toBeNull();
  });
});
