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
  metadata?: Record<string, MetaValue>;
}

const storage = new AsyncLocalStorage<Attribution>();

/** Inner non-undefined values override outer ones; metadata objects merge. */
export function mergeAttribution(outer: Attribution, inner: Attribution): Attribution {
  const merged: Attribution = { ...outer };
  for (const [key, value] of Object.entries(inner) as [keyof Attribution, unknown][]) {
    if (key === "metadata" || value === undefined || value === null) continue;
    (merged as Record<string, unknown>)[key] = String(value);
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
