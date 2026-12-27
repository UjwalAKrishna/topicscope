import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { type Options, readOptions, UsageError } from "../src/args.ts";
import { formatAddress, parseBrokerUrl } from "../src/broker-url.ts";
import { Confirmation } from "../src/confirmation.ts";
import { diffPayloads } from "../src/diff.ts";
import type { Publish } from "../src/mqtt/codec.ts";
import { DeviceNames } from "../src/names.ts";
import {
  asText,
  hexDump,
  indentJson,
  kindOf,
  previewOf,
  toNumber,
  toStored,
} from "../src/payload.ts";
import {
  encodeHeader,
  encodeLine,
  RecordingFolder,
  readRecording,
} from "../src/recording.ts";
import { summarizeRecording } from "../src/replay.ts";
import { MAX_STORED_PAYLOAD, TopicStore } from "../src/store.ts";
import { numericFields, seriesOf, View } from "../src/view.ts";
import { message } from "./helpers/broker.ts";

const stored = (value: string | Buffer) =>
  toStored(Buffer.from(value as string));

describe("payloads", () => {
  it("are told apart", () => {
    const cases: [string | Buffer, string][] = [
      ["", "empty"],
      ['{"a":1}', "json"],
      ["[]", "json"],
      ["21.5", "number"],
      ["12345678901234567890", "number"],
      ["true", "boolean"],
      ["ON", "text"],
      ["Küche", "text"],
      ["{broken", "text"],
      [Buffer.from([0xff, 0xfe]), "binary"],
      [Buffer.from([0, 1]), "binary"],
    ];
    for (const [value, kind] of cases)
      assert.equal(kindOf(stored(value)), kind);
  });

  it("are indented without touching a value", () => {
    const text =
      '{"id":12345678901234567890,"v":1.50,"e":{},"l":[1,{"a":"x, {y}\\""}],"a":1,"a":2}';
    const indented = indentJson(text);
    assert.equal(
      indented,
      `{
  "id": 12345678901234567890,
  "v": 1.50,
  "e": {},
  "l": [
    1,
    {
      "a": "x, {y}\\""
    }
  ],
  "a": 1,
  "a": 2
}`,
    );
    assert.deepEqual(JSON.parse(indented), JSON.parse(text));
  });

  it("have a preview on one line, also when cut inside a character", () => {
    assert.equal(previewOf(stored("a\n  b")), "a b");
    assert.equal(previewOf(stored(Buffer.from([0, 1, 255]))), "0x00 01 ff");
    const long = previewOf(stored(`x${"ü".repeat(1000)}`));
    assert.match(long, /^xü+\.\.\.$/);
  });

  it("have a hex dump", () => {
    assert.equal(
      hexDump(stored("0123456789abcdefg"), 1000),
      [
        "00000000  30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66  0123456789abcdef",
        "00000010  67                                               g",
      ].join("\n"),
    );
  });

  it("become numbers only when they are numbers", () => {
    const yes: [unknown, number][] = [
      [3, 3],
      [true, 1],
      ["OFF", 0],
      ["21.4 °C", 21.4],
      ["55%", 55],
      ["-1e3", -1000],
      ["230 V", 230],
    ];
    for (const [value, number] of yes) {
      assert.equal(toNumber(value)?.value, number, String(value));
    }
    for (const value of ["2026-12-28", "10.0.0.1", "12ab", "", "12:30", null]) {
      assert.equal(toNumber(value), null, String(value));
    }
  });
});

