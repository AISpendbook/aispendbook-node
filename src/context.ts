/** Request-scoped attribution on AsyncLocalStorage: never leaks between concurrent requests. */

import { AsyncLocalStorage } from "node:async_hooks";
import type { MetaValue } from "./types.js";

export interface Attribution {
  customerId?: string;
  userId?: string;
  feature?: string;
  category?: string;
  workloadType?: string;
  projectId?: string;
  organizationRef?: string;
  traceId?: string;
  sessionId?: string;
  runId?: string;
  environment?: string;
  /**
   * Shared inference: the request's service class (free, subscriber, api, dedicated, internal, or your
   * own), the customer's plan when it was made, its scheduling priority (-1000 to 1000, higher runs
   * first), whether it may be preempted, the serving pool, the LoRA adapter or fine-tune, the
   * dedicated-capacity contract, and the latest completion time of deferrable work. A value outside
   * the API's limits is left out of the event rather than losing the event.
   */
  serviceClass?: string;
  planId?: string;
  priority?: number;
  preemptible?: boolean;
  poolId?: string;
  adapterId?: string;
  contractId?: string;
  /** A Date, or an ISO 8601 time with a timezone. */
  batchDeadline?: Date | string;
  metadata?: Record<string, MetaValue>;
}

/** Attribution fields kept as given (number, boolean, Date); every other field is a string. */
const TYPED_FIELDS = new Set<keyof Attribution>(["priority", "preemptible", "batchDeadline"]);

const storage = new AsyncLocalStorage<Attribution>();

/** Inner non-undefined values override outer ones; metadata objects merge. */
export function mergeAttribution(outer: Attribution, inner: Attribution): Attribution {
  const merged: Attribution = { ...outer };
  for (const [key, value] of Object.entries(inner) as [keyof Attribution, unknown][]) {
    if (key === "metadata" || value === undefined || value === null) continue;
    (merged as Record<string, unknown>)[key] = TYPED_FIELDS.has(key) ? value : String(value);
  }
  if (inner.metadata) merged.metadata = { ...(outer.metadata ?? {}), ...inner.metadata };
  return merged;
}

/** Run `fn` with attribution applied to every AI call made inside it (sync or async). */
export function withContext<T>(attribution: Attribution, fn: () => T): T {
  return storage.run(mergeAttribution(storage.getStore() ?? {}, attribution), fn);
}

/** The attribution active in the current async context (empty object if none). */
export function getContext(): Attribution {
  return storage.getStore() ?? {};
}
