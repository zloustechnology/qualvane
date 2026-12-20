import { describe, expect, it } from "vitest";
import { allowRequestInSafeMode, checkReadOnly, isSignInPath, uiStepWriteReason } from "./safety.js";

describe("safe mode", () => {
  it("lets reads and sign-in through and blocks writes", () => {
    expect(allowRequestInSafeMode("GET", "https://x.supabase.co/rest/v1/listings?select=*")).toBe(true);
    expect(allowRequestInSafeMode("POST", "https://x.supabase.co/auth/v1/token?grant_type=password")).toBe(
      true,
    );
    expect(allowRequestInSafeMode("POST", "http://localhost:8081/api/login")).toBe(true);
    expect(
      allowRequestInSafeMode(
        "POST",
        "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=abc",
      ),
    ).toBe(true);
    expect(allowRequestInSafeMode("POST", "https://x.supabase.co/rest/v1/listings")).toBe(false);
    expect(allowRequestInSafeMode("PATCH", "https://x.supabase.co/rest/v1/listings?id=eq.1")).toBe(false);
    expect(allowRequestInSafeMode("DELETE", "https://x.supabase.co/rest/v1/listings?id=eq.1")).toBe(false);
    expect(allowRequestInSafeMode("POST", "https://x.supabase.co/auth/v1/signup")).toBe(false);
    expect(allowRequestInSafeMode("PUT", "https://x.supabase.co/auth/v1/user")).toBe(false);
    expect(allowRequestInSafeMode("POST", "https://x.supabase.co/rest/v1/rpc/create_offer")).toBe(false);
    expect(isSignInPath("/app/login")).toBe(true);
    expect(isSignInPath("/auth/register")).toBe(false);
  });

  it("screens tests that would change data", () => {
    expect(
      checkReadOnly({
        kind: "ui",
        steps: [
          { action: "goto", value: "/login" },
          { action: "fill", label: "Email", value: "a@b.c" },
          { action: "fill", label: "Password", value: "x" },
          { action: "click", role: "button", name: "Sign in" },
          { action: "click", role: "link", name: "Listings" },
          { action: "expectVisible", role: "heading", name: "Listings" },
        ],
      }).readOnly,
    ).toBe(true);
    const ui = checkReadOnly({
      kind: "ui",
      steps: [{ action: "click", role: "button", name: "Delete listing" }],
    });
    expect(ui.readOnly).toBe(false);
    expect(ui.reasons[0]).toContain("Delete listing");
    expect(uiStepWriteReason({ action: "click", role: "button", name: "Save changes" })).toMatch(
      /changes data/,
    );
    expect(uiStepWriteReason({ action: "click", role: "button", name: "Log in" })).toBeNull();

    const api = (method: "GET" | "POST" | "DELETE", path: string) =>
      checkReadOnly({
        kind: "api",
        steps: [
          {
            name: "s",
            method,
            path,
            headers: {},
            query: {},
            expect: { status: 200, bodyEquals: {} },
            capture: {},
          },
        ],
      });
    expect(api("GET", "/accounts").readOnly).toBe(true);
    expect(api("POST", "/auth/token").readOnly).toBe(true);
    expect(api("POST", "/transfers").readOnly).toBe(false);
    expect(api("DELETE", "/accounts/1").reasons).toEqual(["DELETE /accounts/1 changes data"]);
  });
});
