import type { Defect } from "@qualvane/core";
import { describe, expect, it } from "vitest";
import { createFakeTrackers } from "./fakes.js";
import { GitHubIssuesTracker } from "./github.js";
import { adf, adfToText, JiraTracker } from "./jira.js";

const defect: Defect = {
  id: "def_1",
  orgId: "o",
  projectId: "p",
  key: "DEF-1",
  title: "Transfer accepts negative amount",
  status: "new",
  severity: "critical",
  signature: "s",
  stepsToReproduce: ["1. POST /transfers amount=-1"],
  expected: "status 400",
  actual: "status 201",
  evidence: {},
  testCaseIds: [],
  owner: null,
  externalLinks: [],
  occurrences: 1,
  createdAt: "",
  updatedAt: "",
};

describe("GitHub Issues", () => {
  it("creates, comments, closes and reads state", async () => {
    const fake = createFakeTrackers();
    const t = new GitHubIssuesTracker({ owner: "acme", repo: "app", token: "ghp_x" }, fake.fetch);
    const ref = await t.createIssue(defect, "https://qv.example");
    expect(ref.key).toBe("#1");
    expect(fake.gh.get(1)!.body).toContain("https://qv.example/console/defects/DEF-1");
    expect(await t.fetchState(ref)).toBe("open");
    await t.pushStatus(ref, "closed", "Verified by re-run");
    expect(fake.gh.get(1)!.state).toBe("closed");
    expect(fake.gh.get(1)!.comments).toEqual(["Verified by re-run"]);
    expect(await t.fetchState(ref)).toBe("done");
    await t.pushStatus(ref, "reopened");
    expect(fake.gh.get(1)!.state).toBe("open");
  });
});

describe("Jira", () => {
  const cfg = {
    baseUrl: "https://acme.atlassian.net",
    email: "qa@acme.test",
    apiToken: "t",
    projectKey: "PAY",
  };
  it("creates bugs and moves them by status category", async () => {
    const fake = createFakeTrackers();
    const t = new JiraTracker(cfg, fake.fetch);
    const ref = await t.createIssue(defect);
    expect(ref).toEqual({ system: "jira", key: "PAY-101", url: "https://acme.atlassian.net/browse/PAY-101" });
    expect(fake.jira.get("PAY-101")!.type).toBe("Bug");
    await t.pushStatus(ref, "verified");
    expect(await t.fetchState(ref)).toBe("done");
    await t.pushStatus(ref, "reopened", "Failing again");
    expect(await t.fetchState(ref)).toBe("open");
  });
  it("imports stories and converts ADF", async () => {
    const fake = createFakeTrackers();
    const stories = await new JiraTracker(cfg, fake.fetch).searchStories("project = PAY");
    expect(stories[0]).toMatchObject({
      key: "PAY-1",
      description: "Schedule transfers for later. Should be easy.",
    });
    expect(stories[1]!.description).toBe("");
    expect(adfToText(adf("a\nb"))).toBe("a\nb\n");
  });
});
