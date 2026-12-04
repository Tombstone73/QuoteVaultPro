import { describe, expect, it } from "@jest/globals";
import cors from "cors";
import express from "express";
import request from "supertest";
import { API_CORS_ALLOWED_HEADERS } from "../lib/apiCorsHeaders";

describe("ChatGPT consent browser preflight", () => {
  const app = express();
  app.use(cors({ origin: ["https://dev.printershero.com"], credentials: true,
    methods: ["GET", "POST", "OPTIONS"], allowedHeaders: API_CORS_ALLOWED_HEADERS }));

  it("permits credentialed consent and revocation CSRF headers from DEV web", async () => {
    for (const header of ["X-Chatgpt-Consent-Csrf", "X-Chatgpt-Revoke-Csrf"]) {
      const response = await request(app).options("/api/ai/connections/chatgpt/oauth/consent")
        .set("Origin", "https://dev.printershero.com")
        .set("Access-Control-Request-Method", "POST")
        .set("Access-Control-Request-Headers", `content-type,${header}`);
      expect(response.status).toBe(204);
      expect(response.headers["access-control-allow-origin"]).toBe("https://dev.printershero.com");
      expect(response.headers["access-control-allow-credentials"]).toBe("true");
      expect(response.headers["access-control-allow-headers"].toLowerCase()).toContain(header.toLowerCase());
    }
  });

  it("does not grant browser access to an unrelated origin", async () => {
    const response = await request(app).options("/api/ai/connections/chatgpt/oauth/consent")
      .set("Origin", "https://evil.example")
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "x-chatgpt-consent-csrf");
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
