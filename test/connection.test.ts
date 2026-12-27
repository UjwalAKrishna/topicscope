import assert from "node:assert/strict";
import net from "node:net";
import { after, describe, it } from "node:test";
import { BrokerConnection, openClient } from "../src/connection.ts";
import { MqttClient } from "../src/mqtt/client.ts";
import {
  CERTIFICATE,
  connectTo,
  message,
  settingsFor,
  startBroker,
  until,
} from "./helpers/broker.ts";

const running: { stop(): Promise<void> }[] = [];
const keep = <T extends { stop(): Promise<void> }>(one: T): T => {
  running.push(one);
  return one;
};
after(() => Promise.all(running.map((one) => one.stop())));

/** A server that only knows what the test tells it. */
async function fakeBroker(
  port: number,
  onConnect: (socket: net.Socket, version: number) => void,
) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    // Byte 8 of CONNECT is the protocol version.
    socket.once("data", (data) => onConnect(socket, (data as Buffer)[8] ?? 0));
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  return keep({
    stop: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  });
}

describe("choice of the version", () => {
  it("falls back to 3.1.1 when the broker says no", async () => {
    const versions: number[] = [];
    await fakeBroker(18621, (socket, version) => {
      versions.push(version);
      if (version === 5) socket.end(Buffer.from("20020001", "hex"));
      else socket.write(Buffer.from("20020000", "hex"));
    });
    const client = await openClient(settingsFor(18621));
    assert.equal(client.version, 4);
    assert.deepEqual(versions, [5, 4]);
    await client.end();
  });

  it("falls back when the broker just hangs up", async () => {
    await fakeBroker(18622, (socket, version) => {
      if (version === 5) socket.end();
      else socket.write(Buffer.from("20020000", "hex"));
    });
    const client = await openClient(settingsFor(18622));
    assert.equal(client.version, 4);
    await client.end();
  });

  it("does not fall back when the version is fixed", async () => {
    await fakeBroker(18623, (socket) =>
      socket.end(Buffer.from("20020001", "hex")),
    );
    await assert.rejects(
      openClient(settingsFor(18623, { version: 5 })),
      /does not support this MQTT version/,
    );
  });
});

describe("TLS", () => {
  it("accepts a known certificate, refuses an unknown one, and can be told not to care", async () => {
    keep(await startBroker(18624, { secure: true }));
    const settings = settingsFor(18624, {
      address: { host: "127.0.0.1", port: 18624, secure: true },
    });
    const client = await openClient({ ...settings, tls: { ca: CERTIFICATE } });
    await client.end();
    await assert.rejects(openClient(settings), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    const careless = await openClient({ ...settings, tls: { insecure: true } });
    await careless.end();
  });
});

describe("connection", () => {
  it("reports a wrong password and does not try again", async () => {
    keep(
      await startBroker(18625, {
        authenticate: (_client, username, password, done) =>
          done(null, username === "me" && password?.toString() === "right"),
      }),
    );
    for (const version of [4, 5] as const) {
      const address = { host: "127.0.0.1", port: 18625, secure: false };
      const wrong = new BrokerConnection(
        settingsFor(18625, {
          version,
          address: { ...address, username: "me", password: "wrong" },
        }),
      );
      await wrong.start();
      assert.equal(wrong.state.phase, "failed");
      assert.match(wrong.state.error ?? "", /password|authorised/);
      assert.ok(!JSON.stringify(wrong.state).includes("wrong"));
      const right = new BrokerConnection(
        settingsFor(18625, {
          version,
          address: { ...address, username: "me", password: "right" },
        }),
      );
      await right.start();
      assert.equal(right.state.phase, "connected");
      await right.close();
    }
  });

  it("waits for a broker that is not there yet, and comes back after a crash", async () => {
    const connection = new BrokerConnection(settingsFor(18626));
    const seen: string[] = [];
    connection.on("message", (one) => seen.push(one.payload.toString()));
    await connection.start();
    assert.equal(connection.state.phase, "waiting");
    assert.equal(
      connection.state.error,
      "nothing is listening on 127.0.0.1:18626",
    );
    const broker = keep(await startBroker(18626));
    await until("connection", () => connection.state.phase === "connected");
    broker.drop();
    await until("loss", () => connection.state.phase !== "connected");
    assert.throws(() => connection.client, /not connected/);
    await until("reconnection", () => connection.state.phase === "connected");
    const sender = await connectTo(18626);
    await sender.publish(message("a", "after", { qos: 1 }));
    await until("message", () => seen.includes("after"));
    await sender.end();
    await connection.close();
  });

  it("names the filters that the broker refuses", async () => {
    keep(
      await startBroker(18627, {
        authorizeSubscribe: (_client, subscription, done) =>
          done(null, subscription.topic === "secret/#" ? null : subscription),
      }),
    );
    for (const version of [4, 5] as const) {
      const connection = new BrokerConnection(
        settingsFor(18627, { version, filters: ["open/#", "secret/#"] }),
      );
      await connection.start();
      assert.equal(connection.state.phase, "connected");
      assert.deepEqual(
        connection.state.refused.map((one) => one.filter),
        ["secret/#"],
      );
      await connection.close();
    }
  });

  it("notices a broker that went silent, and unblocks what waits for an answer", async () => {
    await fakeBroker(18628, (socket) =>
      socket.write(Buffer.from("20020000", "hex")),
    );
    const client = new MqttClient({
      host: "127.0.0.1",
      port: 18628,
      tls: null,
      version: 4,
      clientId: "x",
      keepAlive: 0.3,
    });
    await client.connect();
    await assert.rejects(
      client.publish(message("a", "b", { qos: 1 })),
      /stopped answering/,
    );
    assert.equal(client.connected, false);
  });

  it("has at most 20 unconfirmed messages on the way, in order", async () => {
    let received = Buffer.alloc(0);
    let socket: net.Socket | undefined;
    await fakeBroker(18629, (one) => {
      socket = one;
      one.on("data", (data) => {
        received = Buffer.concat([received, data as Buffer]);
      });
      one.write(Buffer.from("20020000", "hex"));
    });
    const client = await connectTo(18629, 4);
    const all = Array.from({ length: 25 }, (_, i) =>
      client.publish(message("a", String.fromCharCode(65 + i), { qos: 1 })),
    );
    // Each packet has 8 bytes: header, length, topic (3), id (2) and one letter.
    const letters = () =>
      received.toString("latin1").replace(/.{7}(.)/gs, "$1");
    await until("20 messages", () => received.length >= 160);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(letters(), "ABCDEFGHIJKLMNOPQRST");
    const confirm = (from: number, to: number) => {
      for (let id = from; id <= to; id++) {
        socket?.write(Buffer.from([64, 2, 0, id]));
      }
    };
    confirm(1, 20);
    await until("the other 5", () => received.length >= 200);
    confirm(21, 25);
    await Promise.all(all);
    assert.equal(letters(), "ABCDEFGHIJKLMNOPQRSTUVWXY");
    await client.end();
  });
});
