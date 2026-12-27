import { diffJson } from "./diff.ts";
import { topicMatcher } from "./mqtt/topics.ts";
import type { DeviceNames } from "./names.ts";
import {
  asText,
  kindOf,
  leaves,
  parseJson,
  previewOf,
  toNumber,
} from "./payload.ts";
import type { StoredMessage, TopicNode, TopicStore } from "./store.ts";
import type {
  ChangeList,
  ChangeRow,
  Detail,
  FieldChange,
  HistoryRow,
  PayloadKind,
  Row,
  Series,
  TreeWindow,
  ViewPatch,
} from "./types.ts";

const MAX_ROWS = 400;
const MAX_CHANGE_ROWS = 200;
const MAX_HISTORY_ROWS = 500;
/** How many topics "quiet first" looks at, so that a frame stays cheap. */
const MAX_CHANGES_SORTED = 20_000;
const FIELDS_PER_CHANGE = 4;
const MAX_FIELDS = 100;

interface FlatRow {
  node: TopicNode;
  depth: number;
}

/** Which branches are open: all or none, with exceptions. */
class OpenState {
  byDefault: boolean;
  #exceptions = new Set<string>();

  constructor(byDefault: boolean) {
    this.byDefault = byDefault;
  }

  has(path: string): boolean {
    return this.byDefault !== this.#exceptions.has(path);
  }

  set(path: string, open: boolean): void {
    if (open === this.byDefault) this.#exceptions.delete(path);
    else this.#exceptions.add(path);
  }

  setAll(open: boolean): void {
    this.byDefault = open;
    this.#exceptions.clear();
  }
}

/** What one browser tab sees. The page gets a window of rows, never the whole tree. */
export class View {
  topic: string | null = null;
  tab: "tree" | "changes" = "tree";
  readonly #names: DeviceNames;
  #store: TopicStore;
  #offset = 0;
  #limit = 100;
  #search = "";
  #quietFirst = false;
  #open = new OpenState(false);
  #openInSearch = new OpenState(true);
  #flat: FlatRow[] = [];
  #matches: number | null = null;
  #revision = 0;
  #flatKey = "";
  #detail: Detail | null = null;
  #detailKey = "";

  constructor(store: TopicStore, names: DeviceNames) {
    this.#store = store;
    this.#names = names;
  }

  /** After a change of broker, everything known is gone. */
  use(store: TopicStore): void {
    this.#store = store;
    this.topic = null;
    this.#detail = null;
    this.#offset = 0;
    this.#revision++;
  }

