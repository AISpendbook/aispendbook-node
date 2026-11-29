/**
 * Google Gen AI (`@google/genai`): `models.generateContent` and `models.generateContentStream`.
 * Provider is `vertex` when the client was created with `vertexai: true`, else `google`.
 * Stream chunks carry cumulative `usageMetadata`; the last one seen is recorded.
 */

import { geminiUsage } from "../usage.js";
import { observeResult, observeStream, startSpan, str, wrapPath, type CallSpan, type FinishInput, type StreamObserver, type WrapOptions } from "./span.js";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export function detectGoogleProvider(client: unknown): string {
  const c = client as Any;
  return c?.vertexai === true || c?.apiClient?.clientOptions?.vertexai === true ? "vertex" : "google";
}

function finishResponse(span: CallSpan, response: Any): void {
  const md = response?.usageMetadata;
  span.finish({
    usage: geminiUsage(md),
    model: str(response?.modelVersion),
    requestId: str(response?.responseId),
    metadata: md ? undefined : { usage_missing: true },
  });
}

class GeminiStreamObserver implements StreamObserver {
  private model?: string;
  private requestId?: string;
  private usage: unknown;
  observe(chunk: Any): void {
    this.model = str(chunk?.modelVersion) ?? this.model;
    this.requestId = str(chunk?.responseId) ?? this.requestId;
    if (chunk?.usageMetadata) this.usage = chunk.usageMetadata;
  }
  finish(): FinishInput {
    return {
      usage: geminiUsage(this.usage),
      model: this.model,
      requestId: this.requestId,
      metadata: this.usage ? undefined : { usage_missing: true },
    };
  }
}

function method(opts: WrapOptions, provider: string, streamed: boolean) {
  return (original: (...args: unknown[]) => unknown, thisArg: unknown) =>
    function wrapped(...args: unknown[]): unknown {
      const span = startSpan(opts, provider, args[0], streamed);
      if (!span) return original.apply(thisArg, args);
      let result: unknown;
      try {
        result = original.apply(thisArg, args);
      } catch (err) {
        span.fail(err);
        throw err;
      }
      return observeResult(result, span, (value) => {
        if (streamed) observeStream(value, new GeminiStreamObserver(), span);
        else finishResponse(span, value as Any);
      });
    };
}

/** Return a proxy of a `GoogleGenAI` client whose `models` calls are recorded. */
export function wrapGoogleGenAI<T extends object>(client: T, opts: WrapOptions = {}): T {
  const provider = opts.provider ?? detectGoogleProvider(client);
  return wrapPath(client, {
    models: {
      generateContent: method(opts, provider, false),
      generateContentStream: method(opts, provider, true),
    },
  });
}
