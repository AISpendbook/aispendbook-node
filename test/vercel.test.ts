import { afterEach, describe, expect, it } from "vitest";
import { flush, resetForTests } from "../src/client.js";
import { withContext } from "../src/context.js";
import { providerFromModel, spendbookMiddleware, vercelUsage } from "../src/vercel.js";
import { setup } from "./helpers.js";

afterEach(() => resetForTests());

const model = { provider: "openai.chat", modelId: "gpt-test" };

function streamOf(parts: unknown[]): ReadableStream<unknown> {
  return new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(p);
      controller.close();
    },
  });
}

describe("spendbookMiddleware", () => {
  it("records wrapGenerate usage (AI SDK 5 flat usage, cached subtracted)", async () => {
    const { fake } = setup();
    const mw = spendbookMiddleware();
    const result = await withContext({ customerId: "c1", feature: "chat" }, () =>
      mw.wrapGenerate({
        doGenerate: async () => ({
          text: "hi",
          usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30, reasoningTokens: 4 },
          response: { modelId: "gpt-test-2025" },
        }),
        params: {},
        model,
      }),
    );
    expect(result.text).toBe("hi");
    await flush();
    expect(fake.events[0]).toMatchObject({
      provider: "openai",
      model: "gpt-test-2025",
      input_tokens: 70,
      cache_read_tokens: 30,
      output_tokens: 20,
      other_tokens: { reasoning_tokens: 4 },
      customer_id: "c1",
      feature: "chat",
    });
  });

  it("records wrapStream usage from the finish part and passes every part through", async () => {
    const { fake } = setup();
    const mw = spendbookMiddleware();
    const parts = [
      { type: "response-metadata", modelId: "claude-test-1" },
      { type: "text-delta", delta: "Hi" },
      {
        type: "finish",
        usage: { inputTokens: { total: 130, noCache: 100, cacheRead: 20, cacheWrite: 10 }, outputTokens: { total: 42, reasoning: 2 } },
      },
    ];
    const { stream } = await mw.wrapStream({
      doStream: async () => ({ stream: streamOf(parts), request: {} }),
      params: {},
      model: { provider: "anthropic.messages", modelId: "claude" },
    });
    const seen: unknown[] = [];
    const reader = (stream as ReadableStream<unknown>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen.push(value);
    }
    expect(seen).toEqual(parts);
    await flush();
    expect(fake.events[0]).toMatchObject({
      provider: "anthropic",
      model: "claude-test-1",
      streamed: true,
      input_tokens: 100,
      cache_read_tokens: 20,
      cache_write_tokens: 10,
      output_tokens: 42,
    });
  });

  it("records failures from doGenerate and rethrows", async () => {
    const { fake } = setup();
    await expect(
      spendbookMiddleware().wrapGenerate({
        doGenerate: async () => {
          throw Object.assign(new Error("bad"), { name: "APICallError" });
        },
        params: {},
        model,
      }),
    ).rejects.toThrow("bad");
    await flush();
    expect(fake.events[0]).toMatchObject({ status: "error", error_type: "APICallError", model: "gpt-test" });
  });

  it("maps AI SDK provider ids and flat Anthropic usage", () => {
    expect(providerFromModel({ provider: "google.generative-ai" })).toBe("google");
    expect(providerFromModel({ provider: "google.vertex.chat" })).toBe("vertex");
    expect(providerFromModel({ provider: "amazon-bedrock" })).toBe("bedrock");
    expect(providerFromModel({ provider: "azure.chat" })).toBe("azure_openai");
    expect(vercelUsage({ inputTokens: 100, cachedInputTokens: 30 }, "anthropic").inputTokens).toBe(100);
  });
});
