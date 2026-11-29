import { afterEach, describe, expect, it } from "vitest";
import { flush, getClient, record, resetForTests, shutdown } from "../src/client.js";
import { resolveConfig } from "../src/config.js";
import { HttpTransport, parseRetryAfter } from "../src/transport.js";
import { API_KEY, ENDPOINT, FakeFetch, setup } from "./helpers.js";

const ev = (i: number) => ({ provider: "openai", model: "gpt-test", inputTokens: i });

afterEach(() => resetForTests());

describe("HttpTransport", () => {
  it("posts batches to the ingest endpoint with the ingestion key", async () => {
    const { fake } = setup();
    record(ev(1));
    expect(await flush()).toBe(true);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].url).toBe(`${ENDPOINT}/api/v1/ingest/batch`);
    expect(fake.requests[0].headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(fake.events[0].input_tokens).toBe(1);
  });

  it("sends a full batch immediately without waiting for the interval", async () => {
    const { fake } = setup({ maxBatchSize: 3, flushIntervalMs: 60_000 });
    for (let i = 0; i < 7; i += 1) record(ev(i));
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.requests.length).toBeGreaterThanOrEqual(1);
    expect(fake.requests[0].body.events).toHaveLength(3);
    await flush();
    expect(fake.requests.map((r) => r.body.events.length)).toEqual([3, 3, 1]);
  });

  it("sends a partial batch after the flush interval", async () => {
    const { fake } = setup({ flushIntervalMs: 15 });
    record(ev(1));
    expect(fake.requests).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(fake.requests).toHaveLength(1);
  });

  it("caps batch size at the API limit of 500", () => {
    expect(resolveConfig({ maxBatchSize: 10_000 }, {}).maxBatchSize).toBe(500);
  });

  it("retries 5xx, 429 and network errors with the same event ids", async () => {
    const { fake, client } = setup();
    fake.script.push({ status: 503 }, { status: 429, headers: { "Retry-After": "0" } }, { status: 0, error: new Error("ECONNRESET") });
    record(ev(1));
    expect(await flush()).toBe(true);
    expect(fake.requests).toHaveLength(4);
    const ids = new Set(fake.requests.map((r) => r.body.events[0].event_id));
    expect(ids.size).toBe(1);
    expect(client.stats).toMatchObject({ retries: 3, sent: 1, failed: 0 });
  });

  it("does not retry other 4xx responses", async () => {
    const { fake, client } = setup();
    fake.script.push({ status: 422 });
    record(ev(1));
    await flush();
    expect(fake.requests).toHaveLength(1);
    expect(client.stats).toMatchObject({ failed: 1, retries: 0 });
  });

  it("abandons a batch when the retry budget is used up", async () => {
    const { fake, client } = setup({ maxRetryDurationMs: 0 });
    fake.script.push({ status: 500 });
    record(ev(1));
    await flush();
    expect(fake.requests).toHaveLength(1);
    expect(client.stats).toMatchObject({ failed: 1 });
  });

  it("drops and counts events when the queue is full", async () => {
    const { client } = setup({ maxQueueSize: 2, maxBatchSize: 100, flushIntervalMs: 60_000 });
    for (let i = 0; i < 5; i += 1) record(ev(i));
    expect(client.stats).toMatchObject({ enqueued: 2, dropped: 3 });
  });

  it("flushes on shutdown and drops events recorded afterwards", async () => {
    const { fake, client } = setup({ flushIntervalMs: 60_000 });
    record(ev(1));
    record(ev(2));
    expect(await shutdown()).toBe(true);
    expect(fake.events).toHaveLength(2);
    record(ev(3));
    expect(client.stats.dropped).toBe(1);
  });

  it("never throws into the caller when fetch rejects", async () => {
    const fake = new FakeFetch();
    const transport = new HttpTransport(
      resolveConfig({ apiKey: API_KEY, endpoint: ENDPOINT, fetch: fake.fetch, maxRetryDurationMs: 0 }, {}),
    );
    fake.script.push({ status: 0, error: new Error("down") });
    expect(() => transport.enqueue({} as never)).not.toThrow();
    expect(await transport.flush()).toBe(true);
    expect(transport.stats.failed).toBe(1);
  });

  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter(null)).toBeUndefined();
  });

  it("is a no-op without key, endpoint, or when disabled", () => {
    resetForTests();
    expect(resolveConfig({ endpoint: ENDPOINT }, {}).active).toBe(false);
    expect(resolveConfig({ apiKey: API_KEY }, {}).active).toBe(false);
    expect(resolveConfig({ apiKey: API_KEY, endpoint: ENDPOINT }, { SPENDBOOK_DISABLED: "1" }).active).toBe(false);
    expect(resolveConfig({}, { SPENDBOOK_API_KEY: API_KEY, SPENDBOOK_ENDPOINT: `${ENDPOINT}/` }).endpoint).toBe(ENDPOINT);
    expect(getClient()).toBeNull();
    expect(record(ev(1))).toBeUndefined();
  });
});
