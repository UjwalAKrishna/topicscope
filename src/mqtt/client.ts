import { EventEmitter } from "node:events";
import net, { type Socket } from "node:net";
import tls, { type ConnectionOptions } from "node:tls";
import {
  type ConnAck,
  encodeAck,
  encodeConnect,
  encodeDisconnect,
  encodePing,
  encodePublish,
  encodeSubscribe,
  type Incoming,
  Parser,
  type Publish,
  type QoS,
  type Version,
} from "./codec.ts";
import {
  describeConnectCode,
  describeReason,
  isFinalRefusal,
  isVersionRefusal,
} from "./reasons.ts";

export interface TlsFiles {
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
  insecure?: boolean;
}

export interface ClientOptions {
  host: string;
  port: number;
  tls: TlsFiles | null;
  version: Version;
  clientId: string;
  username?: string;
  password?: string;
  /** Seconds. */
  keepAlive?: number;
  connectTimeoutMs?: number;
}

/** The broker answered, and the answer was no. */
export class RefusedError extends Error {
  readonly wrongVersion: boolean;
  /** Trying again with the same settings makes no sense. */
  readonly final: boolean;

  constructor(code: number, reason?: string) {
    super(describeConnectCode(code, reason));
    this.wrongVersion = isVersionRefusal(code);
    this.final = isFinalRefusal(code);
  }
}

/** The connection was closed before the broker answered. Old brokers do this when they see MQTT 5. */
export class NoAnswerError extends Error {}

interface Events {
  message: [Publish];
  oversize: [number];
  close: [Error | null];
}

interface Waiting {
  /** The packet that is still to come. */
  expects: Incoming["type"];
  resolve: (value: Incoming) => void;
  reject: (error: Error) => void;
}

/** Packets above this size are skipped and counted. */
const MAX_PACKET = 32 * 1024 * 1024;

/**
 * Unconfirmed QoS 1 and 2 messages at a time. Mosquitto takes 20 by default. With MQTT 3.1.1, and
 * in version 1.6 also with MQTT 5, it drops what is above that without telling the client.
 */
const MAX_IN_FLIGHT = 20;

/** One connection to a broker. It does not reconnect; a new connection is a new client. */
export class MqttClient extends EventEmitter<Events> {
  readonly version: Version;
  readonly #options: ClientOptions;
  readonly #parser: Parser;
  #socket: Socket | null = null;
  #ack: ConnAck | null = null;
  #waiting = new Map<number, Waiting>();
  /** Ids of QoS 2 messages that were delivered but not released yet. */
  #received = new Set<number>();
  #nextId = 1;
  #inFlight = 0;
  #slots: (() => void)[] = [];
  #closed = false;
  #closeError: Error | null = null;
  #timer: NodeJS.Timeout | null = null;
  #lastSent = 0;
  #lastReceived = 0;

  constructor(options: ClientOptions) {
    super();
    this.#options = options;
    this.version = options.version;
    this.#parser = new Parser(options.version, MAX_PACKET);
  }

