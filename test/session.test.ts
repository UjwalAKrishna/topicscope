/** The whole server over its HTTP API, connected to an in-process broker. */
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http, { type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { MqttClient } from "../src/mqtt/client.ts";
import type { Publish } from "../src/mqtt/codec.ts";
import { encodeHeader, encodeLine, RecordingFolder } from "../src/recording.ts";
import { scanRetained } from "../src/retained.ts";
import { Session } from "../src/session.ts";
import type {
  ClearPlan,
  Diff,
  Frame,
  Message,
  ReplayPlan,
  Series,
  Status,
} from "../src/types.ts";
import { UiServer } from "../src/ui-server.ts";
import {
  connectTo,
  message,
  startBroker,
  type TestBroker,
  until,
} from "./helpers/broker.ts";

const BROKER = 18630;
const UI = 18631;
const UI_READ_ONLY = 18632;

let directory: string;
let broker: TestBroker;
let session: Session;
const servers: Server[] = [];
let device: MqttClient;

async function startUi(port: number, readOnly: boolean): Promise<Session> {
  const one = new Session({
    version: "test",
    readOnly,
    limits: { history: 50, memory: 64 * 1024 * 1024 },
    recordings: new RecordingFolder(directory),
    scan: { quietMs: 250 },
  });
  const server = new UiServer({
    session: one,
    tls: {},
    allowedHosts: ["scope.lan"],
    defaults: { url: "", filters: ["#"] },
  }).createServer();
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  servers.push(server);
  return one;
}

interface Answer<T> {
  status: number;
  body: T & { error?: string };
}

async function call<T = object>(
  method: string,
  route: string,
  body?: unknown,
  port = UI,
): Promise<Answer<T>> {
  const response = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
    method,
    ...(body !== undefined
      ? {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  return {
    status: response.status,
    body: (await response.json()) as T & { error?: string },
  };
}
const post = <T = object>(route: string, body: unknown = {}, port = UI) =>
  call<T>("POST", route, body, port);

const CONNECT = {
  url: `mqtt://127.0.0.1:${BROKER}`,
  version: "auto",
  filters: ["#"],
  qos: 1,
};

/** Reads the event stream of one tab and keeps the newest state of every part. */
async function openTab(port = UI) {
  const response = await fetch(`http://127.0.0.1:${port}/api/stream`);
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const state: Partial<Frame> = {};
  let id = "";
  let frames = 0;
  let pending = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      pending += decoder.decode(value, { stream: true });
      const events = pending.split("\n\n");
      pending = events.pop() ?? "";
      for (const event of events) {
        const data = JSON.parse(event.slice(event.indexOf("data: ") + 6));
        if (event.startsWith("event: view")) id = data;
        else {
          frames++;
          Object.assign(state, data);
        }
      }
    }
  })().catch(() => {});
  await until("the first frame", () => state.status);
  return {
    state,
    id,
    frames: () => frames,
    patch: async (patch: object) => {
      const answer = await post<Frame>("view", { id, ...patch });
      Object.assign(state, answer.body);
      return answer;
    },
    close: async () => {
      await reader.cancel();
      await reading;
    },
  };
}

const jobDone = (one = session) =>
  until("the job", () => one.status.job && one.status.job.phase !== "running");

async function retainedOnBroker(): Promise<string[]> {
  const client = await connectTo(BROKER);
  const found = await scanRetained(client, "#", { quietMs: 250 });
  await client.end();
  return [...found.keys()].sort();
}

before(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "topicscope-session-"));
  broker = await startBroker(BROKER);
  session = await startUi(UI, false);
  device = await connectTo(BROKER);
  const answer = await post("connect", CONNECT);
  assert.equal(answer.status, 200);
  await until(
    "connection",
    () => session.status.connection.phase === "connected",
  );
});

after(async () => {
  await device.end();
  await session.close();
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  await broker.stop();
  await rm(directory, { recursive: true, force: true });
});

