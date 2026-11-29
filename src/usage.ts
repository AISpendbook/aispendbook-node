/**
 * Provider usage objects -> ingest token fields (same mapping as the Python SDK).
 *
 * - OpenAI reports prompt/input tokens INCLUDING cached tokens: input = prompt - cached.
 * - Anthropic `input_tokens` are already uncached; cache writes come from
 *   `cache_creation_input_tokens` (1 hour TTL subset from `cache_creation.ephemeral_1h_input_tokens`).
 * - Gemini `promptTokenCount` INCLUDES cached tokens: input = prompt - cached + toolUsePrompt;
 *   thinking tokens are billed as output: output = candidates + thoughts.
 */

import { emptyUsage, type Usage } from "./types.js";

type Obj = Record<string, unknown> | null | undefined;

export function n(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function obj(value: unknown): Obj {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function put(out: Usage, key: string, value: unknown): void {
  const v = n(value);
  if (v) out.otherTokens[key] = v;
}

export function openaiChatUsage(usage: unknown): Usage {
  const out = emptyUsage();
  const u = obj(usage);
  if (!u) return out;
  const prompt = n(u.prompt_tokens);
  const pd = obj(u.prompt_tokens_details);
  const cached = Math.min(n(pd?.cached_tokens), prompt);
  out.inputTokens = prompt - cached;
  out.cacheReadTokens = cached;
  out.outputTokens = n(u.completion_tokens);
  if (pd) {
    put(out, "input_audio_tokens", pd.audio_tokens);
    put(out, "input_image_tokens", pd.image_tokens);
    put(out, "cache_write_tokens", pd.cache_write_tokens);
  }
  const cd = obj(u.completion_tokens_details);
  if (cd) {
    put(out, "reasoning_tokens", cd.reasoning_tokens);
    put(out, "output_audio_tokens", cd.audio_tokens);
    put(out, "accepted_prediction_tokens", cd.accepted_prediction_tokens);
    put(out, "rejected_prediction_tokens", cd.rejected_prediction_tokens);
  }
  return out;
}

export function openaiResponsesUsage(usage: unknown): Usage {
  const out = emptyUsage();
  const u = obj(usage);
  if (!u) return out;
  const total = n(u.input_tokens);
  const id = obj(u.input_tokens_details);
  const cached = Math.min(n(id?.cached_tokens), total);
  out.inputTokens = total - cached;
  out.cacheReadTokens = cached;
  out.outputTokens = n(u.output_tokens);
  if (id) put(out, "cache_write_tokens", id.cache_write_tokens);
  const od = obj(u.output_tokens_details);
  if (od) put(out, "reasoning_tokens", od.reasoning_tokens);
  return out;
}

export function anthropicUsage(usage: unknown): Usage {
  const out = emptyUsage();
  const u = obj(usage);
  if (!u) return out;
  out.inputTokens = n(u.input_tokens);
  out.outputTokens = n(u.output_tokens);
  out.cacheReadTokens = n(u.cache_read_input_tokens);
  out.cacheWriteTokens = n(u.cache_creation_input_tokens);
  const breakdown = obj(u.cache_creation);
  if (breakdown) {
    const w1h = n(breakdown.ephemeral_1h_input_tokens);
    const w5m = n(breakdown.ephemeral_5m_input_tokens);
    out.cacheWrite1hTokens = w1h;
    out.cacheWriteTokens = Math.max(out.cacheWriteTokens, w1h + w5m);
  }
  const details = obj(u.output_tokens_details);
  if (details) put(out, "thinking_tokens", details.thinking_tokens);
  return out;
}

/** Accepts the `@google/genai` camelCase `usageMetadata` (snake_case also read). */
export function geminiUsage(metadata: unknown): Usage {
  const out = emptyUsage();
  const m = obj(metadata);
  if (!m) return out;
  const pick = (camel: string, snake: string) => n(m[camel] ?? m[snake]);
  const prompt = pick("promptTokenCount", "prompt_token_count");
  const cached = Math.min(pick("cachedContentTokenCount", "cached_content_token_count"), prompt);
  const toolUse = pick("toolUsePromptTokenCount", "tool_use_prompt_token_count");
  const thoughts = pick("thoughtsTokenCount", "thoughts_token_count");
  out.inputTokens = prompt - cached + toolUse;
  out.cacheReadTokens = cached;
  out.outputTokens = pick("candidatesTokenCount", "candidates_token_count") + thoughts;
  put(out, "thinking_tokens", thoughts);
  put(out, "tool_use_prompt_tokens", toolUse);
  return out;
}