describe("diff", () => {
  it("compares JSON by field, with numbers as sent", () => {
    const diff = diffPayloads(
      stored(
        '{"id":12345678901234567890,"t":{"in":20,"out":5},"gone":1,"a.b":1,"l":[1,2]}',
      ),
      stored(
        '{"id":12345678901234567891,"t":{"in":21,"out":5},"new":null,"a.b":2,"l":[1]}',
      ),
    );
    assert.deepEqual(diff, {
      type: "json",
      same: 2,
      changes: [
        {
          field: "id",
          before: "12345678901234567890",
          after: "12345678901234567891",
        },
        { field: "t.in", before: "20", after: "21" },
        { field: "gone", before: "1", after: null },
        { field: '"a.b"', before: "1", after: "2" },
        { field: "l[1]", before: "2", after: null },
        { field: "new", before: null, after: "null" },
      ],
    });
  });

  it("compares text by line", () => {
    const diff = diffPayloads(stored("a\nb\nc\nd"), stored("a\nx\nc\nd\ne"));
    assert.equal(diff.type, "text");
    assert.deepEqual(
      diff.type === "text" && diff.lines.map((one) => one.sign + one.text),
      [" a", "-b", "+x", " c", " d", "+e"],
    );
  });

  it("compares binary by byte", () => {
    const diff = diffPayloads(
      stored(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8])),
      stored(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 9, 9])),
    );
    assert.deepEqual(diff.type === "binary" && diff.rows, [
      {
        offset: 0,
        before: "00 01 02 03 04 05 06 07",
        after: "00 01 02 03 04 05 06 07",
        changed: false,
      },
      { offset: 8, before: "08", after: "09 09", changed: true },
    ]);
  });
});

const roomy = { history: 100, memory: 64 * 1024 * 1024 };
let clock = 1000;
const put = (
  store: TopicStore,
  topic: string,
  payload: string,
  more: Partial<Publish> = {},
) => store.add(message(topic, payload, more), ++clock);

describe("store", () => {
  it("keeps the newest messages of each topic", () => {
    const store = new TopicStore({ ...roomy, history: 3 });
    for (let i = 0; i < 10; i++) put(store, "a", String(i));
    put(store, "b", "x");
    assert.deepEqual(
      store.topics.get("a")?.history.map((one) => one.data),
      ["7", "8", "9"],
    );
    assert.equal(store.topics.get("a")?.received, 10);
  });

  it("counts a change only when the payload is different", () => {
    const store = new TopicStore(roomy);
    for (const value of ["1", "1", "2", "2", "1"]) put(store, "a", value);
    assert.equal(store.topics.get("a")?.changed, 2);
    const changed = store.topics.get("a")?.history.map((one) => one.changed);
    assert.deepEqual(changed, [false, false, true, false, true]);
  });

  it("knows which topics are retained", () => {
    const store = new TopicStore(roomy);
    put(store, "a", "1", { retain: true });
    put(store, "a", "2");
    assert.equal(store.topics.get("a")?.retained, true);
    put(store, "a", "", { retain: true });
    assert.equal(store.topics.get("a")?.retained, false);
  });

  it("stays within its memory: shorter histories first, then no new topics", () => {
    const limit = 2 * 1024 * 1024;
    const store = new TopicStore({ history: 500, memory: limit });
    for (let i = 0; i < 500; i++) {
      for (let topic = 0; topic < 10; topic++) {
        put(store, `t/${topic}`, `${i}${"x".repeat(1000)}`);
      }
    }
    assert.ok(store.history < 500 && store.history >= 2);
    assert.ok(store.memory <= limit, String(store.memory));
    for (let i = 0; i < 20_000; i++) put(store, `new/${i}`, "x");
    assert.ok(store.ignored > 0);
    assert.ok(store.memory < limit * 1.1);
    assert.equal(store.topics.get("t/3")?.latest?.data.startsWith("499"), true);
  });

  it("cuts very large payloads and says so", () => {
    const store = new TopicStore(roomy);
    const size = MAX_STORED_PAYLOAD + 5;
    put(store, "big", "x".repeat(size));
    const latest = store.topics.get("big")?.latest;
    assert.equal(latest?.data.length, MAX_STORED_PAYLOAD);
    assert.equal(latest?.size, size);
  });

  it("orders changes by time and starts over at a mark", () => {
    const store = new TopicStore(roomy);
    const recent = () => [...store.recentlyChanged()].map((one) => one.path);
    for (const topic of ["a", "b", "c"]) {
      put(store, topic, "1");
      put(store, topic, "2");
    }
    put(store, "a", "3");
    assert.deepEqual(recent(), ["a", "c", "b"]);
    store.mark(clock);
    assert.deepEqual(recent(), []);
    put(store, "b", "3");
    put(store, "a", "4");
    put(store, "b", "4");
    assert.deepEqual(recent(), ["b", "a"]);
    const b = store.topics.get("b");
    assert.ok(b);
    assert.equal(store.changesOf(b), 2);
    assert.equal(store.changesBefore(b), 1);
    store.unmark();
    assert.deepEqual(recent(), ["b", "a", "c"]);
    assert.equal(store.changesOf(b), 3);
  });
});

