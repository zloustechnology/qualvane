import type { z } from "zod";
import type { Db } from "../db/index.js";
import { newId } from "../ids.js";
import { maskText } from "../mask.js";
import { llmUsage } from "../services/users.js";
import type { GenerateRequest, GenerateResult, LLM } from "./types.js";

/** Thrown before an AI call when the org has used up its monthly AI budget. */
export class BudgetExceededError extends Error {
  constructor(
    readonly budgetUsd: number,
    readonly spentUsd: number,
  ) {
    super(
      `monthly AI budget reached ($${spentUsd.toFixed(2)} of $${budgetUsd.toFixed(2)}); raise it in team settings`,
    );
  }
}

/**
 * Wraps an LLM with masking of the prompt and per-call usage logging.
 * Services receive a ModelGateway, never a raw LLM.
 */
export class ModelGateway {
  constructor(
    readonly llm: LLM,
    private readonly db?: Db,
  ) {}

  get isFake(): boolean {
    return this.llm.name === "fake";
  }

  async generate<S extends z.ZodType>(req: GenerateRequest<S>): Promise<GenerateResult<z.infer<S>>> {
    if (this.db && req.orgId) {
      const { budgetUsd, spentThisMonthUsd } = await llmUsage(this.db, req.orgId);
      if (budgetUsd !== null && spentThisMonthUsd >= budgetUsd) {
        throw new BudgetExceededError(budgetUsd, spentThisMonthUsd);
      }
    }
    const safe = { ...req, prompt: maskText(req.prompt) };
    const res = await this.llm.generate(safe);
    if (this.db) {
      await this.db.query(
        "INSERT INTO llm_calls (id, org_id, purpose, model, input_tokens, output_tokens, cost_usd) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [
          newId("llm"),
          req.orgId ?? null,
          req.purpose,
          res.model,
          res.usage.inputTokens,
          res.usage.outputTokens,
          res.usage.costUsd,
        ],
      );
    }
    return res;
  }
}

/** Wraps untrusted content so prompts keep instructions and data apart. */
export function dataBlock(label: string, content: string): string {
  const safe = content.replaceAll("</data>", "<\\/data>");
  return `<data label="${label}">\n${safe}\n</data>`;
}
