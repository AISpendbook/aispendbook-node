/**
 * Non-blocking batching transport.
 *
 * - `enqueue` is O(1), never throws and never awaits; when the queue is full the event is dropped
 *   and counted in `stats.dropped`.
 * - A batch is sent when `maxBatchSize` events are queued, or `flushIntervalMs` after the first
 *   event of a batch arrived (the timer is unref'd so it never keeps the process alive).
 * - 429 / 5xx / network errors are retried with exponential backoff and jitter (`Retry-After`
 *   honoured) until `maxRetryDurationMs` is used up. Other 4xx responses are not retried.
 * - Retries resend the same body, so each event keeps its `event_id` and the server deduplicates.
 */

import { INGEST_PATH, type ResolvedConfig } from "./config.js";
import type { IngestEvent } from "./types.js";

export interface TransportStats {
  enqueued: number;
  /** Events dropped because the queue was full or the transport was shut down. */
  dropped: number;
  /** Events in batches the server answered with 2xx. */
  sent: number;
  accepted: number;
  duplicates: number;
  rejected: number;
  /** Events abandoned after a non-retryable error or when the retry budget ran out. */
  failed: number;
  requests: number;
  retries: number;
}

export interface Transport {
  /** Queue an event. Returns false when it was dropped. */
  enqueue(event: IngestEvent): boolean;
  /** Send everything queued. Resolves true when the queue drained within `timeoutMs`. */
  flush(timeoutMs?: number): Promise<boolean>;
  /** Flush, then refuse further events. */
  shutdown(timeoutMs?: number): Promise<boolean>;
  readonly stats: Readonly<TransportStats>;
  readonly pending: number;
}

class Retryable extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export class HttpTransport implements Transport {
  readonly stats: TransportStats = {
    enqueued: 0,
    dropped: 0,
    sent: 0,
    accepted: 0,
    duplicates: 0,
    rejected: 0,
    failed: 0,
    requests: 0,
    retries: 0,
  };

  private readonly url: string;
  private queue: IngestEvent[] = [];
  private inflight = 0;
  private draining: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private abort = new AbortController();
  private authWarned = false;

  constructor(private readonly config: ResolvedConfig) {
    this.url = `${config.endpoint}${INGEST_PATH}`;
  }

  get pending(): number {
    return this.queue.length + this.inflight;
  }

  enqueue(event: IngestEvent): boolean {
    try {
      if (this.closed || this.queue.length >= this.config.maxQueueSize) {
        this.stats.dropped += 1;
        return false;
      }
      this.queue.push(event);
      this.stats.enqueued += 1;
      if (this.queue.length >= this.config.maxBatchSize) {
        this.clearTimer();
        this.startDrain();
      } else if (!this.timer && !this.draining) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.startDrain();
        }, this.config.flushIntervalMs);
        (this.timer as { unref?: () => void }).unref?.();
      }
      return true;
    } catch (err) {
      this.config.logger.debug("spendbook: enqueue failed", err);
      return false;
    }
  }

  async flush(timeoutMs = 5_000): Promise<boolean> {
    this.clearTimer();
    const done = (async () => {
      while (this.queue.length > 0 || this.draining) {
        await this.startDrain();
      }
    })().catch(() => undefined);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timeout = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const result = await Promise.race([done.then(() => "done" as const), timedOut]);
    clearTimeout(timeout);
    return result === "done" && this.pending === 0;
  }

  async shutdown(timeoutMs = 5_000): Promise<boolean> {
    const ok = await this.flush(timeoutMs);
    this.closed = true;
    if (!ok) {
      this.abort.abort();
      this.stats.dropped += this.queue.length;
      this.queue = [];
    }
    return ok;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private startDrain(): Promise<void> {
    if (!this.draining) {
      this.draining = this.drain()
        .catch((err) => this.config.logger.debug("spendbook: drain failed", err))
        .finally(() => {
          this.draining = null;
          if (this.queue.length > 0 && !this.timer && !this.closed) {
            this.timer = setTimeout(() => {
              this.timer = null;
              this.startDrain();
            }, this.config.flushIntervalMs);
            (this.timer as { unref?: () => void }).unref?.();
          }
        });
    }
    return this.draining;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.config.maxBatchSize);
      this.inflight = batch.length;
      try {
        await this.sendWithRetry(batch);
      } finally {
        this.inflight = 0;
      }
    }
  }

  private async sendWithRetry(batch: IngestEvent[]): Promise<void> {
    const body = JSON.stringify({ events: batch });
    const started = Date.now();
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.post(body, batch.length);
        return;
      } catch (err) {
        const backoff = Math.min(this.config.retryCapMs, this.config.retryBaseMs * 2 ** attempt);
        const jittered = backoff / 2 + Math.random() * (backoff / 2);
        const delay = err instanceof Retryable && err.retryAfterMs !== undefined ? err.retryAfterMs : jittered;
        const elapsed = Date.now() - started;
        if (!(err instanceof Retryable) || this.abort.signal.aborted || elapsed + delay > this.config.maxRetryDurationMs) {
          this.stats.failed += batch.length;
          this.config.logger.debug(`spendbook: dropping batch of ${batch.length} events`, err);
          return;
        }
        this.stats.retries += 1;
        await this.sleep(delay);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.abort.signal.addEventListener("abort", () => {
        clearTimeout(t);
        resolve();
      }, { once: true });
    });
  }

  private async post(body: string, n: number): Promise<void> {
    const fetchImpl = this.config.fetch;
    if (!fetchImpl) throw new Error("fetch unavailable");
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    this.abort.signal.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    (timeout as { unref?: () => void }).unref?.();
    this.stats.requests += 1;
    let res: Awaited<ReturnType<typeof fetchImpl>>;
    try {
      res = await fetchImpl(this.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body,
        signal: controller.signal,
      });
    } catch (err) {
      throw new Retryable(`network error: ${String(err)}`);
    } finally {
      clearTimeout(timeout);
      this.abort.signal.removeEventListener("abort", onAbort);
    }
    if (res.status === 429 || res.status >= 500) {
      throw new Retryable(`HTTP ${res.status}`, parseRetryAfter(res.headers.get("Retry-After")));
    }
    if (res.status >= 200 && res.status < 300) {
      this.stats.sent += n;
      try {
        const payload = JSON.parse(await res.text()) as { accepted?: number; duplicates?: number; rejected?: unknown[] };
        this.stats.accepted += typeof payload.accepted === "number" ? payload.accepted : 0;
        this.stats.duplicates += typeof payload.duplicates === "number" ? payload.duplicates : 0;
        this.stats.rejected += Array.isArray(payload.rejected) ? payload.rejected.length : 0;
      } catch {
        // Body is informational only.
      }
      return;
    }
    if ((res.status === 401 || res.status === 403) && !this.authWarned) {
      this.authWarned = true;
      this.config.logger.warn(`spendbook: ingestion API returned ${res.status} (check SPENDBOOK_API_KEY)`);
    }
    throw new Error(`HTTP ${res.status}`);
  }
}
