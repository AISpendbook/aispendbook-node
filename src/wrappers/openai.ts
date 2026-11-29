/**
 * OpenAI (`openai` npm package): `chat.completions.create` and `responses.create`, streamed or not.
 * Streamed chat completions only carry usage when the request sets
 * `stream_options: { include_usage: true }`; without it the event is recorded with zero tokens and
 * `metadata.usage_missing = true` (never guessed).
 */

import { openaiChatUsage, openaiResponsesUsage } from "../usage.js";
import { isAsyncIterable, observeResult, observeStream, startSpan, str, wrapPath, type CallSpan, type FinishInput, type StreamObserver, type WrapOptions } from "./span.js";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export function detectOpenAIProvider(client: unknown): string {
  const name = (client as { constructor?: { name?: string } })?.constructor?.name ?? "";
  return /azure/i.test(name) ? "azure_openai" : "openai";
}

function headerRequestId(stream: unknown): string | undefined {
  try {
    return str((stream as Any)?.response?.headers?.get?.("x-request-id"));
  } catch {
    return undefined;
  }
}

function finishChat(span: CallSpan, completion: Any): void {
  const usage = completion?.usage;
  span.finish({
    usage: openaiChatUsage(usage),
    model: str(completion?.model),
    requestId: str(completion?._request_id),
    serviceTier: str(completion?.service_tier),
    metadata: usage ? undefined : { usage_missing: true },
  });
}

function finishResponse(span: CallSpan, response: Any): void {
  const usage = response?.usage;
  const failed = response?.status === "failed";
  span.finish({
    status: failed ? "error" : "success",
    errorType: failed ? "ResponseFailed" : undefined,
    usage: openaiResponsesUsage(usage),
    model: str(response?.model),
    requestId: str(response?._request_id),
    serviceTier: str(response?.service_tier),
    metadata: usage ? undefined : { usage_missing: true },
  });
}

class ChatStreamObserver implements StreamObserver {
  private model?: string;
  private serviceTier?: string;
  private usage: unknown;
  constructor(private readonly requestId?: string) {}
  observe(chunk: Any): void {
    this.model = this.model ?? str(chunk?.model);
    this.serviceTier = str(chunk?.service_tier) ?? this.serviceTier;
    if (chunk?.usage) this.usage = chunk.usage;
  }
  finish(): FinishInput {
    return {
      usage: openaiChatUsage(this.usage),
      model: this.model,
      requestId: this.requestId,
      serviceTier: this.serviceTier,
      metadata: this.usage ? undefined : { usage_missing: true },
    };
  }
}

class ResponsesStreamObserver implements StreamObserver {
  private model?: string;
  private final: Any | undefined;
  private finalType?: string;
  constructor(private readonly requestId?: string) {}
  observe(event: Any): void {
    const type = event?.type;
    if (["response.created", "response.in_progress", "response.completed", "response.incomplete", "response.failed"].includes(type)) {
      this.model = str(event?.response?.model) ?? this.model;
      if (type !== "response.created" && type !== "response.in_progress") {
        this.final = event.response;
        this.finalType = type;
      }
    }
  }
  finish(): FinishInput {
    const usage = this.final?.usage;
    const failed = this.finalType === "response.failed";
    return {
      usage: openaiResponsesUsage(usage),
      model: this.model,
      requestId: this.requestId,
      serviceTier: str(this.final?.service_tier),
      status: failed ? "error" : undefined,
      errorType: failed ? "ResponseFailed" : undefined,
      metadata: usage ? undefined : { usage_missing: true },
    };
  }
}

function method(
  opts: WrapOptions,
  provider: string,
  finish: (span: CallSpan, value: Any) => void,
  Observer: new (requestId?: string) => StreamObserver,
) {
  return (original: (...args: unknown[]) => unknown, thisArg: unknown) =>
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
          observeStream(value, new Observer(headerRequestId(value)), span);
        } else {
          finish(span, value as Any);
        }
      });
    };
}

/** Return a proxy of an `OpenAI` / `AzureOpenAI` client whose calls are recorded. */
export function wrapOpenAI<T extends object>(client: T, opts: WrapOptions = {}): T {
  const provider = opts.provider ?? detectOpenAIProvider(client);
  return wrapPath(client, {
    chat: { completions: { create: method(opts, provider, finishChat, ChatStreamObserver) } },
    responses: { create: method(opts, provider, finishResponse, ResponsesStreamObserver) },
  });
}
