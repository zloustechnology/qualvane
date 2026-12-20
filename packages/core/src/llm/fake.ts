import type { z } from "zod";
import { type GenerateRequest, type GenerateResult, type LLM, LLMOutputError } from "./types.js";

export type FakeHandler = (req: GenerateRequest<z.ZodType>) => unknown;

/**
 * Deterministic LLM for tests, CI and offline demos. Register a handler per `purpose`.
 * Output is validated against the request schema, exactly like the real gateway.
 */
export class FakeLLM implements LLM {
  readonly name = "fake";
  readonly calls: GenerateRequest<z.ZodType>[] = [];
  private readonly handlers = new Map<string, FakeHandler>();

  on(purpose: string, handler: FakeHandler): this {
    this.handlers.set(purpose, handler);
    return this;
  }

  handles(purpose: string): boolean {
    return this.handlers.has(purpose);
  }

  async generate<S extends z.ZodType>(req: GenerateRequest<S>): Promise<GenerateResult<z.infer<S>>> {
    this.calls.push(req);
    const h = this.handlers.get(req.purpose);
    if (!h) throw new LLMOutputError(`FakeLLM has no handler for purpose "${req.purpose}"`);
    const parsed = req.schema.safeParse(h(req));
    if (!parsed.success) throw new LLMOutputError(`FakeLLM output invalid: ${parsed.error.message}`);
    return { output: parsed.data, model: "fake", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  }
}
