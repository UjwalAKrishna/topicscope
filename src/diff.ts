import { asText, leaves, parseJson, show, toBytes } from "./payload.ts";
import type { ByteDiff, FieldChange, FieldDiff, LineDiff } from "./types.ts";

const MAX_LINES = 2000;
const MAX_DIFF_BYTES = 16 * 1024;

const isDocument = (value: unknown) =>
  typeof value === "object" && value !== null;

/** Null if one of the two is not a JSON object or array. */
export function diffJson(before: string, after: string): FieldDiff | null {
  const a = asText(before);
  const b = asText(after);
  if (a === null || b === null) return null;
  const left = parseJson(a);
  const right = parseJson(b);
  if (!isDocument(left) || !isDocument(right)) return null;
  const old = leaves(left, Number.POSITIVE_INFINITY);
  const now = leaves(right, Number.POSITIVE_INFINITY);
  const changes: FieldChange[] = [];
  let same = 0;
  for (const [field, value] of old) {
    const from = show(value);
    if (!now.has(field)) changes.push({ field, before: from, after: null });
    else {
      const to = show(now.get(field));
      if (from === to) same++;
      else changes.push({ field, before: from, after: to });
    }
  }
  for (const [field, value] of now) {
    if (!old.has(field)) {
      changes.push({ field, before: null, after: show(value) });
    }
  }
  return { type: "json", changes, same };
}

/** Longest common subsequence after the equal start and end are taken off. */
export function diffLines(before: string, after: string): LineDiff {
  const allA = before.split(/\r?\n/);
  const allB = after.split(/\r?\n/);
  const cut = allA.length > MAX_LINES || allB.length > MAX_LINES;
  const a = allA.slice(0, MAX_LINES);
  const b = allB.slice(0, MAX_LINES);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const rows = endA - start;
  const columns = endB - start;
  const table = new Uint16Array((rows + 1) * (columns + 1));
  const at = (i: number, j: number) => table[i * (columns + 1) + j] as number;
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      table[i * (columns + 1) + j] =
        a[start + i] === b[start + j]
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const lines: LineDiff["lines"] = [];
  const add = (sign: " " | "-" | "+", text: string | undefined) =>
    lines.push({ sign, text: text ?? "" });
  for (let i = 0; i < start; i++) add(" ", a[i]);
  let i = 0;
  let j = 0;
  while (i < rows || j < columns) {
    if (i < rows && j < columns && a[start + i] === b[start + j]) {
      add(" ", a[start + i]);
      i++;
      j++;
    } else if (i < rows && (j >= columns || at(i + 1, j) >= at(i, j + 1))) {
      add("-", a[start + i++]);
    } else {
      add("+", b[start + j++]);
    }
  }
  for (let k = endA; k < a.length; k++) add(" ", a[k]);
  return { type: "text", lines, cut };
}

export function diffBytes(before: string, after: string): ByteDiff {
  const rows: ByteDiff["rows"] = [];
  const length = Math.max(before.length, after.length);
  const spaced = (part: string) =>
    toBytes(part)
      .toString("hex")
      .replace(/(..)(?=.)/g, "$1 ");
  for (let offset = 0; offset < Math.min(length, MAX_DIFF_BYTES); offset += 8) {
    const a = before.slice(offset, offset + 8);
    const b = after.slice(offset, offset + 8);
    rows.push({
      offset,
      before: spaced(a),
      after: spaced(b),
      changed: a !== b,
    });
  }
  return { type: "binary", rows, cut: length > MAX_DIFF_BYTES };
}

export function diffPayloads(
  before: string,
  after: string,
): FieldDiff | LineDiff | ByteDiff {
  const fields = diffJson(before, after);
  if (fields) return fields;
  const a = asText(before);
  const b = asText(after);
  return a !== null && b !== null ? diffLines(a, b) : diffBytes(before, after);
}