  get limits(): ConnAck {
    if (!this.#ack) throw new Error("not connected");
    return this.#ack;
  }

  get connected(): boolean {
    return this.#ack !== null && !this.#closed;
  }

  connect(): Promise<ConnAck> {
    const { host, port, connectTimeoutMs = 10_000 } = this.#options;
    return new Promise((resolve, reject) => {
      const onReady = () => {
        const { version, clientId, username, password } = this.#options;
        this.#write(
          encodeConnect({
            version,
            clientId,
            keepAlive: this.#keepAlive(),
            maximumPacketSize: MAX_PACKET,
            ...(username !== undefined ? { username } : {}),
            ...(password !== undefined ? { password } : {}),
          }),
        );
      };
      const socket = this.#options.tls
        ? tls.connect(tlsOptions(host, port, this.#options.tls), onReady)
        : net.connect({ host, port }, onReady);
      this.#socket = socket;
      socket.setNoDelay(true);
      const timeout = setTimeout(
        () => socket.destroy(new Error("the broker did not answer in time")),
        connectTimeoutMs,
      );
      let settled = false;
      const settle = (action: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        action();
      };
      this.#onConnAck = (ack) => {
        if (ack.code !== 0) {
          const error = new RefusedError(ack.code, ack.reason);
          settle(() => reject(error));
          socket.destroy();
          return;
        }
        this.#ack = ack;
        this.#startKeepAlive(ack.serverKeepAlive ?? this.#keepAlive());
        settle(() => resolve(ack));
      };
      socket.on("data", (chunk) => this.#receive(chunk as Buffer));
      socket.on("error", (error) => {
        this.#closeError ??= error;
      });
      socket.on("close", () => {
        this.#finish();
        settle(() =>
          reject(
            this.#closeError ??
              new NoAnswerError("the broker closed the connection"),
          ),
        );
      });
    });
  }

  /** Resolves with the filters that were refused, and why. */
  async subscribe(
    filters: string[],
    qos: QoS,
  ): Promise<{ filter: string; reason: string }[]> {
    const id = this.#takeId();
    const answer = this.#expect(id, "suback");
    this.#write(encodeSubscribe(this.version, id, filters, qos));
    const ack = (await answer) as Extract<Incoming, { type: "suback" }>;
    return filters.flatMap((filter, i) => {
      const code = ack.codes[i] ?? 128;
      if (code < 128) return [];
      const reason =
        this.version === 4
          ? "refused by the broker"
          : describeReason(code, ack.reason);
      return [{ filter, reason }];
    });
  }

  /** Resolves when the broker has taken responsibility, or for QoS 0 when the bytes are on their way. */
  async publish(message: Publish): Promise<void> {
    const limits = this.limits;
    const qos = Math.min(message.qos, limits.maximumQoS) as QoS;
    if (message.retain && !limits.retainAvailable) {
      throw new Error(describeReason(154));
    }
    if (qos === 0) {
      const packet = encodePublish(this.version, { ...message, qos }, 0);
      this.#checkSize(packet);
      await this.#send(packet);
      return;
    }
    if (this.#inFlight < Math.min(limits.receiveMaximum, MAX_IN_FLIGHT)) {
      this.#inFlight++;
    } else {
      // The message that is done hands its place over, which keeps the order.
      await new Promise<void>((resolve) => this.#slots.push(resolve));
    }
    try {
      await this.#exchange({ ...message, qos });
    } finally {
      const next = this.#slots.shift();
      if (next) next();
      else this.#inFlight--;
    }
  }

  /** Sends a QoS 1 or 2 message and waits for the confirmations. */
  async #exchange(message: Publish): Promise<void> {
    if (this.#closed) throw this.#lost();
    const id = this.#takeId();
    const packet = encodePublish(this.version, message, id);
    this.#checkSize(packet);
    const first = this.#expect(id, message.qos === 1 ? "puback" : "pubrec");
    // Rejected by a lost connection while the bytes are still being written.
    first.catch(() => {});
    await this.#send(packet);
    const answer = (await first) as { code: number; reason?: string };
    if (answer.code >= 128) {
      throw new Error(describeReason(answer.code, answer.reason));
    }
    if (message.qos === 2) {
      const last = this.#expect(id, "pubcomp");
      this.#write(encodeAck("pubrel", id));
      await last;
    }
  }

  /** Says goodbye and closes. Resolves when the socket is closed. */
  async end(): Promise<void> {
    const socket = this.#socket;
    if (!socket || this.#closed) return;
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => socket.destroy(), 1000);
      this.once("close", () => {
        clearTimeout(force);
        resolve();
      });
      if (this.connected) socket.end(encodeDisconnect());
      else socket.destroy();
    });
  }

  #onConnAck: (ack: ConnAck) => void = () => {};

  #keepAlive(): number {
    return this.#options.keepAlive ?? 30;
  }