describe("view", () => {
  const paths = (view: View) => view.tree().rows.map((row) => row.path);
  const setUp = () => {
    const store = new TopicStore(roomy);
    const names = new DeviceNames();
    for (const topic of ["b/2", "b/1", "a", "b", "/x", "b/1/deep", "c//d"]) {
      put(store, topic, "1");
    }
    return { store, names, view: new View(store, names) };
  };

  it("shows a sorted tree that opens level by level", () => {
    const { store, view } = setUp();
    assert.deepEqual(paths(view), ["", "a", "b", "c"]);
    view.patch({ toggle: "b" });
    assert.deepEqual(paths(view), ["", "a", "b", "b/1", "b/2", "c"]);
    const b = view.tree().rows[2];
    assert.equal(b?.below, 3);
    assert.equal(b?.open, true);
    assert.equal(b?.value, "1");
    put(store, "b/15", "1");
    assert.deepEqual(paths(view), ["", "a", "b", "b/1", "b/15", "b/2", "c"]);
    view.patch({ all: "open" });
    assert.equal(view.tree().total, 11);
    assert.ok(paths(view).includes("c//d"));
    view.patch({ toggle: "b", offset: 1, limit: 3 });
    assert.deepEqual(paths(view), ["/x", "a", "b"]);
  });

  it("searches by text, by filter and by device name", () => {
    const { names, view } = setUp();
    view.patch({ search: "DEEP" });
    assert.deepEqual(paths(view), ["b", "b/1", "b/1/deep"]);
    assert.equal(view.tree().matches, 1);
    view.patch({ search: "b/+" });
    assert.deepEqual(paths(view), ["b", "b/1", "b/2"]);
    names.learn(
      "homeassistant/sensor/x/config",
      '{"name":"Kettle","state_topic":"a"}',
    );
    view.patch({ search: "kettle" });
    assert.deepEqual(paths(view), ["a"]);
    view.patch({ search: "" });
    assert.deepEqual(paths(view), ["", "a", "b", "c"]);
    assert.equal(view.tree().matches, null);
  });

  it("opens the way to a topic and scrolls to it", () => {
    const { view } = setUp();
    view.patch({ limit: 2, reveal: "b/1/deep" });
    assert.ok(paths(view).includes("b/1/deep"));
  });

  it("lists what changed, with the fields, and quiet topics first on request", () => {
    const { store, view } = setUp();
    for (let i = 0; i < 5; i++) put(store, "a", String(i));
    put(store, "b", '{"on":false,"n":1}');
    store.mark(clock);
    put(store, "b", '{"on":true,"n":1}');
    put(store, "a", "9");
    const list = view.changes();
    assert.deepEqual(
      list.rows.map((row) => row.path),
      ["a", "b"],
    );
    assert.deepEqual(list.rows[1]?.changes, [
      { field: "on", before: "false", after: "true" },
    ]);
    view.patch({ quietFirst: true });
    assert.deepEqual(
      view.changes().rows.map((row) => row.path),
      ["b", "a"],
    );
  });

  it("survives a topic with thousands of levels", () => {
    const store = new TopicStore(roomy);
    put(store, "x/".repeat(5000), "1");
    const view = new View(store, new DeviceNames());
    view.patch({ all: "open" });
    assert.equal(view.tree().total, 5001);
  });

  it("finds fields to draw and their values over time", () => {
    const store = new TopicStore(roomy);
    put(store, "s", '{"t":20,"on":"ON","d":"2026-01-01","n":{"v":[1]}}');
    put(store, "s", "offline");
    put(store, "s", '{"t":21,"on":"OFF","d":"2026-01-01","n":{"v":[2]}}');
    const node = store.topics.get("s");
    assert.ok(node);
    assert.deepEqual(numericFields(node.latest?.data ?? ""), [
      "t",
      "on",
      "n.v[0]",
    ]);
    assert.deepEqual(
      seriesOf(node, "t").points.map(([, value]) => value),
      [20, 21],
    );
    assert.equal(seriesOf(node, "on").onOff, true);
    assert.equal(seriesOf(node, "t").onOff, false);
  });
});

