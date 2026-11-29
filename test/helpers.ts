import { init, resetForTests, type SpendbookClient } from "../src/client.js";
import type { FetchLike, SpendbookOptions } from "../src/config.js";
import type { IngestEvent } from "../src/types.js";

export const API_KEY = "afk_test_secret_123456";
export const ENDPOINT = "http://ingest.test";

export interface FakeResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  error?: Error;
}

export class FakeFetch {
  requests: { url: string; headers: Record<string, string>; body: { events: IngestEvent[] } }[] = [];
  script: FakeResponse[] = [];

  get events(): IngestEvent[] {
    return this.requests.flatMap((r) => r.body.events);
  }

  fetch: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body) as { events: IngestEvent[] };
    this.requests.push({ url, headers: init.headers, body });
    const next = this.script.shift() ?? { status: 200, body: { accepted: body.events.length, duplicates: 0, rejected: [] } };
    if (next.error) throw next.error;
    const headers = next.headers ?? {};
    return {
      status: next.status,
      headers: { get: (name: string) => headers[name] ?? headers[name.toLowerCase()] ?? null },
      text: async () => JSON.stringify(next.body ?? {}),
    };
  };
}

export function setup(options: SpendbookOptions = {}): { fake: FakeFetch; client: SpendbookClient } {
  resetForTests();
  const fake = new FakeFetch();
  const client = init({
    apiKey: API_KEY,
    endpoint: ENDPOINT,
    fetch: fake.fetch,
    flushIntervalMs: 10,
    retryBaseMs: 1,
    retryCapMs: 5,
    flushOnExit: false,
    ...options,
  });
  return { fake, client };
}

export async function* asyncIter<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

/** A stream object shaped like the provider SDKs' Stream classes. */
export class FakeStream<T> {
  response = { headers: new Map<string, string>([["x-request-id", "req_stream"], ["request-id", "req_stream"]]) };
  constructor(private readonly items: T[], private readonly failAt?: number) {}
  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (let i = 0; i < this.items.length; i += 1) {
      if (this.failAt === i) throw Object.assign(new Error("boom"), { name: "APIConnectionError" });
      yield this.items[i];
    }
  }
}
