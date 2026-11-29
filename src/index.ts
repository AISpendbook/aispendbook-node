/**
 * AI Spendbook tracking SDK for Node.js.
 *
 *   import { init, wrapOpenAI, withContext } from "aispendbook";
 *   init({ apiKey: process.env.SPENDBOOK_API_KEY, endpoint: process.env.SPENDBOOK_ENDPOINT });
 *   const openai = wrapOpenAI(new OpenAI());
 *   await withContext({ customerId: "company_456", feature: "diet_generation" }, () =>
 *     openai.chat.completions.create({ model: "gpt-4.1-mini", messages }));
 */

export { SpendbookClient, flush, getClient, init, record, shutdown } from "./client.js";
export type { RecordInput, SpendbookClientDeps } from "./client.js";
export { DEFAULTS, ENV_API_KEY, ENV_DISABLED, ENV_ENDPOINT, INGEST_PATH, MAX_EVENTS_PER_REQUEST, resolveConfig } from "./config.js";
export type { FetchLike, Logger, ResolvedConfig, SpendbookOptions } from "./config.js";
export { getContext, withContext } from "./context.js";
export type { Attribution } from "./context.js";
export { HttpTransport } from "./transport.js";
export type { Transport, TransportStats } from "./transport.js";
export type { EventStatus, IngestEvent, MetaValue, Usage } from "./types.js";
export { anthropicUsage, geminiUsage, openaiChatUsage, openaiResponsesUsage } from "./usage.js";
export { SDK_NAME, SDK_VERSION } from "./version.js";
export { providerFromModel, spendbookMiddleware, vercelUsage } from "./vercel.js";
export type { SpendbookLanguageModelMiddleware, SpendbookMiddlewareOptions } from "./vercel.js";
export { detectAnthropicProvider, wrapAnthropic } from "./wrappers/anthropic.js";
export { detectGoogleProvider, wrapGoogleGenAI } from "./wrappers/google.js";
export { detectOpenAIProvider, wrapOpenAI } from "./wrappers/openai.js";
export type { WrapOptions } from "./wrappers/span.js";
