import { afterEach, describe, expect, it } from "vitest";
import { flush, record, resetForTests } from "../src/client.js";
import { withContext } from "../src/context.js";
import { wrapAnthropic } from "../src/wrappers/anthropic.js";
import { wrapGoogleGenAI } from "../src/wrappers/google.js";
import { wrapOpenAI } from "../src/wrappers/openai.js";
import { FakeStream, asyncIter, setup } from "./helpers.js";

afterEach(() => resetForTests());

const CHAT_USAGE = {
  prompt_tokens: 120,
  completion_tokens: 40,
  prompt_tokens_details: { cached_tokens: 100 },
  completion_tokens_details: { reasoning_tokens: 12 },
};

class OpenAI {
  calls: unknown[] = [];
  chat = {
    completions: {
      create: (params: { model?: string; stream?: boolean }) => {
        this.calls.push(params);
        if (params.stream) {
          return Promise.resolve(
            new FakeStream([
              { model: "gpt-test-1", choices: [{ index: 0, delta: { content: "Hi" } }] },
              { model: "gpt-test-1", choices: [], usage: CHAT_USAGE },
            ]),
          );
        }
        const p = Promise.resolve({ model: "gpt-test-1", service_tier: "default", _request_id: "req_1", usage: CHAT_USAGE });
        return Object.assign(p, { withResponse: () => "raw" });
      },
    },
  };
  responses = {
    create: async () => ({
      model: "gpt-test-1",
      status: "completed",
      usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 50 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 5 } },
    }),
  };
  models = { list: () => "untouched" };
}
class AzureOpenAI extends OpenAI {}

describe("wrapOpenAI", () => {
  it("records chat completions with cached tokens subtracted and context attribution", async () => {
    const { fake } = setup();
    const client = wrapOpenAI(new OpenAI());
    const promise = withContext({ customerId: "cust_1", feature: "summarize" }, () =>
      client.chat.completions.create({ model: "gpt-test" }),
    );
    expect((promise as unknown as { withResponse: () => string }).withResponse()).toBe("raw");
    await promise;
    await flush();
    const [ev] = fake.events;
    expect(ev).toMatchObject({
      provider: "openai",
      model: "gpt-test-1",
      input_tokens: 20,
      cache_read_tokens: 100,
      output_tokens: 40,
      other_tokens: { reasoning_tokens: 12 },
      request_id: "req_1",
      service_tier: "default",
      customer_id: "cust_1",
      feature: "summarize",
      status: "success",
      streamed: false,
    });
    expect(ev.sdk.name).toBe("spendbook-node");
  });

  it("records streamed chat completions when iteration ends", async () => {
    const { fake } = setup();
    const client = wrapOpenAI(new OpenAI());
    const stream = await withContext({ customerId: "s" }, () =>
      client.chat.completions.create({ model: "gpt-test", stream: true }),
    );
    let chunks = 0;
    for await (const _ of stream as AsyncIterable<unknown>) chunks += 1;
    expect(chunks).toBe(2);
    await flush();
    expect(fake.events[0]).toMatchObject({ streamed: true, input_tokens: 20, output_tokens: 40, request_id: "req_stream", customer_id: "s" });
  });

  it("records the Responses API", async () => {
    const { fake } = setup();
    await wrapOpenAI(new OpenAI()).responses.create();
    await flush();
    expect(fake.events[0]).toMatchObject({ input_tokens: 150, cache_read_tokens: 50, output_tokens: 30 });
  });

  it("reports azure_openai for AzureOpenAI clients and leaves other methods alone", async () => {
    const { fake } = setup();
    const client = wrapOpenAI(new AzureOpenAI());
    expect(client.models.list()).toBe("untouched");
    await client.chat.completions.create({ model: "gpt-test" });
    await flush();
    expect(fake.events[0].provider).toBe("azure_openai");
  });

  it("records errors and rethrows them", async () => {
    const { fake } = setup();
    const raw = new OpenAI();
    raw.chat.completions.create = () => Promise.reject(Object.assign(new Error("nope"), { name: "RateLimitError" })) as never;
    await expect(wrapOpenAI(raw).chat.completions.create({ model: "gpt-test" })).rejects.toThrow("nope");
    await flush();
    expect(fake.events[0]).toMatchObject({ status: "error", error_type: "RateLimitError", model: "gpt-test" });
  });

  it("passes calls straight through when the SDK is not initialised", async () => {
    resetForTests();
    const res = await wrapOpenAI(new OpenAI()).chat.completions.create({ model: "x" });
    expect((res as { model: string }).model).toBe("gpt-test-1");
  });
});

const ANTHROPIC_USAGE = {
  input_tokens: 100,
  output_tokens: 50,
  cache_read_input_tokens: 20,
  cache_creation_input_tokens: 30,
  cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 20 },
  service_tier: "standard",
};

class Anthropic {
  messages = {
    create: async (params: { model?: string; stream?: boolean }) => {
      if (params.stream) {
        return new FakeStream([
          { type: "message_start", message: { model: "claude-test-1", usage: { ...ANTHROPIC_USAGE, output_tokens: 1 } } },
          { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } },
          { type: "message_delta", usage: { output_tokens: 42 } },
          { type: "message_stop" },
        ]);
      }
      return { model: "claude-test-1", _request_id: "req_a", usage: ANTHROPIC_USAGE };
    },
  };
}
class AnthropicBedrock extends Anthropic {}
class AnthropicVertex extends Anthropic {}

