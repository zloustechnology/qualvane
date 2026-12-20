import { AnthropicLLM } from "./anthropic.js";
import { FakeLLM } from "./fake.js";
import type { LLM } from "./types.js";

export * from "./anthropic.js";
export * from "./fake.js";
export * from "./gateway.js";
export * from "./types.js";

/** Real Claude when ANTHROPIC_API_KEY is set, otherwise the given fake (or an empty FakeLLM). */
export function llmFromEnv(fallback?: LLM): LLM {
  if (process.env.ANTHROPIC_API_KEY) {
    return new AnthropicLLM({ model: process.env.QUALVANE_MODEL || undefined });
  }
  return fallback ?? new FakeLLM();
}