describe("what a tab sees", () => {
  it("gets the tree, the changes and the details as they happen", async () => {
    const tab = await openTab();
    await device.publish(message("live/a", '{"v":1}', { qos: 1 }));
    await device.publish(message("live/a", '{"v":2}', { qos: 1 }));
    await device.publish(message("live/b", "x", { qos: 1 }));
    await until("the tree", () =>
      tab.state.tree?.rows.some((row) => row.path === "live"),
    );
    await tab.patch({ toggle: "live", topic: "live/a" });
    assert.deepEqual(
      tab.state.tree?.rows
        .filter((row) => row.depth === 1)
        .map((row) => [row.path, row.value]),
      [
        ["live/a", '{"v":2}'],
        ["live/b", "x"],
      ],
    );
    assert.deepEqual(tab.state.detail?.fields, ["v"]);
    assert.equal(tab.state.detail?.history.length, 2);
    await tab.patch({ tab: "changes" });
    assert.deepEqual(tab.state.changes?.rows[0]?.changes, [
      { field: "v", before: "1", after: "2" },
    ]);
    await device.publish(message("live/a", '{"v":3}', { qos: 1 }));
    await until("the push", () => tab.state.detail?.history.length === 3);
    await tab.close();
  });

  it("is quiet when nothing happens", async () => {
    const tab = await openTab();
    // The message rate goes back to zero within two seconds; after that nothing is left to say.
    await until("a second without a frame", async () => {
      const before = tab.frames();
      await new Promise((resolve) => setTimeout(resolve, 1100));
      return tab.frames() === before;
    });
    await tab.close();
  });

  it("can ask for a message, a diff and a series", async () => {
    await device.publish(message("ask/x", "20.5 °C", { qos: 1 }));
    await device.publish(message("ask/x", "21 °C", { qos: 1 }));
    await until(
      "both",
      () => session.store.topics.get("ask/x")?.history.length === 2,
    );
    const history = session.store.topics.get("ask/x")?.history ?? [];
    const [a, b] = history.map((one) => one.seq);
    const one = await call<Message>("GET", `message?topic=ask/x&seq=${b}`);
    assert.equal(one.body.text, "21 °C");
    assert.match(one.body.hex, /^00000000 {2}32 31 20 c2 b0 43/);
    const diff = await call<Diff>("GET", `diff?topic=ask/x&a=${a}&b=${b}`);
    assert.equal(diff.body.equal, false);
    assert.equal(diff.body.type, "text");
    const series = await call<Series>("GET", "series?topic=ask/x&field=");
    assert.deepEqual(
      series.body.points.map(([, value]) => value),
      [20.5, 21],
    );
    assert.equal((await call("GET", "message?topic=no&seq=1")).status, 404);
    assert.equal((await call("GET", "message?topic=ask/x&seq=0")).status, 404);
  });
});