describe("device names", () => {
  it("come from the device list of Zigbee2MQTT", () => {
    const names = new DeviceNames();
    names.learn(
      "zigbee2mqtt/bridge/devices",
      stored(
        JSON.stringify([
          {
            ieee_address: "0x00158d00018255df",
            friendly_name: "kitchen/plug",
            description: "behind the fridge",
            definition: { vendor: "Xiaomi", model: "ZNCZ02LM" },
          },
          { ieee_address: "0x1", friendly_name: "Coordinator" },
        ]),
      ),
    );
    assert.equal(
      names.get("zigbee2mqtt/kitchen/plug")?.label,
      "Xiaomi ZNCZ02LM, behind the fridge",
    );
    assert.equal(
      names.get("zigbee2mqtt/0x00158d00018255df")?.label,
      "kitchen/plug, Xiaomi ZNCZ02LM, behind the fridge",
    );
    names.enable("zigbee2mqtt", false);
    assert.equal(names.get("zigbee2mqtt/kitchen/plug"), null);
  });

  it("come from Tasmota discovery, for each prefix", () => {
    const names = new DeviceNames();
    const config = {
      dn: "Boiler",
      fn: ["Boiler", null],
      hn: "tasmota-1234",
      mac: "AABBCC001234",
      md: "Sonoff Basic",
      t: "tasmota_001234",
      ft: "%prefix%/%topic%/",
      tp: ["cmnd", "stat", "tele"],
    };
    const topic = "tasmota/discovery/AABBCC001234/config";
    names.learn(topic, stored(JSON.stringify(config)));
    for (const prefix of config.tp) {
      assert.deepEqual(names.get(`${prefix}/tasmota_001234`), {
        label: "Boiler, Sonoff Basic",
        preset: "tasmota",
      });
    }
    assert.equal(
      names.nearest("tele/tasmota_001234/SENSOR")?.label,
      "Boiler, Sonoff Basic",
    );
    assert.equal(names.nearest("tele/other/SENSOR"), null);
    names.learn(topic, "");
    assert.equal(names.get("tele/tasmota_001234"), null);
    assert.equal(names.count("tasmota"), 0);
  });

  it("come from Home Assistant discovery, long and short, one entity or a device", () => {
    const names = new DeviceNames();
    names.learn(
      "homeassistant/light/k/config",
      stored(
        '{"~":"home/lamp","name":"Light","cmd_t":"~/set","stat_t":"~/state","dev":{"ids":"1","name":"Desk lamp"}}',
      ),
    );
    assert.equal(names.get("home/lamp/set")?.label, "Desk lamp: Light");
    assert.equal(names.get("homeassistant/light/k")?.label, "Desk lamp: Light");
    names.learn(
      "homeassistant/sensor/k/config",
      stored(
        '{"name":"Power","state_topic":"home/lamp/state","device":{"name":"Desk lamp"}}',
      ),
    );
    assert.equal(names.get("home/lamp/state")?.label, "Desk lamp");
    names.learn(
      "homeassistant/device/strip/config",
      stored(
        JSON.stringify({
          dev: { ids: "s", name: "Power strip" },
          cmps: { p: { p: "sensor", name: "Power", stat_t: "strip/power" } },
          cdevs: [
            {
              ids: "s1",
              name: "Outlet 1",
              cmps: {
                o: { p: "switch", name: "Switch", cmd_t: "strip/1/set" },
              },
            },
          ],
        }),
      ),
    );
    assert.equal(names.get("strip/power")?.label, "Power strip: Power");
    assert.equal(names.get("strip/1/set")?.label, "Outlet 1: Switch");
  });

  it("ignore messages that only look like discovery", () => {
    const names = new DeviceNames();
    for (const payload of [
      "",
      "null",
      "[]",
      '{"name":"x"}',
      "\xff",
      '{"dev":1}',
    ])
      names.learn("app/config", payload);
    for (const payload of ["{}", "[1,null]", '[{"friendly_name":5}]'])
      names.learn("z/bridge/devices", payload);
    names.learn("tasmota/discovery/1/config", '{"t":"a","ft":"b","tp":[1]}');
    for (const preset of ["zigbee2mqtt", "tasmota", "homeassistant"] as const)
      assert.equal(names.count(preset), 0);
  });
});

