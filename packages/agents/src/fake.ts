import { FakeLLM, type Requirement } from "@qualvane/core";
import { heuristicReview, REQUIREMENT_REVIEW_PURPOSE } from "./requirements.js";

/**
 * A FakeLLM pre-wired with deterministic implementations of each agent, so the whole product runs
 * offline (demo, CI, local dev without an API key).
 */
export function createOfflineLLM(): FakeLLM {
  return new FakeLLM().on(REQUIREMENT_REVIEW_PURPOSE, (req) => {
    const grab = (label: string) => {
      const m = new RegExp(`<data label="${label}">\\n([\\s\\S]*?)\\n</data>`).exec(req.prompt);
      return m?.[1] ?? "";
    };
    const r: Pick<Requirement, "title" | "description" | "acceptanceCriteria"> = {
      title: grab("title"),
      description: grab("description").replace(/^\(empty\)$/, ""),
      acceptanceCriteria: grab("acceptance_criteria").replace(/^\(none\)$/, "") || null,
    };
    const facts = grab("code_facts");
    return heuristicReview(r, facts ? facts.split("\n") : []);
  });
}
