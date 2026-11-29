/**
 * Shared wrapper machinery. Every helper swallows its own errors so telemetry can never change
 * the behaviour of the host application's provider call.
 */

import { getClient, type RecordInput, type SpendbookClient } from "../client.js";
import { getContext, type Attribution } from "../context.js";
import type { EventStatus, MetaValue, Usage } from "../types.js";

export interface WrapOptions {
  /** Client to record with. Defaults to the global client from `init()` at call time. */
  client?: SpendbookClient;
  /** Provider name to report (e.g. `azure_openai`, `bedrock`, `vertex`); auto-detected when omitted. */
  provider?: string;
}

export interface FinishInput {
  status?: EventStatus;
  usage?: Usage;
  model?: string;
  requestId?: string;
  serviceTier?: string;
  errorType?: string;
  metadata?: Record<string, MetaValue>;
}

export class CallSpan {
  private readonly started = Date.now();
  private readonly occurredAt = new Date();
  private readonly attribution: Attribution = getContext();
  done = false;

  constructor(
    private readonly client: SpendbookClient,
    private readonly provider: string,
    private readonly requestModel: string | undefined,
    private readonly streamed: boolean,
  ) {}

  finish(input: FinishInput = {}): void {
    if (this.done) return;
    this.done = true;
    try {
      const record: RecordInput = {
        provider: this.provider,
        model: input.model || this.requestModel,
        occurredAt: this.occurredAt,
        completedAt: new Date(),
        latencyMs: Date.now() - this.started,
        status: input.status ?? "success",
        errorType: input.errorType,
        requestId: input.requestId,
        serviceTier: input.serviceTier,
        streamed: this.streamed,
        metadata: input.metadata,
        attribution: this.attribution,
        ...(input.usage ?? {}),
      };
      this.client.record(record);
    } catch {
      // never surface telemetry errors
    }
  }

  fail(err: unknown): void {
    const name = (err as { name?: unknown })?.name;
    const aborted = name === "AbortError" || name === "APIUserAbortError";
    this.finish({
      status: aborted ? "cancelled" : "error",
      errorType: typeof name === "string" ? name : "Error",
      requestId: str((err as { request_id?: unknown; requestID?: unknown })?.requestID ?? (err as { request_id?: unknown })?.request_id),
    });
  }
}

export function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function startSpan(opts: WrapOptions, provider: string, params: unknown, streamed: boolean): CallSpan | null {
  try {
    const client = opts.client ?? getClient();
    if (!client?.active) return null;
    const model = (params as { model?: unknown } | undefined)?.model;
    return new CallSpan(client, opts.provider ?? provider, typeof model === "string" ? model : undefined, streamed);
  } catch {
    return null;
  }
}

export function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    // ignore
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return Boolean(value) && typeof (value as { then?: unknown }).then === "function";
}

/**
 * Observe a call's result without replacing it: the original promise (e.g. an OpenAI APIPromise
 * with `.withResponse()`) is returned unchanged. Our `then` runs before the caller's, so a stream
 * is instrumented before the caller iterates it.
 */
export function observeResult(result: unknown, span: CallSpan, onValue: (value: unknown) => void): unknown {
  if (isThenable(result)) {
    result.then(
      (value) => safe(() => onValue(value)),
      (err) => safe(() => span.fail(err)),
    );
    return result;
  }
  safe(() => onValue(result));
  return result;
}

export function isAsyncIterable(value: unknown): boolean {
  return Boolean(value) && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function";
}

export interface StreamObserver {
  observe(item: unknown): void;
  finish(): FinishInput;
}

/**
 * Instrument an async-iterable stream in place (same object returned to the caller): records
 * success when iteration completes, error when it throws, cancelled on early `return()`.
 */
export function observeStream(stream: unknown, observer: StreamObserver, span: CallSpan): void {
  const target = stream as { [Symbol.asyncIterator]?: () => AsyncIterator<unknown> };
  const original = target?.[Symbol.asyncIterator];
  if (typeof original !== "function") {
    span.finish({ metadata: { usage_missing: true } });
    return;
  }
  const end = (status: EventStatus, errorType?: string) => {
    if (span.done) return;
    let input: FinishInput = {};
    safe(() => {
      input = observer.finish();
    });
    span.finish({ ...input, status: status === "success" ? input.status ?? "success" : status, errorType: errorType ?? input.errorType });
  };
  Object.defineProperty(target, Symbol.asyncIterator, {
    configurable: true,
    writable: true,
    value: function observed(this: unknown) {
      const inner = original.call(this);
      const wrapped: AsyncIterator<unknown> = {
        async next(...args: [] | [unknown]) {
          try {
            const res = await inner.next(...args);
            if (res.done) end("success");
            else safe(() => observer.observe(res.value));
            return res;
          } catch (err) {
            const name = (err as { name?: unknown })?.name;
            end(name === "AbortError" || name === "APIUserAbortError" ? "cancelled" : "error", typeof name === "string" ? name : "Error");
            throw err;
          }
        },
        async return(value?: unknown) {
          end("cancelled");
          return inner.return ? inner.return(value) : { done: true, value };
        },
        async throw(err?: unknown) {
          end("error", (err as { name?: string })?.name ?? "Error");
          if (inner.throw) return inner.throw(err);
          throw err;
        },
      };
      return wrapped;
    },
  });
}

type Factory = (original: (...args: unknown[]) => unknown, thisArg: unknown) => (...args: unknown[]) => unknown;
export interface WrapSpec {
  [key: string]: WrapSpec | Factory;
}

/** Proxy `target` so the methods named in `spec` (nested by property path) are wrapped. */
export function wrapPath<T extends object>(target: T, spec: WrapSpec): T {
  const cache = new Map<PropertyKey, unknown>();
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      const entry = typeof prop === "string" ? spec[prop] : undefined;
      if (!entry || value === null || value === undefined) return value;
      const cached = cache.get(prop) as { src: unknown; out: unknown } | undefined;
      if (cached && cached.src === value) return cached.out;
      let out: unknown = value;
      if (typeof entry === "function" && typeof value === "function") {
        out = entry(value as (...args: unknown[]) => unknown, obj);
      } else if (typeof entry === "object" && typeof value === "object") {
        out = wrapPath(value as object, entry);
      }
      cache.set(prop, { src: value, out });
      return out;
    },
  });
}