describe("wrapAnthropic", () => {
  it("records messages with cache read and write tokens (1h subset)", async () => {
    const { fake } = setup();
    await wrapAnthropic(new Anthropic()).messages.create({ model: "claude" });
    await flush();
    expect(fake.events[0]).toMatchObject({
      provider: "anthropic",
      model: "claude-test-1",
      input_tokens: 100,
      output_tokens: 50,
      cache_read_tokens: 20,
      cache_write_tokens: 30,
      cache_write_1h_tokens: 10,
      service_tier: "standard",
      request_id: "req_a",
    });
  });

  it("records streams using the cumulative output from message_delta", async () => {
    const { fake } = setup();
    const stream = await wrapAnthropic(new Anthropic()).messages.create({ model: "claude", stream: true });
    for await (const _ of stream as AsyncIterable<unknown>) {
      // consume
    }
    await flush();
    expect(fake.events[0]).toMatchObject({ streamed: true, input_tokens: 100, output_tokens: 42, cache_write_tokens: 30 });
  });

  it("records an early break as cancelled", async () => {
    const { fake } = setup();
    const stream = await wrapAnthropic(new Anthropic()).messages.create({ model: "claude", stream: true });
    for await (const _ of stream as AsyncIterable<unknown>) break;
    await flush();
    expect(fake.events[0]).toMatchObject({ status: "cancelled", input_tokens: 100 });
  });

  it("reports bedrock and vertex for cloud clients", async () => {
    const { fake } = setup();
    await wrapAnthropic(new AnthropicBedrock()).messages.create({ model: "claude" });
    await wrapAnthropic(new AnthropicVertex()).messages.create({ model: "claude" });
    await flush();
    expect(fake.events.map((e) => e.provider)).toEqual(["bedrock", "vertex"]);
  });
});

const GEMINI_USAGE = {
  promptTokenCount: 100,
  cachedContentTokenCount: 40,
  candidatesTokenCount: 20,
  thoughtsTokenCount: 5,
};

class GoogleGenAI {
  constructor(readonly vertexai = false) {}
  models = {
    generateContent: async (_params: { model: string }) => ({ modelVersion: "gemini-test", responseId: "r1", usageMetadata: GEMINI_USAGE }),
    generateContentStream: async (_params: { model: string }) =>
      asyncIter([
        { modelVersion: "gemini-test", usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 1 } },
        { modelVersion: "gemini-test", usageMetadata: GEMINI_USAGE },
      ]),
  };
}

describe("wrapGoogleGenAI", () => {
  it("records generateContent with cached tokens subtracted and thinking counted as output", async () => {
    const { fake } = setup();
    await wrapGoogleGenAI(new GoogleGenAI()).models.generateContent({ model: "gemini" });
    await flush();
    expect(fake.events[0]).toMatchObject({
      provider: "google",
      model: "gemini-test",
      input_tokens: 60,
      cache_read_tokens: 40,
      output_tokens: 25,
      other_tokens: { thinking_tokens: 5 },
      request_id: "r1",
    });
  });

  it("records generateContentStream with the last usage seen, as vertex when vertexai is set", async () => {
    const { fake } = setup();
    const stream = await wrapGoogleGenAI(new GoogleGenAI(true)).models.generateContentStream({ model: "gemini" });
    for await (const _ of stream) {
      // consume
    }
    await flush();
    expect(fake.events[0]).toMatchObject({ provider: "vertex", streamed: true, input_tokens: 60, output_tokens: 25 });
  });
});

describe("context and record()", () => {
  it("nests contexts and keeps concurrent requests apart", async () => {
    const { fake } = setup();
    await withContext({ customerId: "outer", environment: "prod", metadata: { a: 1 } }, async () => {
      await Promise.all([
        withContext({ feature: "f1", metadata: { b: true } }, async () => {
          await new Promise((r) => setTimeout(r, 5));
          record({ provider: "openai", model: "m" });
        }),
        withContext({ customerId: "other", feature: "f2" }, async () => {
          record({ provider: "openai", model: "m" });
        }),
      ]);
    });
    await flush();
    const byFeature = Object.fromEntries(fake.events.map((e) => [e.feature, e]));
    expect(byFeature.f1).toMatchObject({ customer_id: "outer", environment: "prod", metadata: { a: 1, b: true } });
    expect(byFeature.f2).toMatchObject({ customer_id: "other", environment: "prod" });
  });

  it("record() maps every field and explicit attribution overrides context", async () => {
    const { fake } = setup();
    const id = withContext({ customerId: "ctx", runId: "run_1" }, () =>
      record({
        provider: "Mistral",
        model: "mistral-large",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 2,
        cacheWrite1hTokens: 3,
        latencyMs: 120,
        requestId: "req_m",
        attribution: { customerId: "explicit", projectId: "p1" },
        metadata: { tier: "gold", bad: { nested: true } as never },
      }),
    );
    await flush();
    const [ev] = fake.events;
    expect(ev.event_id).toBe(id);
    expect(ev).toMatchObject({
      provider: "mistral",
      input_tokens: 10,
      output_tokens: 5,
      cache_read_tokens: 2,
      cache_write_tokens: 3,
      cache_write_1h_tokens: 3,
      latency_ms: 120,
      customer_id: "explicit",
      project_id: "p1",
      run_id: "run_1",
      metadata: { tier: "gold" },
    });
  });
});
