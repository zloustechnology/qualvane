import { describe, expect, it } from "vitest";
import { heuristicReview } from "./requirements.js";

describe("offline requirement review", () => {
  it("keeps the author's role and benefit in the rewrite", () => {
    const r = heuristicReview({
      title: "As a buyer I can save a listing to my favourites",
      description: "So that I can compare homes later. It should be quick.",
      acceptanceCriteria: null,
    });
    expect(r.proposedDescription).toMatch(
      /^As a buyer, I want to save a listing to my favourites so that I can compare homes later\./,
    );
    expect(r.acceptanceCriteria[0]!.given[0]).toBe("a buyer who is signed in");
    expect(r.proposedDescription).not.toMatch(/customer|account owner/);
  });

  it("scores a rewrite with blanks below one without, and says what to fill in", () => {
    const first = heuristicReview({ title: "Save search", description: "Easy.", acceptanceCriteria: null });
    const applied = heuristicReview({
      title: "Save search",
      description: first.proposedDescription,
      acceptanceCriteria:
        "Scenario: x\n  Given a user who is signed in\n  When they save a search\n  Then it is listed",
    });
    expect(applied.score).toBeGreaterThan(first.score);
    const blank = applied.findings.find((f) => f.problem.includes("[business benefit]"));
    expect(blank?.severity).toBe("high");

    const filled = heuristicReview({
      title: "Save search",
      description: first.proposedDescription.replace("[business benefit]", "I get alerts for new homes"),
      acceptanceCriteria:
        "Scenario: x\n  Given a user who is signed in\n  When they save a search\n  Then it is listed",
    });
    expect(filled.score).toBeGreaterThan(applied.score);
    expect(filled.findings.some((f) => f.problem.includes("blank"))).toBe(false);
  });
});
