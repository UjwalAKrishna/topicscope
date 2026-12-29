import { isUtf8 } from "node:buffer";
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Properties, Publish, QoS } from "./mqtt/codec.ts";
import { isValidTopic } from "./mqtt/topics.ts";
import type { RecordingFile, RecordingState } from "./types.ts";

const FORMAT = 1;
/** Unwritten data above this means that the disk cannot keep up. */
const MAX_BACKLOG = 64 * 1024 * 1024;

export interface RecordedMessage {
  /** Milliseconds since the start. */
  t: number;
  message: Publish;
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.ndjson$/;

/** The folder with recordings. Names from outside are checked, so that no other file can be reached. */
export class RecordingFolder {
  readonly directory: string;

  constructor(directory: string) {
    this.directory = path.resolve(directory);
  }

  resolve(name: string): string {
    if (!SAFE_NAME.test(name)) throw new Error("not the name of a recording");
    return path.join(this.directory, name);
  }

  async create(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  async list(): Promise<RecordingFile[]> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const files = await Promise.all(
      names
        .filter((name) => SAFE_NAME.test(name))
        .map(async (name) => {
          const { size, mtimeMs } = await stat(path.join(this.directory, name));
          return { name, size, modified: Math.round(mtimeMs) };
        }),
    );
    return files.sort((a, b) => b.modified - a.modified);
  }

  async remove(name: string): Promise<void> {
    await rm(this.resolve(name));
  }

  /** `2026-12-28T10-00-00-123-localhost.ndjson` */
  newName(prefix: string, broker: string): string {
    const time = new Date().toISOString().replace(/[:.]/g, "-").slice(0, -1);
    const where = broker
      .replace(/[^A-Za-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return `${prefix}${time}-${where.slice(0, 60) || "broker"}.ndjson`;
  }
}

/** Without the subscription ids, which only mean something to the connection that received them. */
function forRecording(properties: Properties | undefined): Properties | null {
  if (!properties) return null;
  const { subscriptionIds: _ids, ...rest } = properties;
  return Object.keys(rest).length > 0 ? rest : null;
}

export function encodeLine(t: number, message: Publish): string {
  const { topic, payload, qos, retain } = message;
  const properties = forRecording(message.properties);
  return `${JSON.stringify({
    t: Math.round(t * 10) / 10,
    topic,
    ...(isUtf8(payload)
      ? { payload: payload.toString("utf8") }
      : { base64: payload.toString("base64") }),
    qos,
    retain,
    ...(properties ? { properties } : {}),
  })}\n`;
}

export const encodeHeader = (broker: string) =>
  `${JSON.stringify({ topicscope: FORMAT, started: new Date().toISOString(), broker })}\n`;

/** Writes what arrives to a file. */
export class Recorder {
  readonly name: string;
  readonly #stream: WriteStream;
  readonly #startedAt = Date.now();
  readonly #zero = performance.now();
  readonly #onError: (error: Error) => void;
  #messages = 0;
  #bytes = 0;
  #failed = false;

  constructor(file: string, broker: string, onError: (error: Error) => void) {
    this.name = path.basename(file);
    this.#onError = onError;
    // wx: never overwrite a recording.
    this.#stream = createWriteStream(file, { flags: "wx" });
    this.#stream.on("error", (error) => this.#fail(error));
    this.#write(encodeHeader(broker));
  }

  get state(): RecordingState {
    return {
      name: this.name,
      started: this.#startedAt,
      messages: this.#messages,
      bytes: this.#bytes,
    };
  }

  add(message: Publish, t = performance.now() - this.#zero): void {
    if (this.#failed) return;
    this.#messages++;
    this.#write(encodeLine(t, message));
    if (this.#stream.writableLength > MAX_BACKLOG) {
      this.#fail(new Error("the disk is too slow for this message rate"));
    }
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.#stream.closed) {
        resolve();
        return;
      }
      this.#stream.once("close", () => resolve());
      this.#stream.end();
    });
  }

  #write(line: string): void {
    this.#bytes += Buffer.byteLength(line);
    this.#stream.write(line);
  }

