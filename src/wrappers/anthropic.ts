/**
 * Anthropic (`@anthropic-ai/sdk`): `messages.create`, streamed or not. `messages.stream()` calls
 * `create({ stream: true })` on the wrapped resource, so it is recorded through the same path.
 * Provider is `bedrock` for AnthropicBedrock, `vertex` for AnthropicVertex, else `anthropic`.
 */

import { n, anthropicUsage } from "../usage.js";
import { isAsyncIterable, observeResult, observeStream, startSpan, str, wrapPath, type CallSpan, type FinishInput, type StreamObserver, type WrapOptions } from "./span.js";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export function detectAnthropicProvider(client: unknown): string {
  const name = (client as { constructor?: { name?: string } })?.constructor?.name ?? "";
  if (/bedrock/i.test(name)) return "bedrock";
  if (/vertex/i.test(name)) return "vertex";
  return "anthropic";
}

function finishMessage(span: CallSpan, message: Any): void {
  const usage = message?.usage;
  span.finish({
    usage: anthropicUsage(usage),
    model: str(message?.model),
    requestId: str(message?._request_id),
    serviceTier: str(usage?.service_tier),
    metadata: usage ? undefined : { usage_missing: true },
  });
}

/** `message_start` carries input/cache tokens; `message_delta.usage` carries cumulative output. */
class AnthropicStreamObserver implements StreamObserver {
  private model?: string;
  private startUsage: Any | undefined;
  private deltaUsage: Any | undefined;
  constructor(private readonly requestId?: string) {}
  observe(event: Any): void {
    if (event?.type === "message_start") {
      this.model = str(event.message?.model) ?? this.model;
      this.startUsage = event.message?.usage;
    } else if (event?.type === "message_delta" && event.usage) {
      this.deltaUsage = event.usage;
    }
  }
  finish(): FinishInput {
    const usage = anthropicUsage(this.startUsage);
    const d = this.deltaUsage;
    if (d) {
      if (d.output_tokens !== undefined) usage.outputTokens = n(d.output_tokens);
      if (d.input_tokens != null) usage.inputTokens = n(d.input_tokens);
      if (d.cache_read_input_tokens != null) usage.cacheReadTokens = n(d.cache_read_input_tokens);
      if (d.cache_creation_input_tokens != null) usage.cacheWriteTokens = n(d.cache_creation_input_tokens);
      if (usage.cacheWrite1hTokens > usage.cacheWriteTokens) usage.cacheWrite1hTokens = usage.cacheWriteTokens;
    }
    return {
      usage,
      model: this.model,
      requestId: this.requestId,
      serviceTier: str(this.startUsage?.service_tier),
      metadata: this.startUsage ? undefined : { usage_missing: true },
    };
  }
}

/** Return a proxy of an `Anthropic` / `AnthropicBedrock` / `AnthropicVertex` client whose calls are recorded. */
export function wrapAnthropic<T extends object>(client: T, opts: WrapOptions = {}): T {
  const provider = opts.provider ?? detectAnthropicProvider(client);
  const create = (original: (...args: unknown[]) => unknown, thisArg: unknown) =>
    function wrapped(...args: unknown[]): unknown {
      const params = args[0] as Any | undefined;
      const streamed = Boolean(params?.stream);
      const span = startSpan(opts, provider, params, streamed);
      if (!span) return original.apply(thisArg, args);
      let result: unknown;
      try {
        result = original.apply(thisArg, args);
      } catch (err) {
        span.fail(err);
        throw err;
      }
      return observeResult(result, span, (value) => {
        if (streamed && isAsyncIterable(value)) {
          let requestId: string | undefined;
          try {
            requestId = str((value as Any).response?.headers?.get?.("request-id"));
          } catch {
            requestId = undefined;
          }
          observeStream(value, new AnthropicStreamObserver(requestId), span);
        } else {
          finishMessage(span, value as Any);
        }
      });
    };
  return wrapPath(client, { messages: { create } });
}
