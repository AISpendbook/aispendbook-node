/**
 * Vercel AI SDK language model middleware: `wrapLanguageModel({ model, middleware: spendbookMiddleware() })`.
 *
 * Reads `usage` from `doGenerate()` results and from the stream's `finish` part. Two usage shapes are
 * read:
 * - structured (AI SDK 6): `inputTokens: { noCache, cacheRead, cacheWrite }`, `outputTokens: { total }`
 * - flat (AI SDK 5): `inputTokens`, `outputTokens`, `cachedInputTokens`, `reasoningTokens`. Here
 *   `inputTokens` includes cached tokens for most providers but not for Anthropic, so cached tokens
 *   are subtracted except when the provider is Anthropic.
 */

import { emptyUsage, type Usage } from "./types.js";
import { n } from "./usage.js";
import { startSpan, str, type CallSpan, type WrapOptions } from "./wrappers/span.js";

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Map an AI SDK provider id (`openai.chat`, `google.vertex.chat`, `amazon-bedrock`) to our provider name. */
export function providerFromModel(model: unknown): string {
  const id = String((model as Any)?.provider ?? "unknown").toLowerCase();
  if (id.includes("bedrock")) return "bedrock";
  if (id.includes("vertex")) return "vertex";
  if (id.startsWith("azure")) return "azure_openai";
  const head = id.split(".")[0].replace(/[^a-z0-9_.-]/g, "-");
  return head || "unknown";
}

export function vercelUsage(usage: unknown, provider: string): Usage {
  const out = emptyUsage();
  const u = usage as Any | undefined;
  if (!u) return out;
  if (u.inputTokens && typeof u.inputTokens === "object") {
    const input = u.inputTokens as Any;
    const output = (u.outputTokens ?? {}) as Any;
    out.cacheReadTokens = n(input.cacheRead);
    out.cacheWriteTokens = n(input.cacheWrite);
    out.inputTokens = input.noCache != null ? n(input.noCache) : Math.max(0, n(input.total) - out.cacheReadTokens - out.cacheWriteTokens);
    out.outputTokens = n(output.total);
    if (n(output.reasoning)) out.otherTokens.reasoning_tokens = n(output.reasoning);
    return out;
  }
  const cached = n(u.cachedInputTokens);
  const input = n(u.inputTokens ?? u.promptTokens);
  out.cacheReadTokens = cached;
  out.inputTokens = provider === "anthropic" ? input : Math.max(0, input - cached);
  out.outputTokens = n(u.outputTokens ?? u.completionTokens);
  if (n(u.reasoningTokens)) out.otherTokens.reasoning_tokens = n(u.reasoningTokens);
  return out;
}

function finish(span: CallSpan, usage: unknown, provider: string, modelId: unknown): void {
  span.finish({
    usage: vercelUsage(usage, provider),
    model: str(modelId),
    metadata: usage ? undefined : { usage_missing: true },
  });
}

export interface SpendbookMiddlewareOptions extends WrapOptions {}

interface MiddlewareArgs {
  doGenerate: () => Promise<Any>;
  doStream: () => Promise<Any>;
  params: Any;
  model: Any;
}

export interface SpendbookLanguageModelMiddleware {
  wrapGenerate(args: Pick<MiddlewareArgs, "doGenerate" | "params" | "model">): Promise<Any>;
  wrapStream(args: Pick<MiddlewareArgs, "doStream" | "params" | "model">): Promise<Any>;
}

export function spendbookMiddleware(opts: SpendbookMiddlewareOptions = {}): SpendbookLanguageModelMiddleware {
  return {
    async wrapGenerate({ doGenerate, model }) {
      const provider = opts.provider ?? providerFromModel(model);
      const span = startSpan(opts, provider, { model: model?.modelId }, false);
      if (!span) return doGenerate();
      let result: Any;
      try {
        result = await doGenerate();
      } catch (err) {
        span.fail(err);
        throw err;
      }
      try {
        finish(span, result?.usage, provider, result?.response?.modelId ?? model?.modelId);
      } catch {
        // never surface telemetry errors
      }
      return result;
    },

    async wrapStream({ doStream, model }) {
      const provider = opts.provider ?? providerFromModel(model);
      const span = startSpan(opts, provider, { model: model?.modelId }, true);
      if (!span) return doStream();
      let result: Any;
      try {
        result = await doStream();
      } catch (err) {
        span.fail(err);
        throw err;
      }
      let modelId: unknown = model?.modelId;
      let usage: unknown;
      let errored = false;
      const transform = new TransformStream<Any, Any>({
        transform(part, controller) {
          try {
            if (part?.type === "response-metadata" && part.modelId) modelId = part.modelId;
            if (part?.type === "finish") usage = part.usage;
            if (part?.type === "error") errored = true;
          } catch {
            // ignore
          }
          controller.enqueue(part);
        },
        flush() {
          if (errored && !usage) span.finish({ status: "error", errorType: "StreamError", model: str(modelId) });
          else finish(span, usage, provider, modelId);
        },
        cancel() {
          span.finish({ status: "cancelled", model: str(modelId) });
        },
      } as Transformer<Any, Any>);
      return { ...result, stream: (result.stream as ReadableStream<Any>).pipeThrough(transform) };
    },
  };
}
