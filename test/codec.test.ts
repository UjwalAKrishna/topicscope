import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  encodeConnect,
  encodePublish,
  encodeSubscribe,
  encodeVarint,
  type Incoming,
  Parser,
  ProtocolError,
  type Publish,
} from "../src/mqtt/codec.ts";
import {
  isValidFilter,
  isValidTopic,
  topicMatcher,
} from "../src/mqtt/topics.ts";

const hex = (text: string) => Buffer.from(text.replace(/\s/g, ""), "hex");
const LIMIT = 1024 * 1024;

describe("packet encoding", () => {
  it("writes lengths as in the specification", () => {
    const cases: [number, string][] = [
      [0, "00"],
      [127, "7f"],
      [128, "8001"],
      [16_383, "ff7f"],
      [16_384, "808001"],
      [268_435_455, "ffffff7f"],
    ];
    for (const [value, bytes] of cases) {
      assert.equal(encodeVarint(value).toString("hex"), bytes);
    }
  });

  it("writes CONNECT for both versions", () => {
    const options = { clientId: "ab", keepAlive: 30, maximumPacketSize: 256 };
    assert.deepEqual(
      encodeConnect({ ...options, version: 4 }),
      hex("10 0e 0004 4d515454 04 02 001e 0002 6162"),
    );
    assert.deepEqual(
      encodeConnect({ ...options, version: 5, username: "u", password: "p" }),
      hex(
        "10 1a 0004 4d515454 05 c2 001e 05 27 00000100 0002 6162 0001 75 0001 70",
      ),
    );
  });

  it("asks for retain as published with MQTT 5 only", () => {
    assert.deepEqual(
      encodeSubscribe(4, 1, ["#"], 1),
      hex("82 06 0001 0001 23 01"),
    );
    assert.deepEqual(
      encodeSubscribe(5, 1, ["#"], 1),
      hex("82 07 0001 00 0001 23 09"),
    );
  });

  it("refuses a topic that is too long for its length field", () => {
    const topic = "a".repeat(65_536);
    assert.throws(
      () =>
        encodePublish(
          4,
          { topic, payload: Buffer.alloc(0), qos: 0, retain: false },
          0,
        ),
      ProtocolError,
    );
  });
});

describe("packet parsing", () => {
  const full: Publish = {
    topic: "a/ä",
    payload: Buffer.from([0, 255, 10]),
    qos: 1,
    retain: true,
    properties: {
      payloadFormat: 0,
      messageExpiry: 60,
      contentType: "x/y",
      responseTopic: "r",
      correlationData: "00ff",
      userProperties: [
        ["k", "1"],
        ["k", "2"],
      ],
    },
  };

  it("gives the same packets wherever the stream is cut", () => {
    const stream = Buffer.concat([
      hex("20 03 00 00 00"),
      encodePublish(5, full, 7),
      hex("d0 00"),
      encodePublish(
        5,
        { topic: "b", payload: Buffer.alloc(300, 1), qos: 0, retain: false },
        0,
      ),
      hex("40 02 0007"),
    ]);
    const whole = new Parser(5, LIMIT).push(stream);
    assert.deepEqual(
      whole.map((one) => one.type),
      ["connack", "publish", "pingresp", "publish", "puback"],
    );
    assert.deepEqual(whole[1], { type: "publish", id: 7, message: full });
    for (let cut = 1; cut < stream.length; cut++) {
      const parser = new Parser(5, LIMIT);
      const parts = [
        ...parser.push(stream.subarray(0, cut)),
        ...parser.push(stream.subarray(cut)),
      ];
      assert.deepEqual(parts, whole, `cut at ${cut}`);
    }
    const bytewise = new Parser(5, LIMIT);
    const single: Incoming[] = [];
    for (const byte of stream)
      single.push(...bytewise.push(Buffer.from([byte])));
    assert.deepEqual(single, whole);
  });

  it("skips a packet over the limit and goes on behind it", () => {
    const big = encodePublish(
      4,
      { topic: "big", payload: Buffer.alloc(5000), qos: 0, retain: false },
      0,
    );
    const stream = Buffer.concat([hex("d0 00"), big, hex("d0 00")]);
    for (const size of [1, 7, 4096, stream.length]) {
      const parser = new Parser(4, 1000);
      const types: string[] = [];
      for (let at = 0; at < stream.length; at += size) {
        const packets = parser.push(stream.subarray(at, at + size));
        types.push(...packets.map((one) => one.type));
      }
      assert.deepEqual(types, ["pingresp", "oversize", "pingresp"]);
    }
  });

  it("reads limits and the reason from CONNACK", () => {
    const [ack] = new Parser(5, LIMIT).push(
      hex("20 14 00 87 11 21 0005 24 01 25 00 27 00000400 1f 0002 6e6f"),
    );
    assert.deepEqual(ack, {
      type: "connack",
      code: 0x87,
      receiveMaximum: 5,
      maximumQoS: 1,
      retainAvailable: false,
      maximumPacketSize: 1024,
      reason: "no",
    });
  });

  it("throws on malformed input instead of guessing", () => {
    const broken = [
      "30 ff ff ff ff 01", // length with five bytes
      "36 05 0001 61 0001", // QoS 3
      "30 02 0009", // topic longer than the packet
      "30 05 0001 61 01 7f", // unknown property
      "f0 00", // AUTH was never asked for
    ];
    for (const bytes of broken) {
      assert.throws(
        () => new Parser(5, LIMIT).push(hex(bytes)),
        ProtocolError,
        bytes,
      );
    }
  });
});

describe("topics and filters", () => {
  it("matches like a broker", () => {
    const cases: [string, string, boolean][] = [
      ["#", "a/b", true],
      ["#", "$SYS/uptime", false],
      ["+/uptime", "$SYS/uptime", false],
      ["$SYS/#", "$SYS/uptime", true],
      ["a/#", "a", true],
      ["a/#", "ab", false],
      ["a/+", "a", false],
      ["a/+", "a/", true],
      ["a/+/c", "a/b/c", true],
      ["a/+/c", "a/b/d/c", false],
      ["+", "/a", false],
      ["/+", "/a", true],
      ["a/b", "a/b", true],
      ["a/b", "a/b/c", false],
    ];
    for (const [filter, topic, expected] of cases) {
      assert.equal(topicMatcher(filter)(topic), expected, `${filter} ${topic}`);
    }
  });

  it("checks names and filters", () => {
    for (const filter of ["#", "+", "a/+/b", "/", "a//#"]) {
      assert.ok(isValidFilter(filter), filter);
    }
    for (const filter of ["", "a#", "#/a", "a+/b", "a\0"]) {
      assert.ok(!isValidFilter(filter), filter);
    }
    assert.ok(isValidTopic("/a b/ä"));
    for (const topic of ["", "a/+", "#", "a\0", "x".repeat(65_536)]) {
      assert.ok(!isValidTopic(topic));
    }
  });
});