describe("recording files", () => {
  let directory: string;
  before(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "topicscope-units-"));
  });
  after(() => rm(directory, { recursive: true, force: true }));

  const write = async (...lines: string[]) => {
    const file = path.join(directory, "x.ndjson");
    await writeFile(file, lines.join(""));
    return file;
  };
  const readAll = async (file: string) => {
    const all = [];
    for await (const one of readRecording(file)) all.push(one);
    return all;
  };

  it("give back exactly what went in", async () => {
    const messages: Publish[] = [
      message("a", "ä\n\u2028"),
      message("b", Buffer.from([0xff, 0]), { qos: 2, retain: true }),
      message("c", "", {
        properties: {
          contentType: "x",
          correlationData: "ff",
          messageExpiry: 5,
          userProperties: [["a", "b"]],
        },
      }),
    ];
    const file = await write(
      encodeHeader("h:1"),
      ...messages.map((one, i) => encodeLine(i * 1.25, one)),
    );
    const back = await readAll(file);
    assert.deepEqual(
      back.map((one) => one.message),
      messages,
    );
    assert.deepEqual(
      back.map((one) => one.t),
      [0, 1.3, 2.5],
    );
  });

  it("are refused with the number of the broken line", async () => {
    const header = encodeHeader("h:1");
    const good = '{"t":5,"topic":"a","payload":"","qos":0,"retain":false}\n';
    const cases: [string[], RegExp][] = [
      [[""], /not a topicscope recording/],
      [["hello\n"], /not a topicscope recording/],
      [['{"topicscope":2}\n'], /newer version/],
      [[header, good, "{\n"], /line 3: not valid JSON/],
      [[header, good.replace('"a"', '"a/#"')], /line 2: the topic/],
      [[header, good.replace('"qos":0', '"qos":3')], /line 2: qos/],
      [[header, good.replace('"payload":"",', "")], /line 2: .*base64/],
      [[header, good, good.replace("5", "4")], /line 3: t goes backwards/],
      [
        [header, good.replace("}", ',"properties":{"userProperties":[1]}}')],
        /line 2: userProperties/,
      ],
    ];
    for (const [lines, expected] of cases) {
      await assert.rejects(readAll(await write(...lines)), expected);
    }
  });

  it("are summed up for the plan, with command topics and without $ topics", async () => {
    const lines = ["$SYS/x", "home/lamp/set", "home/lamp", "home/lamp"].map(
      (topic, i) =>
        encodeLine(i * 1000, message(topic, "1", { retain: i > 2 })),
    );
    assert.deepEqual(
      await summarizeRecording(await write(encodeHeader("h:1"), ...lines)),
      {
        messages: 3,
        topics: 2,
        durationMs: 3000,
        retained: 1,
        skipped: 1,
        withProperties: 0,
        commandTopics: ["home/lamp/set"],
        sample: ["home/lamp/set", "home/lamp"],
      },
    );
  });

  it("cannot be used to reach other files", () => {
    const folder = new RecordingFolder(directory);
    for (const name of [
      "../x.ndjson",
      "..\\x.ndjson",
      "a/b.ndjson",
      ".x.ndjson",
      "x.txt",
      "C:x.ndjson",
      "",
    ]) {
      assert.throws(() => folder.resolve(name), /not the name/, name);
    }
    assert.ok(folder.resolve(folder.newName("cleared-", "[::1]:1883")));
  });
});