  #fail(error: Error): void {
    if (this.#failed) return;
    this.#failed = true;
    this.#stream.destroy();
    this.#onError(error);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const integerUpTo = (value: unknown, max: number): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max;

function decodeProperties(value: unknown): Properties {
  if (!isRecord(value)) throw new Error("properties must be an object");
  const properties: Properties = {};
  const { payloadFormat, messageExpiry, correlationData, userProperties } =
    value;
  if (payloadFormat !== undefined) {
    if (!integerUpTo(payloadFormat, 1)) {
      throw new Error("payloadFormat must be 0 or 1");
    }
    properties.payloadFormat = payloadFormat;
  }
  if (messageExpiry !== undefined) {
    if (!integerUpTo(messageExpiry, 0xffffffff)) {
      throw new Error("messageExpiry must be a number of seconds");
    }
    properties.messageExpiry = messageExpiry;
  }
  for (const key of ["contentType", "responseTopic"] as const) {
    const text = value[key];
    if (text === undefined) continue;
    if (typeof text !== "string") throw new Error(`${key} must be a text`);
    properties[key] = text;
  }
  if (correlationData !== undefined) {
    if (
      typeof correlationData !== "string" ||
      !/^(?:[0-9a-f]{2})*$/i.test(correlationData)
    ) {
      throw new Error("correlationData must be hexadecimal");
    }
    properties.correlationData = correlationData;
  }
  if (userProperties !== undefined) {
    const valid =
      Array.isArray(userProperties) &&
      userProperties.every(
        (pair) =>
          Array.isArray(pair) &&
          pair.length === 2 &&
          pair.every((part) => typeof part === "string"),
      );
    if (!valid) throw new Error("userProperties must be a list of pairs");
    properties.userProperties = userProperties as [string, string][];
  }
  return properties;
}

function decodeLine(line: string): RecordedMessage {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error("not valid JSON");
  }
  if (!isRecord(value)) throw new Error("not a JSON object");
  const { t, topic, payload, base64, qos, retain, properties } = value;
  if (typeof t !== "number" || !Number.isFinite(t) || t < 0) {
    throw new Error("t must be a number of milliseconds");
  }
  if (typeof topic !== "string" || !isValidTopic(topic)) {
    throw new Error("the topic is not valid");
  }
  if ((typeof payload === "string") === (typeof base64 === "string")) {
    throw new Error("there must be either a payload or base64");
  }
  if (!integerUpTo(qos, 2)) throw new Error("qos must be 0, 1 or 2");
  if (typeof retain !== "boolean") {
    throw new Error("retain must be true or false");
  }
  return {
    t,
    message: {
      topic,
      payload:
        typeof payload === "string"
          ? Buffer.from(payload, "utf8")
          : Buffer.from(base64 as string, "base64"),
      qos: qos as QoS,
      retain,
      ...(properties !== undefined
        ? { properties: decodeProperties(properties) }
        : {}),
    },
  };
}

/** Not node:readline, which also ends a line at U+2028, a character that may be part of a payload. */
async function* splitLines(
  input: AsyncIterable<Buffer>,
): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  for await (const chunk of input) {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(10, start);
      if (end === -1) break;
      parts.push(chunk.subarray(start, end));
      yield Buffer.concat(parts).toString("utf8");
      parts = [];
      start = end + 1;
    }
    if (start < chunk.length) parts.push(chunk.subarray(start));
  }
  if (parts.length > 0) yield Buffer.concat(parts).toString("utf8");
}

/** Reads a recording line by line. Errors name the line. */
export async function* readRecording(
  file: string,
): AsyncGenerator<RecordedMessage> {
  const input = createReadStream(file);
  try {
    await new Promise<void>((resolve, reject) => {
      input.once("open", () => resolve());
      input.once("error", reject);
    });
    let number = 0;
    let last = 0;
    for await (const line of splitLines(input)) {
      number++;
      if (number === 1) {
        checkHeader(line);
        continue;
      }
      if (line.trim() === "") continue;
      let decoded: RecordedMessage;
      try {
        decoded = decodeLine(line);
        if (decoded.t < last) throw new Error("t goes backwards");
      } catch (error) {
        throw new Error(`line ${number}: ${(error as Error).message}`);
      }
      last = decoded.t;
      yield decoded;
    }
    if (number === 0) checkHeader("");
  } finally {
    input.destroy();
  }
}

function checkHeader(line: string): void {
  let header: unknown;
  try {
    header = JSON.parse(line);
  } catch {
    header = null;
  }
  if (!isRecord(header) || header.topicscope === undefined) {
    throw new Error("this is not a topicscope recording");
  }
  if (header.topicscope !== FORMAT) {
    throw new Error("this recording was made by a newer version of topicscope");
  }
}
