import { expect, it } from "vitest";
import { SecretBox } from "./secrets.js";

it("seals and opens, and rejects tampering", () => {
  const box = new SecretBox("k1");
  const s = box.seal("ghp_secret");
  expect(s).not.toContain("ghp_secret");
  expect(box.open(s)).toBe("ghp_secret");
  expect(() => new SecretBox("k2").open(s)).toThrow();
  const parts = s.split(".");
  parts[3] = `${parts[3]!.startsWith("A") ? "B" : "A"}${parts[3]!.slice(1)}`;
  expect(() => box.open(parts.join("."))).toThrow();
});
