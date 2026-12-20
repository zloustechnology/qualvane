import type { z } from "zod";

export interface GenerateRequest<S extends z.ZodType> {
  /** Short label used for cost reporting, e.g. "requirement_review". */
  purpose: string;
  system: string;
  /** User message. Wrap any untrusted content (app output, tickets, specs) in <data> blocks. */
  prompt: string;
  schema: S;
  maxTokens?: number;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  orgId?: string | null;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface GenerateResult<T> {
  output: T;
  model: string;
  usage: Usage;
}

/** Every LLM call in the product goes through this interface. */
export interface LLM {
  readonly name: string;
  generate<S extends z.ZodType>(req: GenerateRequest<S>): Promise<GenerateResult<z.infer<S>>>;
}

export class LLMRefusalError extends Error {}
export class LLMOutputError extends Error {}
