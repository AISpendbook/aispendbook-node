/** Client: builds ingest events from usage + attribution and hands them to a Transport. */

import { randomUUID } from "node:crypto";
import { redactKey, resolveConfig, type ResolvedConfig, type SpendbookOptions } from "./config.js";
import { getContext, mergeAttribution, type Attribution } from "./context.js";
import { HttpTransport, type Transport, type TransportStats } from "./transport.js";
import type { EventStatus, IngestEvent, MetaValue, Usage } from "./types.js";
import { SDK_NAME, SDK_VERSION } from "./version.js";

const FIELD_LIMITS: Record<string, number> = {
  customer_id: 200,
  end_user_id: 200,
  feature: 200,
  category: 100,
  workload_type: 100,
  project_id: 200,
  organization_ref: 200,
  trace_id: 200,
  session_id: 200,
  run_id: 200,
  environment: 64,
  model: 200,
  provider: 64,
  request_id: 300,
  service_tier: 32,
  error_type: 100,
  service_class: 64,
  plan_id: 200,
  pool_id: 200,
  adapter_id: 200,
  contract_id: 200,
};

/** IngestEvent.priority range (services/api/app/services/ingestion.py). */
const PRIORITY_MIN = -1000;
const PRIORITY_MAX = 1000;
/** An ISO 8601 time that names its timezone (Z or +hh:mm); the API refuses one without. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i;

/**
 * The typed class fields of an attribution, as the API accepts them. A value the API would refuse is
 * left out, so a bad label never loses the event: priority must be a whole number from -1000 to 1000,
 * preemptible a boolean, batchDeadline a valid Date or an ISO time with a timezone (sent in UTC). Strings longer than
 * the API's limit are left out, not cut (a cut plan or pool id would name another one).
 */
function classFields(attr: Attribution): Partial<IngestEvent> {
  const out: Partial<IngestEvent> = {};
  const labels: [keyof IngestEvent, unknown][] = [
    ["service_class", attr.serviceClass], ["plan_id", attr.planId], ["pool_id", attr.poolId],
    ["adapter_id", attr.adapterId], ["contract_id", attr.contractId],
  ];
  for (const [key, value] of labels) {
    if (typeof value !== "string") continue;
    const v = key === "service_class" ? value.trim().toLowerCase() : value.trim();
    if (v && v.length <= FIELD_LIMITS[key]!) (out as Record<string, unknown>)[key] = v;
  }
  if (typeof attr.priority === "number" && Number.isInteger(attr.priority) && attr.priority >= PRIORITY_MIN && attr.priority <= PRIORITY_MAX) {
    out.priority = attr.priority;
  }
  if (typeof attr.preemptible === "boolean") out.preemptible = attr.preemptible;
  const d = attr.batchDeadline;
  if (d instanceof Date && !Number.isNaN(d.getTime())) out.batch_deadline = d.toISOString();
  else if (typeof d === "string" && ISO_WITH_ZONE.test(d.trim()) && !Number.isNaN(Date.parse(d.trim()))) {
    out.batch_deadline = new Date(d.trim()).toISOString();
  }
  return out;
}

const STATUSES: EventStatus[] = ["success", "error", "cancelled"];

