# aispendbook (Node.js SDK)

Attribute OpenAI, Anthropic and Google Gemini token usage to your customers, features and
environments, and send it to AI Spendbook. Works with the Vercel AI SDK too.

The SDK never sits in your request path: events go into an in-memory queue and are sent in the
background in batches.

## Install

```bash
npm install aispendbook
```

Published on npm as [`aispendbook`](https://www.npmjs.com/package/aispendbook). Source: [AISpendbook/aispendbook-node](https://github.com/AISpendbook/aispendbook-node).

Node 18 or newer. ESM and CommonJS builds with TypeScript types are included. The provider SDKs
(`openai`, `@anthropic-ai/sdk`, `@google/genai`, `ai`) are optional peer dependencies: install the
ones you use.

## Set up

Create an ingestion key in AI Spendbook (Settings, Ingestion keys), then:

```bash
export SPENDBOOK_API_KEY=afk_...
export SPENDBOOK_ENDPOINT=https://<your AI Spendbook API URL>
```

```ts
import { init } from "aispendbook";

init(); // reads SPENDBOOK_API_KEY / SPENDBOOK_ENDPOINT, or pass { apiKey, endpoint }
```

`SPENDBOOK_DISABLED=1` (or `init({ enabled: false })`) turns the SDK into a no-op. Without a key
or endpoint it is also a no-op and logs one warning through the `logger` option.

## Wrap your clients

```ts
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { wrapAnthropic, wrapGoogleGenAI, wrapOpenAI, withContext } from "aispendbook";

const openai = wrapOpenAI(new OpenAI());
const anthropic = wrapAnthropic(new Anthropic());
const gemini = wrapGoogleGenAI(new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }));

await withContext({ customerId: "company_456", feature: "diet_generation", environment: "prod" }, async () => {
  await openai.chat.completions.create({ model: "gpt-4.1-mini", messages });
  await anthropic.messages.create({ model: "claude-sonnet-4-5", max_tokens: 512, messages });
  await gemini.models.generateContent({ model: "gemini-2.5-flash", contents: "Hello" });
});
```

Wrapped calls return exactly what the original client returns (including `.withResponse()` and
stream objects). What is recorded:

| Client | Methods | Provider reported |
| --- | --- | --- |
| `OpenAI` | `chat.completions.create`, `responses.create` (streamed or not) | `openai` |
| `AzureOpenAI` | same | `azure_openai` |
| `Anthropic` | `messages.create` (streamed or not), `messages.stream` | `anthropic` |
| `AnthropicBedrock` / `AnthropicVertex` | same | `bedrock` / `vertex` |
| `GoogleGenAI` | `models.generateContent`, `models.generateContentStream` | `google` (`vertex` with `vertexai: true`) |

Override the provider with `wrapOpenAI(client, { provider: "my_gateway" })`.

`withContext` uses `AsyncLocalStorage`, so attribution follows the async call chain and never leaks
between concurrent requests. Nested contexts merge (inner values win, `metadata` objects merge).
Fields: `customerId`, `userId`, `feature`, `category`, `workloadType`, `projectId`,
`organizationRef`, `traceId`, `sessionId`, `runId`, `environment`, `metadata`.

## Vercel AI SDK

```ts
import { openai } from "@ai-sdk/openai";
import { generateText, wrapLanguageModel } from "ai";
import { spendbookMiddleware, withContext } from "aispendbook";

const model = wrapLanguageModel({ model: openai("gpt-4.1-mini"), middleware: spendbookMiddleware() });

await withContext({ customerId: "company_456", feature: "chat" }, () => generateText({ model, prompt: "Hi" }));
```

The middleware reads `usage` from `generateText` results and from the stream's `finish` part.

## Record anything else

```ts
import { record } from "aispendbook";

record({
  provider: "mistral",
  model: "mistral-large-latest",
  inputTokens: 1200, // uncached input
  outputTokens: 300,
  cacheReadTokens: 0,
  latencyMs: 840,
  attribution: { customerId: "company_456", feature: "search" },
});
```

## Service classes and serving pools

If you serve models on your own fleet and share it between kinds of traffic, tag each request with
where it ran and what it was. AI Spendbook's class economics splits the fleet's cost by these fields.

```ts
await withContext(
  {
    customerId: "company_456",
    serviceClass: "subscriber", // free, subscriber, api, dedicated, internal, or your own
    planId: "pro_monthly", // the customer's plan when the request was made
    priority: 10, // -1000 to 1000, higher runs first
    preemptible: false, // may this request be preempted?
    poolId: "pool-a100", // the serving pool (the deployment's pool id on the Infrastructure page)
    adapterId: "lora-acme", // LoRA adapter or tenant fine-tune
    contractId: "ded-7", // dedicated-capacity contract
    batchDeadline: new Date("2026-12-19T06:00:00Z"), // latest completion time of deferrable work
  },
  () => openai.chat.completions.create({ model: "llama-3.1-8b", messages }),
);
```

| Field | Type | Sent as | Limit |
| --- | --- | --- | --- |
| `serviceClass` | string | `service_class` | 64 characters, trimmed and lower-cased |
| `planId`, `poolId`, `adapterId`, `contractId` | string | `plan_id`, `pool_id`, `adapter_id`, `contract_id` | 200 characters |
| `priority` | whole number | `priority` | -1000 to 1000 |
| `preemptible` | boolean | `preemptible` | |
| `batchDeadline` | `Date`, or an ISO 8601 string with a timezone | `batch_deadline` (UTC) | |

The fields work everywhere attribution does: `withContext`, a wrapped client, the Vercel middleware
and `record({ attribution })`. Nested contexts merge, inner values win, and numbers, booleans and dates
stay typed. A value the API would refuse (a priority out of range, a deadline without a timezone, a
string over its limit) is left out of the event, so the usage is still recorded.

## Delivery

- Events are queued in memory and sent to `POST {endpoint}/api/v1/ingest/batch` when
  `maxBatchSize` events are queued (default 100, max 500) or `flushIntervalMs` after the first
  queued event (default 2000). The timer does not keep your process alive.
- 429, 5xx and network errors are retried with exponential backoff and jitter, honouring
  `Retry-After`, for up to `maxRetryDurationMs` (default 60000). Every event keeps its `event_id`,
  so the API deduplicates retries.
- When the queue holds `maxQueueSize` events (default 10000), new events are dropped and counted
  in `getClient()?.stats.dropped`.
- Queued events are flushed on `beforeExit`. For serverless functions and on `SIGTERM`, call
  `await flush()` or `await shutdown()` yourself before the process ends.

## Token mapping

`input_tokens` are uncached input tokens.

- OpenAI: input = `prompt_tokens - cached_tokens`; reasoning tokens are part of output and also
  listed in `other_tokens`.
- Anthropic: `input_tokens` as reported; cache writes from `cache_creation_input_tokens`, with the
  1 hour TTL share from `cache_creation.ephemeral_1h_input_tokens`.
- Gemini: input = `promptTokenCount - cachedContentTokenCount + toolUsePromptTokenCount`; output
  includes `thoughtsTokenCount`.

## Limits

- Streamed OpenAI chat completions only include usage when you pass
  `stream_options: { include_usage: true }`. Without it the event is recorded with zero tokens and
  `metadata.usage_missing = true`.
- Only the methods in the table are wrapped. Embeddings, images, audio, batch and realtime calls,
  and Gemini `chats`, are not recorded automatically: use `record()`.
- Vercel AI SDK 5 reports `inputTokens` including cached tokens for most providers but not for
  Anthropic; the middleware subtracts cached tokens except for Anthropic. AI SDK 6 structured usage
  is read directly.
- Token counts are what the provider returned. AI Spendbook prices them as estimates; billed cost
  comes from provider billing connectors.

## Licence

MIT
