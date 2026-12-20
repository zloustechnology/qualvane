import { createOfflineLLM } from "@qualvane/agents";
import { BRAND } from "@qualvane/core";
import { Platform } from "@qualvane/platform";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";

let platform: Platform;

beforeAll(async () => {
  platform = await Platform.create({ evidenceSigningKey: "k", llm: createOfflineLLM() });
});
afterAll(async () => {
  await platform.close();
});

describe("public site and health", () => {
  it("serves the same landing page on every host, with security headers", async () => {
    const app = createApp(platform, { publicUrl: "https://qualvane.com" });
    for (const host of ["qualvane.com", "qualvane.ai", "www.qualvane.ai"]) {
      const res = await app.request("https://x/", { headers: { host } });
      expect(res.status).toBe(200);
      const page = await res.text();
      expect(page).toContain(BRAND.tagline);
      expect(page).toContain("Works with or without Jira");
      expect(page).toContain('<link rel="canonical" href="https://qualvane.com">');
      expect(page).not.toContain("mailto:"); // no contact address configured
      expect(page.match(/href="\/console\/login"/g)?.length).toBe(1); // one sign-in button, in the header
      expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
      expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
    const withContact = createApp(platform, { contactEmail: "founders@example.com" });
    expect(await (await withContact.request("/")).text()).toContain("mailto:founders@example.com");
    expect(await (await app.request("/robots.txt")).text()).toContain("Disallow: /console");
  });

  it("reports liveness and readiness", async () => {
    const app = createApp(platform);
    expect((await app.request("/health")).status).toBe(200);
    expect(await (await app.request("/ready")).json()).toEqual({ ok: true });
  });
});
