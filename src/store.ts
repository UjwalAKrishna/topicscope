import type { Properties, Publish, QoS } from "./mqtt/codec.ts";
import { toStored } from "./payload.ts";

export interface StoredMessage {
  seq: number;
  time: number;
  /** One character per byte, see payload.ts. */
  data: string;
  /** Size as received; larger than `data` when the payload was cut. */
  size: number;
  qos: QoS;
  retain: boolean;
  changed: boolean;
  properties: Properties | null;
}

export interface StoreLimits {
  /** Messages per topic. */
  history: number;
  /** Bytes, estimated. */
  memory: number;
}

export const MAX_STORED_PAYLOAD = 1024 * 1024;
/** A diff needs two. */
const LEAST_HISTORY = 2;
/** Rough cost of the objects around the data: heap growth measured with Node.js 26, rounded up. */
const MESSAGE_COST = 150;
const TOPIC_COST = 150;
const NODE_COST = 480;

const NONE: TopicNode[] = [];

const byName = (a: TopicNode, b: TopicNode) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** One level of a topic name. It is a topic itself once it has received a message. */
export class TopicNode {
  readonly name: string;
  readonly path: string;
  readonly parent: TopicNode | null;
  /** Made when needed: most nodes are leaves, and an empty Map is not small. */
  #children: Map<string, TopicNode> | null = null;
  /** Topics below this one, not counting itself. */
  below = 0;
  /** Oldest first. */
  history: StoredMessage[] = [];
  received = 0;
  changed = 0;
  /** `changed` when the mark was set. */
  changedAtMark = 0;
  markSeen = 0;
  retained = false;
  lastChange = 0;
  /** Neighbours in the list of topics by time of change. */
  newer: TopicNode | null = null;
  older: TopicNode | null = null;
  #sorted: TopicNode[] = NONE;
  #added: TopicNode[] = NONE;

  constructor(name: string, parent: TopicNode | null) {
    this.name = name;
    this.parent = parent;
    this.path = parent?.parent ? `${parent.path}/${name}` : name;
  }

  get latest(): StoredMessage | undefined {
    return this.history[this.history.length - 1];
  }

  get hasChildren(): boolean {
    return this.#children !== null;
  }

  child(name: string): TopicNode | undefined {
    return this.#children?.get(name);
  }

