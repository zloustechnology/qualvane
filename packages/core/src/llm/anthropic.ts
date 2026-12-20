import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import {
  type GenerateRequest,
  type GenerateResult,
  type LLM,
  LLMOutputError,
  LLMRefusalError,
} from "./types.js";

export const DEFAULT_MODEL = "claude-opus-5-5";

/** USD per million tokens. Keep in sync with https://platform.claude.com/docs pricing. */
const PRICES: Record<string, { in: number; out: number }> = {
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-fable-5-2": { in: 8, out: 40 },
};

export function priceFor(model: string, inputTokens: number, outputTokens: number): number {
  const p = PRICES[model] ?? PRICES[DEFAULT_MODEL]!;
  return (inputTokens * p.in + outputTokens * p.out) / 1_000_000;
}

export interface AnthropicLLMOptions {
  apiKey?: string;
  model?: string;
}

/**
 * Claude via the Anthropic SDK with structured outputs (zod) and adaptive thinking.
 * Server-side refusal fallbacks are enabled ("default" mode), so a safety decline is retried on a fallback model.
 */
export class AnthropicLLM implements LLM {
  readonly name = "anthropic";
  private readonly client: Anthropic;
  private readonly model: string;

  constructor(opts: AnthropicLLMOptions = {}) {
    this.client = new Anthropic(opts.apiKey ? { apiKey: opts.apiKey } : {});
    this.model = opts.model ?? DEFAULT_MODEL;
  }

  async generate<S extends z.ZodType>(req: GenerateRequest<S>): Promise<GenerateResult<z.infer<S>>> {
    const res = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: req.maxTokens ?? 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      system: req.system,
      messages: [{ role: "user", content: req.prompt }],
      output_config: { effort: req.effort ?? "medium", format: betaZodOutputFormat(req.schema) },
    });
    if (res.stop_reason === "refusal") {
      throw new LLMRefusalError(`model declined (${res.stop_details?.category ?? "unknown"})`);
    }
    if (res.stop_reason === "max_tokens") throw new LLMOutputError("output truncated at max_tokens");
    const output = res.parsed_output;
    if (output == null) throw new LLMOutputError("model output did not match schema");
    const inputTokens = res.usage.input_tokens;
    const outputTokens = res.usage.output_tokens;
    return {
      output: output as z.infer<S>,
      model: res.model,
      usage: { inputTokens, outputTokens, costUsd: priceFor(res.model, inputTokens, outputTokens) },
    };
  }
}
