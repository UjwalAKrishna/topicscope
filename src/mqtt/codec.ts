/**
 * MQTT 3.1.1 and 5.0 control packets, as far as a client needs them.
 * Payloads and all other bytes are handed on unchanged.
 */

import type { Properties, QoS, Version } from "../types.ts";

export type { Properties, QoS, Version };

export interface Publish {
  topic: string;
  payload: Buffer;
  qos: QoS;
  retain: boolean;
  duplicate?: boolean;
  properties?: Properties;
}

export interface ConnAck {
  type: "connack";
  code: number;
  reason?: string;
  receiveMaximum: number;
  maximumQoS: QoS;
  retainAvailable: boolean;
  maximumPacketSize: number;
  assignedClientId?: string;
  serverKeepAlive?: number;
}

export type Incoming =
  | ConnAck
  | { type: "publish"; id: number; message: Publish }
  | {
      type: "puback" | "pubrec" | "pubrel" | "pubcomp";
      id: number;
      code: number;
      reason?: string;
    }
  | { type: "suback"; id: number; codes: number[]; reason?: string }
  | { type: "pingresp" }
  | { type: "disconnect"; code: number; reason?: string }
  /** A packet over the size limit. Its bytes are skipped. */
  | { type: "oversize"; size: number };

export class ProtocolError extends Error {}

const Type = {
  Connect: 1,
  ConnAck: 2,
  Publish: 3,
  PubAck: 4,
  PubRec: 5,
  PubRel: 6,
  PubComp: 7,
  Subscribe: 8,
  SubAck: 9,
  PingReq: 12,
  PingResp: 13,
  Disconnect: 14,
} as const;

/** The largest number a packet length can express. */
export const MAX_REMAINING_LENGTH = 268_435_455;

export function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  do {
    const byte = rest % 128;
    rest = Math.floor(rest / 128);
    bytes.push(rest > 0 ? byte | 128 : byte);
  } while (rest > 0);
  return Buffer.from(bytes);
}

function u16(value: number): Buffer {
  const buffer = Buffer.allocUnsafe(2);
  buffer.writeUInt16BE(value);
  return buffer;
}