  addChild(name: string): TopicNode {
    const node = new TopicNode(name, this);
    this.#children ??= new Map();
    this.#children.set(name, node);
    if (this.#added === NONE) this.#added = [];
    this.#added.push(node);
    return node;
  }

  /** New children are merged in, so that a flood of topics on one level is not sorted again and again. */
  sorted(): TopicNode[] {
    if (this.#added.length === 0) return this.#sorted;
    const added = this.#added.sort(byName);
    this.#added = NONE;
    const old = this.#sorted;
    const all: TopicNode[] = [];
    let i = 0;
    for (const node of added) {
      while (i < old.length && byName(old[i] as TopicNode, node) < 0) {
        all.push(old[i++] as TopicNode);
      }
      all.push(node);
    }
    while (i < old.length) all.push(old[i++] as TopicNode);
    this.#sorted = all;
    return all;
  }
}

/** Everything topicscope remembers about a broker, in memory. */
export class TopicStore {
  readonly limits: StoreLimits;
  root = new TopicNode("", null);
  topics = new Map<string, TopicNode>();
  messages = 0;
  memory = 0;
  history: number;
  /** Messages on new topics that were not stored because the memory is full. */
  ignored = 0;
  /** Goes up when a topic appears. */
  structure = 0;
  /** Goes up with every message. */
  revision = 0;
  markedAt: number | null = null;
  #mark = 0;
  #seq = 0;
  #newest: TopicNode | null = null;

  constructor(limits: StoreLimits) {
    this.limits = limits;
    this.history = limits.history;
  }

  add(message: Publish, time: number): TopicNode | null {
    this.messages++;
    this.revision++;
    let node = this.topics.get(message.topic);
    if (!node) {
      if (this.memory > this.limits.memory) {
        this.ignored++;
        return null;
      }
      node = this.#create(message.topic);
    }
    const { payload } = message;
    const data = toStored(
      payload.length > MAX_STORED_PAYLOAD
        ? payload.subarray(0, MAX_STORED_PAYLOAD)
        : payload,
    );
    const before = node.latest;
    const changed =
      before !== undefined &&
      (before.size !== payload.length || before.data !== data);
    const stored: StoredMessage = {
      seq: ++this.#seq,
      time,
      // Many devices repeat the same payload; one copy is enough.
      data: before && !changed ? before.data : data,
      size: payload.length,
      qos: message.qos,
      retain: message.retain,
      changed,
      properties: message.properties ?? null,
    };
    node.history.push(stored);
    node.received++;
    // Live messages on MQTT 3.1.1 never carry the flag, so its absence proves nothing.
    if (message.retain) node.retained = payload.length > 0;
    this.memory += costOf(stored);
    if (changed) this.#touch(node, time);
    this.#trim(node);
    if (this.memory > this.limits.memory) this.#shrink();
    return node;
  }

  /** From now on, the list of changes starts empty. */
  mark(time: number): void {
    this.#mark++;
    this.markedAt = time;
    this.revision++;
  }

  unmark(): void {
    this.markedAt = null;
    this.revision++;
  }

  /** Changes since the mark, or since the start without one. */
  changesOf(node: TopicNode): number {
    if (this.markedAt === null) return node.changed;
    return node.markSeen === this.#mark ? node.changed - node.changedAtMark : 0;
  }

  /** How often a topic changed before the mark. */
  changesBefore(node: TopicNode): number {
    return node.changed - this.changesOf(node);
  }

  /** Topics that changed (since the mark), newest first. */
  *recentlyChanged(): Generator<TopicNode> {
    for (let node = this.#newest; node; node = node.older) {
      if (this.markedAt !== null && node.markSeen !== this.#mark) return;
      yield node;
    }
  }

  #create(topic: string): TopicNode {
    let node = this.root;
    let start = 0;
    while (start <= topic.length) {
      const slash = topic.indexOf("/", start);
      const end = slash === -1 ? topic.length : slash;
      const name = topic.slice(start, end);
      const next = node.child(name);
      if (!next) this.memory += NODE_COST + name.length;
      node = next ?? node.addChild(name);
      start = end + 1;
    }
    this.topics.set(topic, node);
    for (let up = node.parent; up; up = up.parent) up.below++;
    this.memory += TOPIC_COST + topic.length;
    this.structure++;
    return node;
  }

  #touch(node: TopicNode, time: number): void {
    if (node.markSeen !== this.#mark) {
      node.markSeen = this.#mark;
      node.changedAtMark = node.changed;
    }
    node.changed++;
    node.lastChange = time;
    if (this.#newest === node) return;
    if (node.newer) node.newer.older = node.older;
    if (node.older) node.older.newer = node.newer;
    node.newer = null;
    node.older = this.#newest;
    if (this.#newest) this.#newest.newer = node;
    this.#newest = node;
  }

  #trim(node: TopicNode): void {
    const extra = node.history.length - this.history;
    if (extra <= 0) return;
    for (const message of node.history.splice(0, extra)) {
      this.memory -= costOf(message);
    }
  }

  /** Halves all histories. New topics are ignored when that no longer helps. */
  #shrink(): void {
    while (
      this.memory > this.limits.memory * 0.9 &&
      this.history > LEAST_HISTORY
    ) {
      this.history = Math.max(LEAST_HISTORY, Math.floor(this.history / 2));
      for (const node of this.topics.values()) this.#trim(node);
    }
  }
}

function costOf(message: StoredMessage): number {
  const properties = message.properties
    ? JSON.stringify(message.properties).length * 2 + 200
    : 0;
  return MESSAGE_COST + message.data.length + properties;
}
