import { readFileSync } from "node:fs";
import net, { type Server, type Socket } from "node:net";
import tls from "node:tls";
import { Aedes, type AedesOptions } from "aedes";
import type { BrokerSettings } from "../../src/connection.ts";
import { MqttClient } from "../../src/mqtt/client.ts";
import type { Publish, Version } from "../../src/mqtt/codec.ts";

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url));

export const CERTIFICATE = fixture("broker.crt");

export interface TestBroker {
  port: number;
  aedes: Aedes;
  /** Cuts all connections, as a crash would. */
  drop(): void;
  stop(): Promise<void>;
}

/** A real broker (aedes) in this process, on a fixed port. */
export async function startBroker(
  port: number,
  options: AedesOptions & { secure?: boolean } = {},
): Promise<TestBroker> {
  const { secure, ...rest } = options;
  const aedes = await Aedes.createBroker(rest);
  const sockets = new Set<Socket>();
  const accept = (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    aedes.handle(socket);
  };
  const server: Server = secure
    ? tls.createServer(
        { key: fixture("broker.key"), cert: CERTIFICATE },
        accept,
      )
    : net.createServer(accept);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const drop = () => {
    for (const socket of sockets) socket.destroy();
  };
  return {
    port,
    aedes,
    drop,
    stop: () =>
      new Promise((resolve) => {
        drop();
        aedes.close(() => server.close(() => resolve()));
      }),
  };
}

export const settingsFor = (
  port: number,
  more: Partial<BrokerSettings> = {},
): BrokerSettings => ({
  address: { host: "127.0.0.1", port, secure: false },
  version: "auto",
  filters: ["#"],
  qos: 0,
  tls: {},
  ...more,
});

let clients = 0;

export async function connectTo(
  port: number,
  version: Version = 5,
): Promise<MqttClient> {
  const client = new MqttClient({
    host: "127.0.0.1",
    port,
    tls: null,
    version,
    clientId: `test-${process.pid}-${++clients}`,
  });
  await client.connect();
  return client;
}

export const message = (
  topic: string,
  payload: string | Buffer,
  more: Partial<Publish> = {},
): Publish => ({
  topic,
  payload: Buffer.from(payload as string),
  qos: 0,
  retain: false,
  ...more,
});

export async function until(
  what: string,
  condition: () => unknown,
  timeoutMs = 8000,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
