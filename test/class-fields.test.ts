import { afterEach, describe, expect, it } from "vitest";
import { flush, record, resetForTests } from "../src/client.js";
import { getContext, mergeAttribution, withContext } from "../src/context.js";
import { setup } from "./helpers.js";

afterEach(() => resetForTests());

const ev = { provider: "vllm", model: "llama-3.1-8b", inputTokens: 10, outputTokens: 5 };

describe("service-class fields", () => {
  it("sends every field typed, from withContext", async () => {
    const { fake } = setup();
    await withContext(
      {
        customerId: "acme", serviceClass: "Subscriber ", planId: "pro_monthly", priority: 10, preemptible: false,
        poolId: "pool-a100", adapterId: "lora-acme", contractId: "ded-7", batchDeadline: new Date("2026-12-19T06:00:00Z"),
      },
      async () => record(ev),
    );
    await flush();
    const e = fake.events[0]!;
    expect(e).toMatchObject({
      customer_id: "acme", service_class: "subscriber", plan_id: "pro_monthly", priority: 10, preemptible: false,
      pool_id: "pool-a100", adapter_id: "lora-acme", contract_id: "ded-7", batch_deadline: "2026-12-19T06:00:00.000Z",
    });
    expect(typeof e.priority).toBe("number");
    expect(typeof e.preemptible).toBe("boolean");
  });

  it("keeps numbers, booleans and dates typed through nested contexts; inner values win", () => {
    withContext({ priority: 5, preemptible: true, serviceClass: "free" }, () => {
      withContext({ priority: -3, batchDeadline: "2026-12-19T08:00:00+02:00" }, () => {
        expect(getContext()).toMatchObject({ priority: -3, preemptible: true, serviceClass: "free", batchDeadline: "2026-12-19T08:00:00+02:00" });
      });
    });
    expect(mergeAttribution({ preemptible: true }, { preemptible: false }).preemptible).toBe(false);
  });

  it("a per-event attribution overrides the context", async () => {
    const { fake } = setup();
    await withContext({ serviceClass: "api", priority: 1 }, async () => record({ ...ev, attribution: { serviceClass: "internal", preemptible: true } }));
    await flush();
    expect(fake.events[0]).toMatchObject({ service_class: "internal", priority: 1, preemptible: true });
  });

  it("sends a deadline string with a timezone in UTC", async () => {
    const { fake } = setup();
    record({ ...ev, attribution: { batchDeadline: "2026-12-19T08:00:00+02:00" } });
    await flush();
    expect(fake.events[0]!.batch_deadline).toBe("2026-12-19T06:00:00.000Z");
  });

  it("leaves out values the API would refuse, and keeps the event", async () => {
    const { fake } = setup();
    const bad = {
      serviceClass: "   ", planId: "p".repeat(201), priority: 1001, poolId: "x".repeat(300),
      batchDeadline: "2026-12-19T06:00:00", // no timezone
    };
    record({ ...ev, attribution: bad });
    record({ ...ev, attribution: { priority: 2.5, batchDeadline: new Date("not a date"), preemptible: "yes" as unknown as boolean } });
    record({ ...ev, attribution: { priority: -1000, serviceClass: "c".repeat(64) } });
    await flush();
    expect(fake.events).toHaveLength(3);
    for (const k of ["service_class", "plan_id", "priority", "pool_id", "batch_deadline", "preemptible"]) {
      expect(fake.events[0]).not.toHaveProperty(k);
      expect(fake.events[1]).not.toHaveProperty(k);
    }
    expect(fake.events[2]).toMatchObject({ priority: -1000, service_class: "c".repeat(64) });
  });

  it("sends none of the fields when none are set", async () => {
    const { fake } = setup();
    record(ev);
    await flush();
    for (const k of ["service_class", "plan_id", "priority", "preemptible", "pool_id", "adapter_id", "contract_id", "batch_deadline"]) {
      expect(fake.events[0]).not.toHaveProperty(k);
    }
  });
});
