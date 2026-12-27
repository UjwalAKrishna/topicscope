import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { type BrokerAddress, formatAddress } from "./broker-url.ts";
import {
  MqttClient,
  NoAnswerError,
  RefusedError,
  type TlsFiles,
} from "./mqtt/client.ts";
import type { Publish, QoS, Version } from "./mqtt/codec.ts";
import type { ConnectionState } from "./types.ts";

export interface BrokerSettings {
  address: BrokerAddress;
  version: Version | "auto";
  filters: string[];
  qos: QoS;
  clientId?: string;
  tls: TlsFiles;
}

interface Events {
  message: [Publish];
  oversize: [];
  /** A new session with the broker is up. */
  connected: [];
  change: [];
}

const FIRST_RETRY_MS = 1000;
const LAST_RETRY_MS = 30_000;

const newClientId = () => `topicscope-${randomBytes(5).toString("hex")}`;

/** Opens one connection, trying MQTT 5 first when the version is not set. */
export async function openClient(
  settings: BrokerSettings,
  clientId = settings.clientId ?? newClientId(),
): Promise<MqttClient> {
  const { address, version } = settings;
  const open = async (chosen: Version) => {
    const client = new MqttClient({
      host: address.host,
      port: address.port,
      tls: address.secure ? settings.tls : null,
      version: chosen,
      clientId,
      ...(address.username !== undefined ? { username: address.username } : {}),
      ...(address.password !== undefined ? { password: address.password } : {}),
    });
    await client.connect();
    return client;
  };
  if (version !== "auto") return open(version);
  try {
    return await open(5);
  } catch (error) {
    const tooNew =
      error instanceof NoAnswerError ||
      (error instanceof RefusedError && error.wrongVersion);
    if (!tooNew) throw error;
    return open(4);
  }
}

/** A second, short-lived connection must not take over the client id of the first. */
export const openSecondClient = (settings: BrokerSettings) =>
  openClient(settings, newClientId());

export function describeError(error: Error, address: BrokerAddress): string {
  const where = formatAddress(address);
  switch ((error as NodeJS.ErrnoException).code) {
    case "ECONNREFUSED":
      return `nothing is listening on ${where}`;
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `the name ${address.host} could not be found`;
    case "ETIMEDOUT":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return `${where} could not be reached`;
    case "ECONNRESET":
      return "the broker closed the connection";
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
      return "the certificate of the broker is not trusted; start topicscope with --ca <file>";
    default:
      return error.message || "the connection failed";
  }
}

/** Keeps a connection to one broker until it is closed. */
export class BrokerConnection extends EventEmitter<Events> {
  readonly settings: BrokerSettings;
  #client: MqttClient | null = null;
  #phase: ConnectionState["phase"] = "connecting";
  #error: string | null = null;
  #refused: { filter: string; reason: string }[] = [];
  #retryMs = FIRST_RETRY_MS;
  #retryAt: number | null = null;
  #timer: NodeJS.Timeout | null = null;
  #closed = false;

  constructor(settings: BrokerSettings) {
    super();
    this.settings = settings;
  }

  get state(): ConnectionState {
    const { address, filters, qos } = this.settings;
    return {
      phase: this.#phase,
      broker: formatAddress(address),
      host: address.host,
      secure: address.secure,
      version: this.#client ? this.#client.version : null,
      filters,
      qos,
      refused: this.#refused,
      error: this.#error,
      retryAt: this.#retryAt,
    };
  }

  /** The connected client, or an error that says why there is none. */
  get client(): MqttClient {
    if (!this.#client?.connected)
      throw new Error("not connected to the broker");
    return this.#client;
  }

  async start(): Promise<void> {
    if (this.#closed) return;
    this.#phase = "connecting";
    this.#retryAt = null;
    this.emit("change");
    let client: MqttClient | null = null;
    try {
      client = await openClient(this.settings);
      if (this.#closed) {
        await client.end();
        return;
      }
      client.on("message", (message) => this.emit("message", message));
      client.on("oversize", () => this.emit("oversize"));
      this.#client = client;
      this.emit("connected");
      this.#refused = await client.subscribe(
        this.settings.filters,
        this.settings.qos,
      );
      this.#phase = "connected";
      this.#error = null;
      this.#retryMs = FIRST_RETRY_MS;
      client.once("close", (error) => this.#lost(error));
      if (client.connected) this.emit("change");
      else this.#lost(null);
    } catch (error) {
      this.#client = null;
      void client?.end();
      this.#failed(error as Error);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    const client = this.#client;
    this.#client = null;
    await client?.end();
  }

  #lost(error: Error | null): void {
    if (this.#closed || !this.#client) return;
    this.#client = null;
    this.#failed(error ?? new Error("the broker closed the connection"));
  }

  #failed(error: Error): void {
    if (this.#closed) return;
    this.#error = describeError(error, this.settings.address);
    if (error instanceof RefusedError && error.final) {
      this.#phase = "failed";
      this.emit("change");
      return;
    }
    this.#phase = "waiting";
    this.#retryAt = Date.now() + this.#retryMs;
    this.#timer = setTimeout(() => void this.start(), this.#retryMs);
    this.#retryMs = Math.min(this.#retryMs * 2, LAST_RETRY_MS);
    this.emit("change");
  }
}
