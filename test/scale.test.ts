/** 100,000 retained topics, from the broker to the rows a page asks for. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { RecordingFolder } from "../src/recording.ts";
import { Session } from "../src/session.ts";
import type { ViewPatch } from "../src/types.ts";
import { View } from "../src/view.ts";
import {
  connectTo,
  message,
  settingsFor,
  startBroker,
  type TestBroker,
  until,
} from "./helpers/broker.ts";

const TOPICS = 100_000;
/** Far above what was measured, because CI machines are slow and shared. */
const FRAME_BUDGET_MS = 1000;

describe("100,000 topics", () => {
  let broker: TestBroker;
  let session: Session;

  before(async () => {
    broker = await startBroker(18660);
    for (let i = 0; i < TOPICS; i++) {
      const topic =
        i % 2 === 0
          ? `site/${i % 40}/line/${i % 1000}/machine/${i}/state`
          : `flat/device-${i}`;
      await new Promise<void>((resolve, reject) =>
        broker.aedes.publish(
          {
            cmd: "publish",
            topic,
            payload: Buffer.from(JSON.stringify({ n: i, ok: true })),
            qos: 0,
            retain: true,
            dup: false,
          },
          (error) => (error ? reject(error) : resolve()),
        ),
      );
    }
    session = new Session({
      version: "test",
      readOnly: true,
      limits: { history: 500, memory: 256 * 1024 * 1024 },
      recordings: new RecordingFolder("unused"),
    });
  });
  after(async () => {
    await session.close();
    await broker.stop();
  });

  it("arrive completely and stay quick to open, search and scroll", async (t) => {
    const start = performance.now();
    await session.connect(settingsFor(18660));
    await until("all topics", () => session.status.topics === TOPICS, 60_000);
    t.diagnostic(`received in ${Math.round(performance.now() - start)} ms`);
    t.diagnostic(
      `memory estimate ${Math.round(session.status.memory / 1024 / 1024)} MB`,
    );
    assert.equal(session.status.ignored, 0);
    assert.equal(session.status.history, 500);

    const view = new View(session.store, session.names);
    view.patch({ limit: 80 });
    const timed = (what: string, patch: ViewPatch) => {
      // Processor time, because other programs on the machine must not fail the test.
      const begin = process.cpuUsage();
      view.patch(patch);
      const window = view.tree();
      const { user, system } = process.cpuUsage(begin);
      const took = (user + system) / 1000;
      t.diagnostic(`${what}: ${took.toFixed(1)} ms`);
      assert.ok(took < FRAME_BUDGET_MS, `${what} took ${took} ms`);
      assert.ok(window.rows.length <= 80);
      return window;
    };
    assert.equal(timed("first frame", {}).total, 2);
    assert.equal(
      timed("open a level with 50,000 topics", { toggle: "flat" }).total,
      50_002,
    );
    assert.ok(timed("open everything", { all: "open" }).total > 150_000);
    timed("scroll to the end", { offset: 1_000_000 });
    assert.equal(timed("search", { search: "device-77777" }).matches, 1);
    timed("search with a filter", { search: "site/+/line/8/#" });
    timed("back to everything", { search: "" });

    const sender = await connectTo(18660);
    await sender.publish(message("aaa/new", "1", { qos: 1 }));
    await until("the new topic", () => session.store.topics.has("aaa/new"));
    await sender.end();
    const { rows } = timed("a new topic arrives", { offset: 0 });
    assert.equal(rows[0]?.path, "aaa");
  });
});
