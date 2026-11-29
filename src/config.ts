/** SDK configuration: explicit options override environment variables. */

export const ENV_API_KEY = "SPENDBOOK_API_KEY";
export const ENV_ENDPOINT = "SPENDBOOK_ENDPOINT";
export const ENV_DISABLED = "SPENDBOOK_DISABLED";

/** Path of the batch ingestion endpoint, appended to `endpoint`. */
export const INGEST_PATH = "/api/v1/ingest/batch";
/** Server-side limit on events per batch request. */
export const MAX_EVENTS_PER_REQUEST = 500;

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

export interface SpendbookOptions {
  /** Ingestion key (`afk_...`). Defaults to `SPENDBOOK_API_KEY`. */
  apiKey?: string;
  /** Base URL of the AI Spendbook API. Defaults to `SPENDBOOK_ENDPOINT`. */
  endpoint?: string;
  /** `false` (or `SPENDBOOK_DISABLED=1`) turns the SDK into a no-op. */
  enabled?: boolean;
  /** Events held in memory before new ones are dropped (and counted). */
  maxQueueSize?: number;
  /** Events per request; capped at 500. A full batch is sent immediately. */
  maxBatchSize?: number;
  /** Milliseconds after the first queued event before a partial batch is sent. */
  flushIntervalMs?: number;
  /** Per-request timeout in milliseconds. */
  requestTimeoutMs?: number;
  /** Total time a batch is retried (429 / 5xx / network errors) before it is abandoned. */
  maxRetryDurationMs?: number;
  /** Base delay of the exponential backoff, in milliseconds. */
  retryBaseMs?: number;
  /** Upper bound of a single backoff delay, in milliseconds. */
  retryCapMs?: number;
  /** Fetch implementation (defaults to the global `fetch`). */
  fetch?: FetchLike;
  logger?: Logger;
  /** Register a `beforeExit` hook that flushes queued events. Default true. */
  flushOnExit?: boolean;
}

export interface ResolvedConfig {
  apiKey?: string;
  endpoint?: string;
  enabled: boolean;
  maxQueueSize: number;
  maxBatchSize: number;
  flushIntervalMs: number;
  requestTimeoutMs: number;
  maxRetryDurationMs: number;
  retryBaseMs: number;
  retryCapMs: number;
  fetch?: FetchLike;
  logger: Logger;
  flushOnExit: boolean;
  /** True when events will actually be sent. */
  active: boolean;
}

export const DEFAULTS = {
  maxQueueSize: 10_000,
  maxBatchSize: 100,
  flushIntervalMs: 2_000,
  requestTimeoutMs: 10_000,
  maxRetryDurationMs: 60_000,
  retryBaseMs: 500,
  retryCapMs: 30_000,
} as const;

const silentLogger: Logger = { debug: () => undefined, warn: () => undefined };

function truthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

function num(value: number | undefined, fallback: number, min: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, value) : fallback;
}

export function resolveConfig(
  options: SpendbookOptions = {},
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): ResolvedConfig {
  const apiKey = options.apiKey ?? (env[ENV_API_KEY] || undefined);
  const rawEndpoint = options.endpoint ?? (env[ENV_ENDPOINT] || undefined);
  const endpoint = rawEndpoint ? rawEndpoint.replace(/\/+$/, "") : undefined;
  const enabled = truthy(env[ENV_DISABLED]) ? false : options.enabled ?? true;
  const fetchImpl = options.fetch ?? (typeof fetch === "function" ? (fetch as unknown as FetchLike) : undefined);
  return {
    apiKey,
    endpoint,
    enabled,
    maxQueueSize: Math.floor(num(options.maxQueueSize, DEFAULTS.maxQueueSize, 1)),
    maxBatchSize: Math.min(Math.floor(num(options.maxBatchSize, DEFAULTS.maxBatchSize, 1)), MAX_EVENTS_PER_REQUEST),
    flushIntervalMs: num(options.flushIntervalMs, DEFAULTS.flushIntervalMs, 0),
    requestTimeoutMs: num(options.requestTimeoutMs, DEFAULTS.requestTimeoutMs, 1),
    maxRetryDurationMs: num(options.maxRetryDurationMs, DEFAULTS.maxRetryDurationMs, 0),
    retryBaseMs: num(options.retryBaseMs, DEFAULTS.retryBaseMs, 0),
    retryCapMs: num(options.retryCapMs, DEFAULTS.retryCapMs, 0),
    fetch: fetchImpl,
    logger: options.logger ?? silentLogger,
    flushOnExit: options.flushOnExit ?? true,
    active: Boolean(enabled && apiKey && endpoint && fetchImpl),
  };
}

/** Render an API key safely: keep the prefix only (e.g. `afk_****`). */
export function redactKey(key: string | undefined): string {
  if (!key) return "none";
  const idx = key.indexOf("_");
  return idx > 0 && idx < 8 ? `${key.slice(0, idx + 1)}****` : "****";
}