export interface RecordInput extends Partial<Usage> {
  provider: string;
  model?: string;
  occurredAt?: Date;
  completedAt?: Date;
  latencyMs?: number;
  status?: EventStatus;
  errorType?: string;
  requestId?: string;
  serviceTier?: string;
  streamed?: boolean;
  sourceReportedCostMicros?: number;
  eventId?: string;
  metadata?: Record<string, MetaValue>;
  /** Overrides the active `withContext` attribution for this event. */
  attribution?: Attribution;
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function sanitizeMetadata(meta: Record<string, unknown>): Record<string, MetaValue> | undefined {
  const out: Record<string, MetaValue> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (Object.keys(out).length >= 20) break;
    if (!key || key.length > 64) continue;
    if (typeof value === "string") out[key] = value.slice(0, 256);
    else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

export interface SpendbookClientDeps {
  transport?: Transport;
}

export class SpendbookClient {
  readonly config: ResolvedConfig;
  readonly transport: Transport | null;

  constructor(options: SpendbookOptions = {}, deps: SpendbookClientDeps = {}) {
    this.config = resolveConfig(options);
    this.transport = this.config.active ? deps.transport ?? new HttpTransport(this.config) : null;
  }

  get active(): boolean {
    return this.transport !== null;
  }

  get stats(): Readonly<TransportStats> | Record<string, never> {
    return this.transport ? { ...this.transport.stats } : {};
  }

  toString(): string {
    return `SpendbookClient(endpoint=${this.config.endpoint ?? "none"}, apiKey=${redactKey(this.config.apiKey)}, active=${this.active})`;
  }

  buildEvent(input: RecordInput): IngestEvent {
    const attr = input.attribution ? mergeAttribution(getContext(), input.attribution) : getContext();
    const completedAt = input.completedAt ?? new Date();
    const occurredAt = input.occurredAt ?? new Date(completedAt.getTime() - (input.latencyMs ?? 0));
    const event: IngestEvent = {
      event_id: input.eventId ?? randomUUID(),
      occurred_at: occurredAt.toISOString(),
      completed_at: completedAt.toISOString(),
      provider: String(input.provider).toLowerCase(),
      status: input.status && STATUSES.includes(input.status) ? input.status : "success",
      streamed: Boolean(input.streamed),
      input_tokens: tokens(input.inputTokens),
      output_tokens: tokens(input.outputTokens),
      cache_read_tokens: tokens(input.cacheReadTokens),
      cache_write_tokens: tokens(input.cacheWriteTokens),
      cache_write_1h_tokens: tokens(input.cacheWrite1hTokens),
      sdk: { name: SDK_NAME, version: SDK_VERSION },
    };
    if (event.cache_write_1h_tokens > event.cache_write_tokens) event.cache_write_tokens = event.cache_write_1h_tokens;
    const latency = input.latencyMs ?? (input.occurredAt ? completedAt.getTime() - occurredAt.getTime() : undefined);
    if (latency !== undefined && Number.isFinite(latency)) event.latency_ms = Math.max(0, Math.round(latency));
    const other: Record<string, number> = {};
    for (const [key, value] of Object.entries(input.otherTokens ?? {})) {
      if (tokens(value) > 0 && Object.keys(other).length < 20) other[key.slice(0, 64)] = tokens(value);
    }
    if (Object.keys(other).length) event.other_tokens = other;
    if (input.sourceReportedCostMicros !== undefined) event.source_reported_cost_micros = tokens(input.sourceReportedCostMicros);

    const strings: Record<string, string | undefined> = {
      model: input.model,
      request_id: input.requestId,
      service_tier: input.serviceTier,
      error_type: input.errorType,
      customer_id: attr.customerId,
      end_user_id: attr.userId,
      feature: attr.feature,
      category: attr.category,
      workload_type: attr.workloadType,
      project_id: attr.projectId,
      organization_ref: attr.organizationRef,
      trace_id: attr.traceId,
      session_id: attr.sessionId,
      run_id: attr.runId,
      environment: attr.environment,
    };
    for (const [key, value] of Object.entries(strings)) {
      if (value !== undefined && value !== null && value !== "") {
        (event as unknown as Record<string, string>)[key] = String(value).slice(0, FIELD_LIMITS[key] ?? 200);
      }
    }
    Object.assign(event, classFields(attr));
    event.provider = event.provider.slice(0, FIELD_LIMITS.provider);
    const meta = sanitizeMetadata({ ...(attr.metadata ?? {}), ...(input.metadata ?? {}) });
    if (meta) event.metadata = meta;
    return event;
  }

  /** Build and enqueue an event. Returns its event_id, or undefined when inactive. Never throws. */
  record(input: RecordInput): string | undefined {
    if (!this.transport) return undefined;
    try {
      const event = this.buildEvent(input);
      this.transport.enqueue(event);
      return event.event_id;
    } catch (err) {
      this.config.logger.debug("spendbook: record failed", err);
      return undefined;
    }
  }

  flush(timeoutMs?: number): Promise<boolean> {
    return this.transport ? this.transport.flush(timeoutMs) : Promise.resolve(true);
  }

  shutdown(timeoutMs?: number): Promise<boolean> {
    return this.transport ? this.transport.shutdown(timeoutMs) : Promise.resolve(true);
  }
}

// -- global client --------------------------------------------------------------------------------
let globalClient: SpendbookClient | null = null;
let exitHookRegistered = false;

function registerExitHook(): void {
  if (exitHookRegistered || typeof process === "undefined" || typeof process.on !== "function") return;
  exitHookRegistered = true;
  // beforeExit fires when the event loop empties; flushing schedules work, so only flush when
  // something is pending to avoid an endless beforeExit loop.
  process.on("beforeExit", () => {
    const client = globalClient;
    if (client?.transport && client.config.flushOnExit && client.transport.pending > 0) {
      void client.flush().catch(() => undefined);
    }
  });
}

/** Configure the global client. Calling it again replaces (and flushes) the previous client. */
export function init(options: SpendbookOptions = {}, deps: SpendbookClientDeps = {}): SpendbookClient {
  const client = new SpendbookClient(options, deps);
  const previous = globalClient;
  globalClient = client;
  if (previous) void previous.shutdown().catch(() => undefined);
  if (client.config.enabled && !client.active) {
    client.config.logger.warn(
      `spendbook: missing ${!client.config.apiKey ? "apiKey (SPENDBOOK_API_KEY)" : "endpoint (SPENDBOOK_ENDPOINT)"}; tracking disabled`,
    );
  }
  if (client.active && client.config.flushOnExit) registerExitHook();
  return client;
}

export function getClient(): SpendbookClient | null {
  return globalClient;
}

/** Record usage for a call the SDK does not wrap. Returns the event_id or undefined. Never throws. */
export function record(input: RecordInput): string | undefined {
  return globalClient?.record(input);
}

export function flush(timeoutMs?: number): Promise<boolean> {
  return globalClient ? globalClient.flush(timeoutMs) : Promise.resolve(true);
}

/** Flush and stop the global client; further events are dropped until `init` runs again. */
export function shutdown(timeoutMs?: number): Promise<boolean> {
  return globalClient ? globalClient.shutdown(timeoutMs) : Promise.resolve(true);
}

/** @internal test helper */
export function resetForTests(): void {
  globalClient = null;
}