describe("record and replay", () => {
  const seen: {
    topic: string;
    payload: string;
    retain: boolean;
    at: number;
  }[] = [];
  let listener: MqttClient;
  let file: string;

  before(async () => {
    listener = await connectTo(BROKER);
    listener.on("message", (one: Publish) =>
      seen.push({
        topic: one.topic,
        payload: one.payload.toString("latin1"),
        retain: one.retain,
        at: performance.now(),
      }),
    );
  });
  after(() => listener.end());

  it("records with the retained state and the time between messages", async () => {
    await device.publish(
      message("rec/state", "retained", { qos: 1, retain: true }),
    );
    await until("it", () => session.store.topics.has("rec/state"));
    const started = await post<{ name: string }>("record/start", {
      snapshot: true,
    });
    assert.equal(started.status, 200);
    assert.equal(
      (await post("record/start", { snapshot: true })).status,
      409,
      "only one at a time",
    );
    await device.publish(message("rec/a", "1", { qos: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    await device.publish(
      message("rec/set", Buffer.from([0xff, 0]), {
        qos: 1,
        properties: { userProperties: [["k", "v"]] },
      }),
    );
    await until("the last", () => session.store.topics.has("rec/set"));
    await post("record/stop");
    file = started.body.name;
    const lines = (await readFile(path.join(directory, file), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(lines[0].topicscope, 1);
    assert.equal(lines[0].broker, `127.0.0.1:${BROKER}`);
    const state = lines.find((line) => line.topic === "rec/state");
    assert.deepEqual([state.t, state.retain], [0, true]);
    const set = lines.at(-1);
    assert.equal(set.base64, "/wA=");
    assert.deepEqual(set.properties, { userProperties: [["k", "v"]] });
  });

  it("sends nothing without the right confirmation", async () => {
    await listener.subscribe(["rec/#"], 1);
    await until("the retained one", () => seen.length === 1);
    seen.length = 0;
    const plan = await post<ReplayPlan>("replay/plan", {
      file,
      keepRetain: false,
    });
    assert.equal(plan.status, 200);
    assert.equal(plan.body.confirm, "127.0.0.1");
    assert.equal(plan.body.target, `127.0.0.1:${BROKER}`);
    assert.deepEqual(plan.body.commandTopics, ["rec/set"]);
    assert.ok(plan.body.durationMs >= 390);
    const { token } = plan.body;
    const attempts = [
      {},
      { token },
      { confirm: "127.0.0.1" },
      { token, confirm: "" },
      { token, confirm: "yes" },
      { token, confirm: true },
      { token: "0".repeat(32), confirm: "127.0.0.1" },
    ];
    for (const attempt of attempts) {
      const answer = await post("replay/start", attempt);
      assert.equal(answer.status, 409, JSON.stringify(attempt));
    }
    // A plan for a replay does not allow a clear. It is spent by the attempt.
    assert.equal(
      (await post("clear/start", { token, confirm: "127.0.0.1" })).status,
      409,
    );
    assert.equal(
      (await post("replay/start", { token, confirm: "127.0.0.1" })).status,
      409,
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.deepEqual(seen, []);
    assert.equal(session.status.job, null);
  });

  it("replays at the original speed, without the retain flag unless asked", async () => {
    const run = async (keepRetain: boolean) => {
      seen.length = 0;
      const { body } = await post<ReplayPlan>("replay/plan", {
        file,
        keepRetain,
      });
      const begin = performance.now();
      const start = await post("replay/start", {
        token: body.token,
        confirm: body.confirm,
      });
      assert.equal(start.status, 200);
      await jobDone();
      assert.equal(session.status.job?.phase, "done");
      assert.equal(session.status.job?.done, body.messages);
      await until("all", () => seen.some((one) => one.topic === "rec/set"));
      const at = (topic: string) => seen.find((one) => one.topic === topic);
      // The last message may come late on a busy machine, but never before its time.
      const took = (at("rec/set")?.at ?? 0) - begin;
      assert.ok(
        took >= body.durationMs - 1 && took < body.durationMs + 5000,
        `${took} ms instead of ${body.durationMs} ms`,
      );
      assert.ok(
        (at("rec/a")?.at ?? Number.POSITIVE_INFINITY) <
          (at("rec/set")?.at ?? 0),
      );
      assert.equal(at("rec/set")?.payload, "\xff\0");
      return at("rec/state")?.retain;
    };
    assert.equal(await run(false), false);
    assert.equal(await run(true), true);
  });

  it("can be stopped in the middle", async () => {
    const long = "2026-01-01T00-00-00-000-long.ndjson";
    await writeFile(
      path.join(directory, long),
      encodeHeader("x") +
        encodeLine(0, message("long/1", "1")) +
        encodeLine(60_000, message("long/2", "2")),
    );
    const start = async () => {
      const { body } = await post<ReplayPlan>("replay/plan", {
        file: long,
        keepRetain: false,
      });
      return post("replay/start", { token: body.token, confirm: body.confirm });
    };
    await start();
    await until("the first message", () => session.status.job?.done === 1);
    const second = await post("replay/plan", { file: long, keepRetain: false });
    assert.match(second.body.error ?? "", /running/);
    await post("job/stop");
    await jobDone();
    assert.deepEqual(
      [session.status.job?.phase, session.status.job?.done],
      ["stopped", 1],
    );
    await post("job/dismiss");
    assert.equal(session.status.job, null);
  });

  it("fails when the connection is lost on the way, and does not go on later", async () => {
    const cut = "2026-01-01T00-00-00-000-cut.ndjson";
    await writeFile(
      path.join(directory, cut),
      encodeHeader("x") +
        encodeLine(0, message("cut/1", "1")) +
        encodeLine(3000, message("cut/2", "2")),
    );
    const { body } = await post<ReplayPlan>("replay/plan", {
      file: cut,
      keepRetain: false,
    });
    await post("replay/start", { token: body.token, confirm: body.confirm });
    await until("the first message", () => session.status.job?.done === 1);
    broker.drop();
    await jobDone();
    assert.equal(session.status.job?.phase, "failed");
    assert.equal(session.status.job?.done, 1);
    await until(
      "return",
      () => session.status.connection.phase === "connected",
    );
    assert.equal(session.store.topics.has("cut/2"), false);
    device = await connectTo(BROKER);
    listener = await connectTo(BROKER);
  });

  it("voids a plan when the connection was lost in between", async () => {
    const { body } = await post<ReplayPlan>("replay/plan", {
      file,
      keepRetain: false,
    });
    const topics = session.status.topics;
    broker.drop();
    await until("loss", () => session.status.connection.phase !== "connected");
    assert.equal(
      (await post("replay/plan", { file, keepRetain: false })).status,
      409,
    );
    await until(
      "return",
      () => session.status.connection.phase === "connected",
    );
    assert.ok(session.status.topics >= topics, "the history is still there");
    const late = await post("replay/start", {
      token: body.token,
      confirm: body.confirm,
    });
    assert.match(late.body.error ?? "", /no longer valid/);
    device = await connectTo(BROKER);
    listener = await connectTo(BROKER);
  });

  it("imports, lists, serves and deletes files, and refuses broken ones", async () => {
    const send = (text: string, type = "application/x-ndjson") =>
      fetch(`http://127.0.0.1:${UI}/api/import`, {
        method: "POST",
        headers: { "content-type": type },
        body: text,
      });
    const good = encodeHeader("x") + encodeLine(0, message("a", "1"));
    const before = (await readdir(directory)).length;
    assert.equal((await send("nonsense")).status, 400);
    assert.equal((await send(good, "text/plain")).status, 415);
    assert.equal((await readdir(directory)).length, before, "nothing is left");
    const answer = await send(good);
    const { name } = (await answer.json()) as { name: string };
    const list = await call<{ name: string }[]>("GET", "recordings");
    assert.ok(list.body.some((one) => one.name === name));
    const download = await fetch(
      `http://127.0.0.1:${UI}/api/recordings/${name}`,
    );
    assert.equal(await download.text(), good);
    assert.equal((await call("DELETE", `recordings/${name}`)).status, 200);
    assert.equal((await call("DELETE", `recordings/${name}`)).status, 404);
    for (const bad of ["..%2F..%2Fpackage.json", "x.txt"]) {
      assert.equal((await call("GET", `recordings/${bad}`)).status, 404);
    }
  });
});

describe("clearing retained messages", () => {
  const clear = async (filter: string, backup = true) => {
    const plan = await post<ClearPlan>("clear/plan", { filter, backup });
    assert.equal(plan.status, 200, plan.body.error);
    const start = await post("clear/start", {
      token: plan.body.token,
      confirm: plan.body.confirm,
    });
    assert.equal(start.status, 200, start.body.error);
    await jobDone();
    return plan.body;
  };

  it("removes what matches, keeps the rest, and can be undone from the backup", async () => {
    for (const topic of ["old/1", "old/2", "old/deep/3", "keep/1"]) {
      await device.publish(message(topic, topic, { qos: 1, retain: true }));
    }
    const before = await retainedOnBroker();
    const plan = await post<ClearPlan>("clear/plan", {
      filter: "old/#",
      backup: true,
    });
    assert.deepEqual(plan.body.topics, ["old/1", "old/2", "old/deep/3"]);
    assert.deepEqual(
      await retainedOnBroker(),
      before,
      "a plan changes nothing",
    );
    const refused = await post("clear/start", {
      token: plan.body.token,
      confirm: "old/#",
    });
    assert.equal(refused.status, 409);
    assert.deepEqual(await retainedOnBroker(), before);

    await clear("old/#");
    assert.match(session.status.job?.text ?? "", /Cleared 3 of 3/);
    assert.deepEqual(session.status.job?.left, []);
    assert.deepEqual(
      await retainedOnBroker(),
      before.filter((topic) => !topic.startsWith("old/")),
    );

    const backup = (await readdir(directory)).find((name) =>
      name.startsWith("cleared-"),
    );
    assert.ok(backup);
    const { body } = await post<ReplayPlan>("replay/plan", {
      file: backup,
      keepRetain: true,
    });
    assert.equal(body.retained, 3);
    await post("replay/start", { token: body.token, confirm: body.confirm });
    await jobDone();
    assert.deepEqual(await retainedOnBroker(), before);
  });

  it("reports what the broker did not let go", async () => {
    broker.aedes.authorizePublish = (_client, packet, done) =>
      done(packet.topic === "keep/1" ? new Error("not allowed") : null);
    try {
      await device.publish(message("free/1", "x", { qos: 1, retain: true }));
      const files = (await readdir(directory)).length;
      const plan = await clear("+/1", false);
      assert.ok(plan.topics.includes("free/1"));
      assert.deepEqual(session.status.job?.left, ["keep/1"]);
      assert.match(session.status.job?.text ?? "", /still has 1/);
      assert.equal((await readdir(directory)).length, files, "no backup");
    } finally {
      broker.aedes.authorizePublish = (_client, _packet, done) => done(null);
    }
  });

  it("refuses broken filters and the topics of the broker", async () => {
    for (const filter of ["", "a#", "$SYS/#"]) {
      const answer = await post("clear/plan", { filter, backup: true });
      assert.equal(answer.status, 409, filter);
    }
  });
});

describe("--read-only", () => {
  it("refuses replay and clear", async () => {
    const other = await startUi(UI_READ_ONLY, true);
    await post("connect", CONNECT, UI_READ_ONLY);
    await until(
      "connection",
      () => other.status.connection.phase === "connected",
    );
    const requests: [string, object][] = [
      ["replay/plan", { file: "a.ndjson", keepRetain: false }],
      ["clear/plan", { filter: "#", backup: true }],
      ["replay/start", { token: "x", confirm: "127.0.0.1" }],
      ["clear/start", { token: "x", confirm: "127.0.0.1" }],
    ];
    for (const [route, body] of requests) {
      const answer = await post(route, body, UI_READ_ONLY);
      assert.equal(answer.status, 409);
      assert.match(answer.body.error ?? "", /read-only/);
    }
    await other.close();
  });
});

describe("the web server", () => {
  /** fetch does not allow these headers to be set. */
  const raw = (
    headers: http.OutgoingHttpHeaders,
    method = "GET",
    route = "/",
  ) =>
    new Promise<number>((resolve, reject) => {
      http
        .request(
          { host: "127.0.0.1", port: UI, path: route, method, headers },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        )
        .on("error", reject)
        .end(method === "POST" ? '{"on":false}' : undefined);
    });

  it("only answers to its own names", async () => {
    const cases: [string, number][] = [
      [`localhost:${UI}`, 200],
      [`127.0.0.1:${UI}`, 200],
      [`[::1]:${UI}`, 200],
      ["192.168.1.5", 200],
      ["scope.lan", 200],
      ["evil.example", 403],
      ["localhost.evil.example", 403],
    ];
    for (const [host, status] of cases) {
      assert.equal(await raw({ host }), status, host);
    }
  });

  it("refuses requests from other origins and forms", async () => {
    const host = `localhost:${UI}`;
    const type = { "content-type": "application/json" };
    const mark = "/api/mark";
    assert.equal(
      await raw({ host, ...type, origin: `http://${host}` }, "POST", mark),
      200,
    );
    assert.equal(
      await raw({ host, ...type, origin: "http://evil.example" }, "POST", mark),
      403,
    );
    assert.equal(
      await raw({ host, ...type, origin: "null" }, "POST", mark),
      403,
    );
    assert.equal(await raw({ host }, "POST", mark), 415);
  });

  it("checks what it is sent", async () => {
    const bad: [string, unknown][] = [
      ["connect", { ...CONNECT, url: "ws://x" }],
      ["connect", { ...CONNECT, filters: [] }],
      ["connect", { ...CONNECT, filters: ["a#"] }],
      ["connect", { ...CONNECT, qos: 3 }],
      ["connect", { ...CONNECT, version: 3 }],
      ["preset", { preset: "x", enabled: true }],
      ["record/start", {}],
      ["mark", []],
    ];
    for (const [route, body] of bad) {
      assert.equal((await post(route, body)).status, 400, route);
    }
    assert.equal((await post("view", { id: "x" })).status, 410);
    assert.equal((await post("nope")).status, 404);
    assert.equal(session.status.connection.phase, "connected");
  });

  it("never sends the password back", async () => {
    await post("connect", {
      ...CONNECT,
      username: "me",
      password: "very-secret",
    });
    await until(
      "connection",
      () => session.status.connection.phase === "connected",
    );
    const tab = await openTab();
    const status = tab.state.status as Status;
    assert.equal(status.connection.broker, `127.0.0.1:${BROKER}`);
    assert.ok(!JSON.stringify(tab.state).includes("very-secret"));
    await tab.close();
  });
});