describe("confirmation", () => {
  it("needs the right token and the typed name, once, and only for the last plan", () => {
    const gate = new Confirmation<number>();
    const old = gate.offer(1, "broker.local");
    const token = gate.offer(2, "broker.local");
    assert.throws(() => gate.accept(old, "broker.local"), /no longer valid/);
    assert.throws(() => gate.accept(undefined, "broker.local"), /no longer/);
    assert.throws(() => gate.accept(token, "yes"), /type broker.local/);
    assert.throws(() => gate.accept(token, undefined), /type broker.local/);
    assert.equal(gate.accept(token, " Broker.local "), 2);
    assert.throws(() => gate.accept(token, "broker.local"), /no longer valid/);
    const cancelled = gate.offer(3, "x");
    gate.cancel();
    assert.throws(() => gate.accept(cancelled, "x"), /no longer valid/);
  });

  it("expires", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const gate = new Confirmation<number>();
    const token = gate.offer(1, "x");
    t.mock.timers.tick(5 * 60_000 + 1);
    assert.throws(() => gate.accept(token, "x"), /no longer valid/);
  });
});

describe("settings", () => {
  it("read broker addresses", () => {
    const cases: [string, object][] = [
      ["localhost", { host: "localhost", port: 1883, secure: false }],
      ["10.0.0.5:1884", { host: "10.0.0.5", port: 1884, secure: false }],
      ["mqtts://b.example", { host: "b.example", port: 8883, secure: true }],
      ["mqtt://[::1]:1", { host: "::1", port: 1, secure: false }],
      [
        "mqtt://me:p%40ss@h",
        {
          host: "h",
          port: 1883,
          secure: false,
          username: "me",
          password: "p@ss",
        },
      ],
    ];
    for (const [url, expected] of cases) {
      assert.deepEqual(parseBrokerUrl(url), expected, url);
    }
    for (const url of [
      "",
      "ws://h",
      "http://h",
      "mqtt://",
      "h/path",
      "h:99999",
    ])
      assert.throws(() => parseBrokerUrl(url), Error, url);
    assert.equal(
      formatAddress(parseBrokerUrl("mqtt://me:pw@[::1]")),
      "[::1]:1883",
    );
  });

  it("read flags and environment, and never show a password", () => {
    const options = readOptions(
      ["mqtt://me:secret@h", "--sub", "a/#", "--mqtt", "3.1.1", "--qos", "1"],
      { TOPICSCOPE_USERNAME: "other" },
    ) as Options;
    assert.equal(options.broker?.address.password, "secret");
    assert.equal(options.broker?.version, 4);
    assert.deepEqual(options.broker?.filters, ["a/#"]);
    assert.equal(options.url, "mqtt://h");
    const fromEnv = readOptions([], {
      TOPICSCOPE_URL: "mqtt://h",
      TOPICSCOPE_PASSWORD: "p",
      TOPICSCOPE_USERNAME: "u",
    }) as Options;
    assert.equal(fromEnv.broker?.address.username, "u");
    assert.equal(fromEnv.broker?.address.password, "p");
    assert.equal((readOptions([], {}) as Options).broker, null);
  });

  it("refuse what makes no sense", () => {
    for (const argv of [
      ["--nope"],
      ["a", "b"],
      ["--port", "0"],
      ["--port", "x"],
      ["--qos", "3"],
      ["--mqtt", "3"],
      ["--sub", "a#"],
      ["--ca", "does-not-exist.pem"],
      ["ws://h"],
    ]) {
      assert.throws(() => readOptions(argv, {}), UsageError, argv.join(" "));
    }
  });

  it("text stays text", () => {
    assert.equal(asText(stored("ä")), "ä");
    assert.equal(asText("\xff"), null);
  });
});