  #lost(): Error {
    return (
      this.#closeError ?? new Error("the connection to the broker is gone")
    );
  }

  #checkSize(packet: Buffer): void {
    if (packet.length > this.limits.maximumPacketSize) {
      throw new Error(describeReason(149));
    }
  }

  #takeId(): number {
    if (this.#waiting.size >= 65_535) throw new Error("no packet id is free");
    while (this.#waiting.has(this.#nextId)) {
      this.#nextId = (this.#nextId % 65_535) + 1;
    }
    const id = this.#nextId;
    this.#nextId = (id % 65_535) + 1;
    return id;
  }

  #expect(id: number, expects: Incoming["type"]): Promise<Incoming> {
    return new Promise((resolve, reject) => {
      if (this.#closed) {
        reject(this.#lost());
        return;
      }
      this.#waiting.set(id, { expects, resolve, reject });
    });
  }

  #write(data: Buffer): void {
    if (this.#closed) return;
    this.#lastSent = Date.now();
    this.#socket?.write(data);
  }

  /** Waits for the socket to drain, so that a fast sender does not fill the memory. */
  #send(data: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.#closed || !this.#socket) {
        reject(this.#lost());
        return;
      }
      this.#lastSent = Date.now();
      this.#socket.write(data, (error) => (error ? reject(error) : resolve()));
    });
  }

  #receive(chunk: Buffer): void {
    this.#lastReceived = Date.now();
    try {
      for (const packet of this.#parser.push(chunk)) this.#handle(packet);
    } catch (error) {
      this.#socket?.destroy(error as Error);
    }
  }

  #handle(packet: Incoming): void {
    switch (packet.type) {
      case "publish":
        this.#deliver(packet.id, packet.message);
        break;
      case "connack":
        this.#onConnAck(packet);
        break;
      case "pubrel":
        this.#received.delete(packet.id);
        this.#write(encodeAck("pubcomp", packet.id));
        break;
      case "puback":
      case "pubrec":
      case "pubcomp":
      case "suback": {
        const waiting = this.#waiting.get(packet.id);
        if (waiting?.expects !== packet.type) break;
        this.#waiting.delete(packet.id);
        waiting.resolve(packet);
        break;
      }
      case "disconnect":
        this.#socket?.destroy(
          new Error(describeReason(packet.code, packet.reason)),
        );
        break;
      case "oversize":
        this.emit("oversize", packet.size);
        break;
      case "pingresp":
        break;
    }
  }

  #deliver(id: number, message: Publish): void {
    if (message.qos === 2) {
      const repeated = this.#received.has(id);
      this.#received.add(id);
      this.#write(encodeAck("pubrec", id));
      if (repeated) return;
    }
    this.emit("message", message);
    if (message.qos === 1) this.#write(encodeAck("puback", id));
  }

  #startKeepAlive(seconds: number): void {
    if (seconds === 0) return;
    const interval = seconds * 1000;
    this.#lastReceived = Date.now();
    this.#timer = setInterval(
      () => {
        const now = Date.now();
        if (now - this.#lastReceived > interval * 1.5) {
          this.#socket?.destroy(new Error("the broker stopped answering"));
        } else if (
          now - this.#lastSent > interval * 0.7 ||
          now - this.#lastReceived > interval * 0.7
        ) {
          this.#write(encodePing());
        }
      },
      Math.max(interval / 4, 50),
    );
    this.#timer.unref();
  }

  #finish(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    const error = this.#lost();
    for (const { reject } of this.#waiting.values()) reject(error);
    this.#waiting.clear();
    for (const wake of this.#slots.splice(0)) wake();
    this.emit("close", this.#closeError);
  }
}

function tlsOptions(
  host: string,
  port: number,
  files: TlsFiles,
): ConnectionOptions {
  return {
    host,
    port,
    ...(net.isIP(host) ? {} : { servername: host }),
    ...(files.ca ? { ca: files.ca } : {}),
    ...(files.cert ? { cert: files.cert } : {}),
    ...(files.key ? { key: files.key } : {}),
    rejectUnauthorized: !files.insecure,
  };
}
