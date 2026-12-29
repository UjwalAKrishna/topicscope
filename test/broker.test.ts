/**
 * The client against a broker. By default that is aedes in this process.
 * Set TEST_BROKER_PORT to run it against another broker on this machine.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { openClient } from "../src/connection.ts";
import type { Publish, QoS } from "../src/mqtt/codec.ts";
import { clearRetained, scanRetained } from "../src/retained.ts";
import {
  connectTo,
  message,
  settingsFor,
  startBroker,
  type TestBroker,
  until,
} from "./helpers/broker.ts";

const external = process.env.TEST_BROKER_PORT;
const port = external ? Number(external) : 18620;
const newBase = () => `topicscope-test/${randomBytes(4).toString("hex")}`;
let broker: TestBroker | null = null;

before(async () => {
  if (!external) broker = await startBroker(port);
});
after(() => broker?.stop());

for (const version of [4, 5] as const) {
  describe(`MQTT ${version === 5 ? "5" : "3.1.1"}`, () => {
    it("receives what it publishes, at every QoS, byte for byte", async () => {
      const base = newBase();
      const [sender, receiver] = await Promise.all([
        connectTo(port, version),
        connectTo(port, version),
      ]);
      const seen: Publish[] = [];
      receiver.on("message", (one) => seen.push(one));
      assert.deepEqual(await receiver.subscribe([`${base}/#`], 2), []);
      const payload = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
      for (const qos of [0, 1, 2] as QoS[]) {
        await sender.publish(message(`${base}/ä ${qos}`, payload, { qos }));
      }
      await sender.publish(message(`${base}/empty`, ""));
      await sender.publish(message(`${base}/big`, Buffer.alloc(300_000, 7)));
      await until("five messages", () => seen.length >= 5);
      seen.sort((a, b) => (a.topic < b.topic ? -1 : 1));
      const byTopic = new Map(seen.map((one) => [one.topic, one]));
      for (const qos of [0, 1, 2]) {
        const one = byTopic.get(`${base}/ä ${qos}`);
        assert.deepEqual(one?.payload, payload);
        assert.equal(one?.qos, qos);
      }
      assert.equal(byTopic.get(`${base}/empty`)?.payload.length, 0);
      assert.deepEqual(
        byTopic.get(`${base}/big`)?.payload,
        Buffer.alloc(300_000, 7),
      );
      assert.equal(seen.length, 5);
      await Promise.all([sender.end(), receiver.end()]);
    });

    it("keeps many QoS 1 and 2 messages apart", async () => {
      const base = newBase();
      const client = await connectTo(port, version);
      const seen = new Set<string>();
      client.on("message", (one) => seen.add(one.payload.toString()));
      await client.subscribe([`${base}/#`], 2);
      await Promise.all(
        Array.from({ length: 300 }, (_, i) =>
          client.publish(
            message(`${base}/${i % 7}`, String(i), {
              qos: ((i % 2) + 1) as QoS,
            }),
          ),
        ),
      );
      try {
        await until("300 messages", () => seen.size === 300);
      } catch {
        const missing = Array.from({ length: 300 }, (_, i) => String(i));
        assert.deepEqual(
          missing.filter((one) => !seen.has(one)),
          [],
          "missing messages",
        );
      }
      await client.end();
    });

    it("finds retained messages and clears them", async () => {
      const base = newBase();
      const sender = await connectTo(port, version);
      const topics = Array.from({ length: 50 }, (_, i) => `${base}/r/${i}`);
      for (const topic of topics) {
        await sender.publish(message(topic, "x", { retain: true, qos: 1 }));
      }
      await sender.publish(
        message(`${base}/other`, "keep", { retain: true, qos: 1 }),
      );
      const scan = async (filter: string) => {
        const client = await connectTo(port, version);
        try {
          return await scanRetained(client, filter, { quietMs: 400 });
        } finally {
          await client.end();
        }
      };
      const found = await scan(`${base}/r/#`);
      assert.deepEqual([...found.keys()].sort(), [...topics].sort());
      let last = 0;
      await clearRetained(
        sender,
        topics,
        new AbortController().signal,
        (done) => {
          last = done;
        },
      );
      assert.equal(last, 50);
      assert.deepEqual(
        [...(await scan(`${base}/#`)).keys()],
        [`${base}/other`],
      );
      await clearRetained(
        sender,
        [`${base}/other`],
        new AbortController().signal,
        () => {},
      );
      await sender.end();
    });
  });
}

describe("a large number of retained messages", () => {
  it("arrives completely", { timeout: 120_000 }, async () => {
    const total = 20_000;
    const base = newBase();
    const sender = await connectTo(port, 5);
    const topics = Array.from({ length: total }, (_, i) => `${base}/${i}`);
    const sendAll = async (payload: string) => {
      for (let i = 0; i < total; i += 500) {
        await Promise.all(
          topics
            .slice(i, i + 500)
            .map((topic) =>
              sender.publish(message(topic, payload, { qos: 1, retain: true })),
            ),
        );
      }
    };
    await sendAll("value");
    for (const version of [4, 5] as const) {
      const receiver = await connectTo(port, version);
      const found = await scanRetained(receiver, `${base}/#`);
      assert.equal(found.size, total);
      await receiver.end();
    }
    await sendAll("");
    await sender.end();
  });
});

describe("MQTT 5 only", () => {
  it("carries properties and the retain flag of live messages", async () => {
    const base = newBase();
    const client = await connectTo(port, 5);
    const seen: Publish[] = [];
    client.on("message", (one) => seen.push(one));
    await client.subscribe([`${base}/#`], 1);
    const properties = {
      payloadFormat: 1,
      contentType: "application/json",
      responseTopic: `${base}/answer`,
      correlationData: "0102ff",
      userProperties: [
        ["unit", "°C"],
        ["unit", "K"],
      ] as [string, string][],
    };
    await client.publish(
      message(`${base}/p`, "{}", { qos: 1, retain: true, properties }),
    );
    await until("the message", () => seen.length === 1);
    assert.equal(seen[0]?.retain, true);
    assert.deepEqual(seen[0]?.properties, properties);
    await client.publish(message(`${base}/p`, "", { qos: 1, retain: true }));
    await client.end();
  });

  it("is chosen when the version is left open", async () => {
    const client = await openClient(settingsFor(port));
    assert.equal(client.version, 5);
    await client.end();
  });
});
