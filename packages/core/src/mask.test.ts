import { describe, expect, it } from "vitest";
import { luhn, mask, maskText } from "./mask.js";

describe("mask", () => {
  it("redacts emails, bearer tokens, keys and jwts", () => {
    const s = maskText(
      "mail jane.doe@bank.com Authorization: Bearer abc.def-123 key sk-ant-abcdefghijklmnopqrstuvwx jwt eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl", // qualvane:allow-secret (fake test value)
    );
    expect(s).not.toContain("jane.doe");
    expect(s).toContain("Bearer [REDACTED]");
    expect(s).toContain("[REDACTED_KEY]");
    expect(s).toContain("[REDACTED_JWT]");
  });

  it("redacts Luhn-valid card numbers but keeps other long numbers", () => {
    expect(luhn("4111111111111111")).toBe(true);
    expect(maskText("card 4111 1111 1111 1111")).toBe("card [PAN ****1111]");
    expect(maskText("order 1234567890123")).toBe("order 1234567890123");
  });

  it("redacts IBANs", () => {
    expect(maskText("to DE89 3704 0044 0532 0130 00")).toBe("to DE89[IBAN]");
  });

  it("deep-masks objects and sensitive keys", () => {
    const out = mask({ user: { email: "a@b.co", password: "hunter2" }, list: ["x@y.io"] });
    expect(out).toEqual({ user: { email: "[EMAIL]", password: "[REDACTED]" }, list: ["[EMAIL]"] });
  });
});
