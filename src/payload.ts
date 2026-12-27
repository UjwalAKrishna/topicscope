import { isUtf8 } from "node:buffer";
import type { PayloadKind } from "./types.ts";

/**
 * Payloads are kept as latin1 strings: one byte per byte without the overhead of a Buffer
 * object, and comparing two of them is a string comparison.
 */
export const toStored = (payload: Buffer) => payload.toString("latin1");
export const toBytes = (stored: string) => Buffer.from(stored, "latin1");

// biome-ignore lint/suspicious/noControlCharactersInRegex: finding them is the point
const CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const PREVIEW = 160;
const DEPTH_LIMIT = 200;
const INDENT_LIMIT = 40;

/** The text of a payload, or null if it is binary. */
export function asText(stored: string): string | null {
  if (CONTROL.test(stored)) return null;
  const bytes = toBytes(stored);
  return isUtf8(bytes) ? bytes.toString("utf8") : null;
}

/** Numbers that JavaScript would round are kept as text of this class. */
export class BigNumber {
  readonly source: string;

  constructor(source: string) {
    this.source = source;
  }
}

type Reviver = (
  this: unknown,
  key: string,
  value: unknown,
  context?: { source?: string },
) => unknown;

const keepBigNumbers: Reviver = (_key, value, context) =>
  typeof value === "number" &&
  context?.source !== undefined &&
  /^-?\d{16,}$/.test(context.source) &&
  !Number.isSafeInteger(value)
    ? new BigNumber(context.source)
    : value;

/** Undefined if the text is not JSON. */
export function parseJson(text: string): unknown {
  try {
    return /\d{16}/.test(text)
      ? JSON.parse(text, keepBigNumbers)
      : JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function kindOf(stored: string): PayloadKind {
  if (stored.length === 0) return "empty";
  const text = asText(stored);
  if (text === null) return "binary";
  const value = parseJson(text);
  if (value === undefined || value === null) return "text";
  if (typeof value === "object") {
    return value instanceof BigNumber ? "number" : "json";
  }
  if (typeof value === "number") return "number";
  return typeof value === "boolean" ? "boolean" : "text";
}

/** One line for lists. Only looks at the start of long payloads. */
export function previewOf(stored: string): string {
  if (stored.length === 0) return "";
  const cut = stored.length > PREVIEW * 4;
  let head = cut ? stored.slice(0, PREVIEW * 4) : stored;
  // Do not cut a UTF-8 sequence in half.
  if (cut) head = head.replace(/[\xc0-\xff][\x80-\xbf]*$/, "");
  const text = asText(head);
  if (text === null) {
    const hex = toBytes(stored.slice(0, 24)).toString("hex");
    return `0x${hex.replace(/(..)(?=.)/g, "$1 ")}${stored.length > 24 ? " ..." : ""}`;
  }
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > PREVIEW ? `${line.slice(0, PREVIEW)}...` : line;
}

/**
 * Indents JSON by moving white space only, so numbers, escapes and the order and repetition of keys
 * stay as they were sent. The text must be valid JSON.
 */
export function indentJson(text: string): string {
  const tokens =
    text.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g) ?? [];
  const out: string[] = [];
  let depth = 0;
  const line = () => out.push("\n", "  ".repeat(Math.min(depth, INDENT_LIMIT)));
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (token === "{" || token === "[") {
      const next = tokens[i + 1];
      if (next === "}" || next === "]") {
        out.push(token, next);
        i++;
        continue;
      }
      depth++;
      out.push(token);
      line();
    } else if (token === "}" || token === "]") {
      depth--;
      line();
      out.push(token);
    } else if (token === ",") {
      out.push(token);
      line();
    } else {
      out.push(token === ":" ? ": " : token);
    }
  }
  return out.join("");
}

/** The usual dump: offset, 16 bytes, and the printable ones as text. */
export function hexDump(stored: string, limit: number): string {
  const lines: string[] = [];
  const end = Math.min(stored.length, limit);
  for (let at = 0; at < end; at += 16) {
    const part = stored.slice(at, Math.min(at + 16, end));
    const hex = toBytes(part).toString("hex").replace(/(..)/g, "$1 ");
    const printable = part.replace(/[^\x20-\x7e]/g, ".");
    lines.push(
      `${at.toString(16).padStart(8, "0")}  ${hex.padEnd(48)} ${printable}`,
    );
  }
  return lines.join("\n");
}

const ON_OFF: Record<string, number> = {
  on: 1,
  off: 0,
  true: 1,
  false: 0,
  online: 1,
  offline: 0,
  open: 1,
  closed: 0,
};

/** The value to draw, or null if it is neither a number nor a switch. */
export function toNumber(
  value: unknown,
): { value: number; onOff: boolean } | null {
  if (typeof value === "number") return { value, onOff: false };
  if (typeof value === "boolean") return { value: value ? 1 : 0, onOff: true };
  if (value instanceof BigNumber) {
    return { value: Number(value.source), onOff: false };
  }
  if (typeof value !== "string") return null;
  const word = ON_OFF[value.trim().toLowerCase()];
  if (word !== undefined) return { value: word, onOff: true };
  // "21.4 °C" and "55%" are numbers with a unit; "2026-12-28", "10.0.0.1" and "12ab" are not numbers.
  const match =
    /^\s*([+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?:\s*[%°][a-z]?|\s+[a-zµ³²/]{1,6})?\s*$/i.exec(
      value,
    );
  return match ? { value: Number(match[1]), onOff: false } : null;
}

const isBranch = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !(value instanceof BigNumber);

/** A key as part of a path. Keys with dots or brackets are quoted, so that paths stay unique. */
const join = (path: string, key: string, inArray: boolean) => {
  if (inArray) return `${path}[${key}]`;
  const name = /^[^.[\]"]+$/.test(key) ? key : JSON.stringify(key);
  return path ? `${path}.${name}` : name;
};

/** Every value in a JSON document with its path. Stops at the limit. */
export function leaves(value: unknown, limit: number): Map<string, unknown> {
  const found = new Map<string, unknown>();
  const visit = (current: unknown, path: string, depth: number) => {
    if (found.size >= limit) return;
    if (!isBranch(current) || depth > DEPTH_LIMIT) {
      found.set(path, current);
      return;
    }
    const entries = Object.entries(current);
    if (entries.length === 0) found.set(path, current);
    for (const [key, child] of entries) {
      visit(child, join(path, key, Array.isArray(current)), depth + 1);
    }
  };
  visit(value, "", 0);
  return found;
}

/** The value as it would be written in JSON. */
export function show(value: unknown): string {
  if (value instanceof BigNumber) return value.source;
  if (isBranch(value)) return JSON.stringify(value);
  return JSON.stringify(value) ?? "";
}