  patch(patch: ViewPatch): void {
    if (patch.offset !== undefined) this.#offset = patch.offset;
    if (patch.limit !== undefined) {
      this.#limit = Math.min(patch.limit, MAX_ROWS);
    }
    if (patch.topic !== undefined) this.topic = patch.topic;
    if (patch.tab !== undefined) this.tab = patch.tab;
    if (patch.quietFirst !== undefined) this.#quietFirst = patch.quietFirst;
    if (patch.search !== undefined && patch.search !== this.#search) {
      this.#search = patch.search;
      this.#openInSearch.setAll(true);
      this.#revision++;
    }
    const open = this.#search ? this.#openInSearch : this.#open;
    if (patch.toggle !== undefined) {
      open.set(patch.toggle, !open.has(patch.toggle));
      this.#revision++;
    }
    if (patch.all !== undefined) {
      open.setAll(patch.all === "open");
      this.#revision++;
    }
    if (patch.reveal !== undefined) {
      const levels = patch.reveal.split("/");
      for (let i = 1; i < levels.length; i++) {
        open.set(levels.slice(0, i).join("/"), true);
      }
      this.#revision++;
      const at = this.#rows().findIndex(
        ({ node }) => node.path === patch.reveal,
      );
      if (at >= 0) this.#offset = Math.max(0, at - Math.floor(this.#limit / 2));
    }
  }

  tree(): TreeWindow {
    const flat = this.#rows();
    const offset = Math.max(
      0,
      Math.min(this.#offset, flat.length - this.#limit),
    );
    return {
      total: flat.length,
      offset,
      rows: flat
        .slice(offset, offset + this.#limit)
        .map((row) => this.#describe(row)),
      matches: this.#matches,
    };
  }

  changes(): ChangeList {
    const nodes: TopicNode[] = [];
    let total = 0;
    const wanted = this.#searchTest();
    const limit = this.#quietFirst ? MAX_CHANGES_SORTED : MAX_CHANGE_ROWS;
    for (const node of this.#store.recentlyChanged()) {
      if (wanted && !wanted(node.path)) continue;
      total++;
      if (nodes.length < limit) nodes.push(node);
      if (total >= MAX_CHANGES_SORTED) break;
    }
    if (this.#quietFirst) {
      const past = (node: TopicNode) => this.#store.changesBefore(node);
      const now = (node: TopicNode) => this.#store.changesOf(node);
      nodes.sort((a, b) => past(a) - past(b) || now(a) - now(b));
    }
    return {
      marked: this.#store.markedAt,
      total,
      rows: nodes.slice(0, MAX_CHANGE_ROWS).map((node) => {
        const name = this.#names.nearest(node.path);
        return {
          path: node.path,
          time: node.lastChange,
          count: this.#store.changesOf(node),
          ...lastChangeOf(node),
          ...(name ? { label: name.label } : {}),
        };
      }),
    };
  }

  detail(): Detail | null {
    const node =
      this.topic === null ? undefined : this.#store.topics.get(this.topic);
    if (!node) return null;
    const key = `${node.path} ${node.latest?.seq} ${node.history.length} ${node.below} ${this.#names.revision}`;
    if (this.#detail && key === this.#detailKey) return this.#detail;
    this.#detailKey = key;
    const name = this.#names.nearest(node.path);
    this.#detail = {
      path: node.path,
      ...(name ? { label: name.label, labelSource: name.preset } : {}),
      received: node.received,
      changed: node.changed,
      retained: node.retained,
      below: node.below,
      history: node.history.slice(-MAX_HISTORY_ROWS).map(historyRow).reverse(),
      kept: node.history.length,
      fields: numericFields(node.latest?.data ?? ""),
    };
    return this.#detail;
  }

  #describe({ node, depth }: FlatRow): Row {
    const { latest } = node;
    const name = this.#names.get(node.path);
    const open = this.#search ? this.#openInSearch : this.#open;
    return {
      path: node.path,
      name: node.name,
      depth,
      below: node.below,
      ...(node.hasChildren ? { open: open.has(node.path) } : {}),
      ...(name ? { label: name.label } : {}),
      ...(latest
        ? {
            ...glance(latest),
            time: latest.time,
            changed: node.lastChange,
            retained: node.retained,
          }
        : {}),
    };
  }

  #searchTest(): ((topic: string) => boolean) | null {
    const search = this.#search.trim();
    if (!search) return null;
    if (/[+#]/.test(search)) return topicMatcher(search);
    const wanted = search.toLowerCase();
    return (topic) =>
      topic.toLowerCase().includes(wanted) ||
      (this.#names.nearest(topic)?.label.toLowerCase().includes(wanted) ??
        false);
  }

  /** All rows that would be on a page of endless height. Kept until something moves. */
  #rows(): FlatRow[] {
    const names = this.#search ? this.#names.revision : 0;
    const key = `${this.#store.structure} ${this.#revision} ${names}`;
    if (key === this.#flatKey) return this.#flat;
    this.#flatKey = key;
    const wanted = this.#searchTest();
    this.#matches = null;
    const shown = wanted ? this.#matching(wanted) : null;
    const open = shown ? this.#openInSearch : this.#open;
    const flat: FlatRow[] = [];
    // Not recursive: a topic can have thousands of levels.
    const stack: { nodes: TopicNode[]; at: number }[] = [
      { nodes: this.#store.root.sorted(), at: 0 },
    ];
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as { nodes: TopicNode[]; at: number };
      const node = top.nodes[top.at++];
      if (!node) {
        stack.pop();
        continue;
      }
      if (shown && !shown.has(node)) continue;
      flat.push({ node, depth: stack.length - 1 });
      if (node.hasChildren && open.has(node.path)) {
        stack.push({ nodes: node.sorted(), at: 0 });
      }
    }
    this.#flat = flat;
    return flat;
  }

  /** The matching topics and everything above them. */
  #matching(wanted: (topic: string) => boolean): Set<TopicNode> {
    const shown = new Set<TopicNode>();
    let matches = 0;
    for (const [topic, node] of this.#store.topics) {
      if (!wanted(topic)) continue;
      matches++;
      for (
        let up: TopicNode | null = node;
        up && !shown.has(up);
        up = up.parent
      ) {
        shown.add(up);
      }
    }
    this.#matches = matches;
    return shown;
  }
}

export function historyRow(message: StoredMessage): HistoryRow {
  return {
    seq: message.seq,
    time: message.time,
    preview: previewOf(message.data),
    size: message.size,
    qos: message.qos,
    retain: message.retain,
    changed: message.changed,
  };
}

const glances = new WeakMap<
  StoredMessage,
  { value: string; kind: PayloadKind }
>();

/** Rows are sent several times a second, but a payload only has to be parsed once. */
function glance(message: StoredMessage): { value: string; kind: PayloadKind } {
  let found = glances.get(message);
  if (!found) {
    found = { value: previewOf(message.data), kind: kindOf(message.data) };
    glances.set(message, found);
  }
  return found;
}

const summaries = new WeakMap<
  StoredMessage,
  { changes: FieldChange[]; more: number }
>();

/** What was different in the last message that was different. */
function lastChangeOf(node: TopicNode): Pick<ChangeRow, "changes" | "more"> {
  let at = node.history.length - 1;
  while (at > 0 && !node.history[at]?.changed) at--;
  const after = node.history[at];
  const before = node.history[at - 1];
  if (!after) return { changes: [], more: 0 };
  let summary = summaries.get(after);
  if (!summary) {
    summary = summarize(before, after);
    summaries.set(after, summary);
  }
  return summary;
}

function summarize(before: StoredMessage | undefined, after: StoredMessage) {
  const fields = before ? diffJson(before.data, after.data) : null;
  if (!fields || fields.changes.length === 0) {
    const change = {
      field: "",
      before: before ? previewOf(before.data) : null,
      after: previewOf(after.data),
    };
    return { changes: [change], more: 0 };
  }
  const short = (value: string | null) =>
    value !== null && value.length > 60 ? `${value.slice(0, 60)}...` : value;
  return {
    changes: fields.changes
      .slice(0, FIELDS_PER_CHANGE)
      .map(({ field, before: from, after: to }) => ({
        field,
        before: short(from),
        after: short(to),
      })),
    more: Math.max(0, fields.changes.length - FIELDS_PER_CHANGE),
  };
}

const documentOf = (data: string): unknown => {
  const text = asText(data);
  if (text === null) return undefined;
  const value = parseJson(text);
  return value === undefined ? text : value;
};

/** Paths of the values a chart can show. The empty path is the payload itself. */
export function numericFields(data: string): string[] {
  const fields: string[] = [];
  for (const [field, value] of leaves(documentOf(data), 2000)) {
    if (toNumber(value)) fields.push(field);
    if (fields.length >= MAX_FIELDS) break;
  }
  return fields;
}

export function seriesOf(node: TopicNode, field: string): Series {
  const points: [number, number][] = [];
  let onOff = true;
  for (const { data, time } of node.history) {
    const found = toNumber(
      leaves(documentOf(data), Number.POSITIVE_INFINITY).get(field),
    );
    if (!found || !Number.isFinite(found.value)) continue;
    points.push([time, found.value]);
    onOff &&= found.onOff;
  }
  return { field, points, onOff: onOff && points.length > 0 };
}
