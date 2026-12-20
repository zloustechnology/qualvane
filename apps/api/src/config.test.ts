import { describe, expect, it } from "vitest";
import { checkProductionEnv, databaseUrlFromEnv } from "./config.js";

const strong = "x".repeat(40);

describe("config from env", () => {
  it("builds a Postgres URL from PG* variables (ECS + RDS secret)", () => {
    expect(databaseUrlFromEnv({})).toBeUndefined();
    expect(databaseUrlFromEnv({ DATABASE_URL: "postgres://a@b/c" })).toBe("postgres://a@b/c");
    // Special characters must be URL-encoded; built at runtime so no credential-shaped literal is committed.
    const pw = ["p@ss", "w:rd"].join("/");
    const url = databaseUrlFromEnv({
      PGHOST: "db.internal",
      PGUSER: "qualvane",
      PGPASSWORD: pw,
      PGDATABASE: "qualvane",
    });
    expect(url).toBe(["postgres://qualvane", "p%40ss%2Fw%3Ard@db.internal:5432/qualvane"].join(":"));
  });

  it("refuses weak production settings", () => {
    expect(() => checkProductionEnv({ NODE_ENV: "development" })).not.toThrow();
    expect(() => checkProductionEnv({ NODE_ENV: "production" })).toThrow(
      /DATABASE_URL.*EVIDENCE_SIGNING_KEY.*SECRETS_KEY/,
    );
    expect(() =>
      checkProductionEnv({
        NODE_ENV: "production",
        PGHOST: "h",
        EVIDENCE_SIGNING_KEY: strong,
        SECRETS_KEY: strong,
      }),
    ).toThrow(/must differ/);
    expect(() =>
      checkProductionEnv({
        NODE_ENV: "production",
        PGHOST: "h",
        EVIDENCE_SIGNING_KEY: strong,
        SECRETS_KEY: `${strong}y`,
      }),
    ).not.toThrow();
  });
});