function u32(value: number): Buffer {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function binary(value: Buffer): Buffer {
  if (value.length > 65_535) {
    throw new ProtocolError(
      "a text or binary field is longer than 65535 bytes",
    );
  }
  return Buffer.concat([u16(value.length), value]);
}

const text = (value: string) => binary(Buffer.from(value, "utf8"));

function packet(type: number, flags: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  if (body.length > MAX_REMAINING_LENGTH) {
    throw new ProtocolError("the message is too large for MQTT");
  }
  return Buffer.concat([
    Buffer.from([(type << 4) | flags]),
    encodeVarint(body.length),
    body,
  ]);
}

const withLength = (body: Buffer) =>
  Buffer.concat([encodeVarint(body.length), body]);

export interface ConnectOptions {
  version: Version;
  clientId: string;
  keepAlive: number;
  username?: string;
  password?: string;
  maximumPacketSize: number;
}

export function encodeConnect(options: ConnectOptions): Buffer {
  const { version, clientId, keepAlive, username, password } = options;
  // MQTT 3.1.1 does not allow a password without a user name.
  const user =
    username ?? (password !== undefined && version === 4 ? "" : undefined);
  let flags = 0x02;
  if (user !== undefined) flags |= 0x80;
  if (password !== undefined) flags |= 0x40;
  const parts = [text("MQTT"), Buffer.from([version, flags]), u16(keepAlive)];
  if (version === 5) {
    parts.push(
      withLength(
        Buffer.concat([Buffer.from([0x27]), u32(options.maximumPacketSize)]),
      ),
    );
  }
  parts.push(text(clientId));
  if (user !== undefined) parts.push(text(user));
  if (password !== undefined) parts.push(text(password));
  return packet(Type.Connect, 0, ...parts);
}

export function encodeSubscribe(
  version: Version,
  id: number,
  filters: string[],
  qos: QoS,
): Buffer {
  // Retain as published: without it, MQTT 5 brokers clear the flag on live messages.
  const options = version === 5 ? qos | 0x08 : qos;
  const parts = [u16(id)];
  if (version === 5) parts.push(encodeVarint(0));
  for (const filter of filters) {
    parts.push(text(filter), Buffer.from([options]));
  }
  return packet(Type.Subscribe, 2, ...parts);
}

function encodeProperties(properties: Properties): Buffer {
  const parts: Buffer[] = [];
  const add = (id: number, value: Buffer) =>
    parts.push(Buffer.from([id]), value);
  if (properties.payloadFormat !== undefined) {
    add(0x01, Buffer.from([properties.payloadFormat]));
  }
  if (properties.messageExpiry !== undefined) {
    add(0x02, u32(properties.messageExpiry));
  }
  if (properties.contentType !== undefined) {
    add(0x03, text(properties.contentType));
  }
  if (properties.responseTopic !== undefined) {
    add(0x08, text(properties.responseTopic));
  }
  if (properties.correlationData !== undefined) {
    add(0x09, binary(Buffer.from(properties.correlationData, "hex")));
  }
  for (const [name, value] of properties.userProperties ?? []) {
    add(0x26, Buffer.concat([text(name), text(value)]));
  }
  return withLength(Buffer.concat(parts));
}

export function encodePublish(
  version: Version,
  message: Publish,
  id: number,
): Buffer {
  const flags =
    (message.duplicate ? 8 : 0) | (message.qos << 1) | (message.retain ? 1 : 0);
  const parts = [text(message.topic)];
  if (message.qos > 0) parts.push(u16(id));
  if (version === 5) parts.push(encodeProperties(message.properties ?? {}));
  parts.push(message.payload);
  return packet(Type.Publish, flags, ...parts);
}

export function encodeAck(
  type: "puback" | "pubrec" | "pubrel" | "pubcomp",
  id: number,
): Buffer {
  switch (type) {
    case "puback":
      return packet(Type.PubAck, 0, u16(id));
    case "pubrec":
      return packet(Type.PubRec, 0, u16(id));
    case "pubrel":
      return packet(Type.PubRel, 2, u16(id));
    case "pubcomp":
      return packet(Type.PubComp, 0, u16(id));
  }
}

export const encodePing = () => packet(Type.PingReq, 0);
export const encodeDisconnect = () => packet(Type.Disconnect, 0);

/** Reads fields from the body of one packet. */
class Reader {
  readonly #data: Buffer;
  #at = 0;

  constructor(data: Buffer) {
    this.#data = data;
  }

  get left(): number {
    return this.#data.length - this.#at;
  }

  bytes(length: number): Buffer {
    if (length > this.left) throw new ProtocolError("a packet ends too early");
    const value = this.#data.subarray(this.#at, this.#at + length);
    this.#at += length;
    return value;
  }

  u8(): number {
    return this.bytes(1).readUInt8();
  }

  u16(): number {
    return this.bytes(2).readUInt16BE();
  }

  u32(): number {
    return this.bytes(4).readUInt32BE();
  }

  varint(): number {
    let value = 0;
    let factor = 1;
    for (let i = 0; i < 4; i++) {
      const byte = this.u8();
      value += (byte & 127) * factor;
      if (byte < 128) return value;
      factor *= 128;
    }
    throw new ProtocolError("a length field is malformed");
  }

  text(): string {
    return this.bytes(this.u16()).toString("utf8");
  }

  rest(): Buffer {
    return this.bytes(this.left);
  }
}

interface AllProperties extends Properties {
  reason?: string;
  receiveMaximum?: number;
  maximumQoS?: number;
  retainAvailable?: number;
  maximumPacketSize?: number;
  assignedClientId?: string;
  serverKeepAlive?: number;
}

function readProperties(reader: Reader): AllProperties {
  const block = new Reader(reader.bytes(reader.varint()));
  const found: AllProperties = {};
  while (block.left > 0) {
    const id = block.varint();
    switch (id) {
      case 0x01:
        found.payloadFormat = block.u8();
        break;
      case 0x02:
        found.messageExpiry = block.u32();
        break;
      case 0x03:
        found.contentType = block.text();
        break;
      case 0x08:
        found.responseTopic = block.text();
        break;
      case 0x09:
        found.correlationData = block.bytes(block.u16()).toString("hex");
        break;
      case 0x0b:
        found.subscriptionIds ??= [];
        found.subscriptionIds.push(block.varint());
        break;
      case 0x12:
        found.assignedClientId = block.text();
        break;
      case 0x13:
        found.serverKeepAlive = block.u16();
        break;
      case 0x1f:
        found.reason = block.text();
        break;
      case 0x21:
        found.receiveMaximum = block.u16();
        break;
      case 0x24:
        found.maximumQoS = block.u8();
        break;
      case 0x25:
        found.retainAvailable = block.u8();
        break;
      case 0x26:
        found.userProperties ??= [];
        found.userProperties.push([block.text(), block.text()]);
        break;
      case 0x27:
        found.maximumPacketSize = block.u32();
        break;
      // Known, but of no use to an inspector. They still have to be read past.
      case 0x17:
      case 0x19:
      case 0x28:
      case 0x29:
      case 0x2a:
        block.u8();
        break;
      case 0x22:
      case 0x23:
        block.u16();
        break;
      case 0x11:
      case 0x18:
        block.u32();
        break;
      case 0x15:
      case 0x16:
      case 0x1a:
      case 0x1c:
        block.bytes(block.u16());
        break;
      default:
        throw new ProtocolError(`unknown property 0x${id.toString(16)}`);
    }
  }
  return found;
}

function parsePublish(
  version: Version,
  flags: number,
  reader: Reader,
): Incoming {
  const qos = (flags >> 1) & 3;
  if (qos === 3) throw new ProtocolError("a message has QoS 3");
  const topic = reader.text();
  const id = qos > 0 ? reader.u16() : 0;
  const properties = version === 5 ? readProperties(reader) : {};
  const message: Publish = {
    topic,
    payload: reader.rest(),
    qos: qos as QoS,
    retain: (flags & 1) === 1,
  };
  if (Object.keys(properties).length > 0) message.properties = properties;
  return { type: "publish", id, message };
}

function parseConnAck(version: Version, reader: Reader): ConnAck {
  reader.u8();
  const code = reader.u8();
  // A broker that does not know MQTT 5 answers in the 3.1.1 format, without properties.
  const found = version === 5 && reader.left > 0 ? readProperties(reader) : {};
  return {
    type: "connack",
    code,
    receiveMaximum: found.receiveMaximum ?? 65_535,
    maximumQoS: (found.maximumQoS ?? 2) as QoS,
    retainAvailable: found.retainAvailable !== 0,
    maximumPacketSize: found.maximumPacketSize ?? Number.POSITIVE_INFINITY,
    ...(found.reason ? { reason: found.reason } : {}),
    ...(found.assignedClientId
      ? { assignedClientId: found.assignedClientId }
      : {}),
    ...(found.serverKeepAlive !== undefined
      ? { serverKeepAlive: found.serverKeepAlive }
      : {}),
  };
}

function reasonOf(version: Version, reader: Reader): { reason?: string } {
  if (version !== 5 || reader.left === 0) return {};
  const { reason } = readProperties(reader);
  return reason ? { reason } : {};
}

function parseBody(
  version: Version,
  type: number,
  flags: number,
  body: Buffer,
): Incoming {
  const reader = new Reader(body);
  switch (type) {
    case Type.Publish:
      return parsePublish(version, flags, reader);
    case Type.ConnAck:
      return parseConnAck(version, reader);
    case Type.PubAck:
    case Type.PubRec:
    case Type.PubRel:
    case Type.PubComp: {
      const names = ["puback", "pubrec", "pubrel", "pubcomp"] as const;
      const id = reader.u16();
      const code = reader.left > 0 ? reader.u8() : 0;
      return {
        type: names[type - Type.PubAck] as (typeof names)[number],
        id,
        code,
        ...reasonOf(version, reader),
      };
    }
    case Type.SubAck: {
      const id = reader.u16();
      const reason = reasonOf(version, reader);
      return { type: "suback", id, codes: [...reader.rest()], ...reason };
    }
    case Type.PingResp:
      return { type: "pingresp" };
    case Type.Disconnect: {
      const code = reader.left > 0 ? reader.u8() : 0;
      return { type: "disconnect", code, ...reasonOf(version, reader) };
    }
    default:
      throw new ProtocolError(`unexpected packet type ${type}`);
  }
}

/** Cuts a byte stream into packets. Chunks may end anywhere. */
export class Parser {
  readonly #version: Version;
  readonly #limit: number;
  #chunks: Buffer[] = [];
  #size = 0;
  /** Bytes that must be there before another attempt makes sense. */
  #need = 2;
  #skip = 0;

  constructor(version: Version, limit: number) {
    this.#version = version;
    this.#limit = limit;
  }

  push(chunk: Buffer): Incoming[] {
    let data = chunk;
    if (this.#skip > 0) {
      const skipped = Math.min(this.#skip, data.length);
      this.#skip -= skipped;
      data = data.subarray(skipped);
    }
    if (data.length === 0) return [];
    this.#chunks.push(data);
    this.#size += data.length;
    // Joining only when a packet is complete keeps large packets linear.
    if (this.#size < this.#need) return [];
    const all =
      this.#chunks.length === 1
        ? data
        : Buffer.concat(this.#chunks, this.#size);
    const packets: Incoming[] = [];
    let at = 0;
    this.#need = 2;
    while (all.length - at >= 2) {
      let length = 0;
      let factor = 1;
      let head = 1;
      let complete = false;
      while (at + head < all.length) {
        const byte = all[at + head++] as number;
        length += (byte & 127) * factor;
        factor *= 128;
        if (byte < 128) {
          complete = true;
          break;
        }
        if (head > 4) throw new ProtocolError("a packet length is malformed");
      }
      if (!complete) {
        this.#need = head + 1;
        break;
      }
      const size = head + length;
      if (size > this.#limit) {
        packets.push({ type: "oversize", size });
        const available = Math.min(size, all.length - at);
        this.#skip = size - available;
        at += available;
        continue;
      }
      if (all.length - at < size) {
        this.#need = size;
        break;
      }
      const first = all[at] as number;
      packets.push(
        parseBody(
          this.#version,
          first >> 4,
          first & 15,
          all.subarray(at + head, at + size),
        ),
      );
      at += size;
    }
    const rest = all.subarray(at);
    this.#chunks = rest.length > 0 ? [rest] : [];
    this.#size = rest.length;
    return packets;
  }
}
