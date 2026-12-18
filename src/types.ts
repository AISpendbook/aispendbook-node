/** Wire format of one event, matching the API's `IngestEvent` schema. */

export type MetaValue = string | number | boolean;
export type EventStatus = "success" | "error" | "cancelled";

export interface IngestEvent {
  event_id: string;
  occurred_at: string;
  completed_at?: string;
  provider: string;
  model?: string;
  request_id?: string;
  /** UNCACHED input tokens. */
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** Subset of cache_write_tokens written with a 1 hour TTL. */
  cache_write_1h_tokens: number;
  other_tokens?: Record<string, number>;
  latency_ms?: number;
  status: EventStatus;
  error_type?: string;
  customer_id?: string;
  end_user_id?: string;
  feature?: string;
  category?: string;
  workload_type?: string;
  service_class?: string;
  plan_id?: string;
  priority?: number;
  preemptible?: boolean;
  pool_id?: string;
  adapter_id?: string;
  contract_id?: string;
  /** ISO 8601 with a timezone. */
  batch_deadline?: string;
  project_id?: string;
  organization_ref?: string;
  service_tier?: string;
  trace_id?: string;
  session_id?: string;
  run_id?: string;
  environment?: string;
  source_reported_cost_micros?: number;
  streamed?: boolean;
  metadata?: Record<string, MetaValue>;
  sdk: { name: string; version: string };
}

/** Token usage normalised to the ingest contract. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  otherTokens: Record<string, number>;
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, otherTokens: {} };
}
