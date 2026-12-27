/** Shapes that travel between the server and the page. */

/** The protocol level in the CONNECT packet: 4 is MQTT 3.1.1. */
export type Version = 4 | 5;
export type QoS = 0 | 1 | 2;

export interface Properties {
  payloadFormat?: number;
  messageExpiry?: number;
  contentType?: string;
  responseTopic?: string;
  /** Hexadecimal. */
  correlationData?: string;
  subscriptionIds?: number[];
  userProperties?: [string, string][];
}

export type Preset = "zigbee2mqtt" | "tasmota" | "homeassistant";

export type PayloadKind =
  "empty" | "json" | "number" | "boolean" | "text" | "binary";

export interface ConnectionState {
  phase: "idle" | "connecting" | "connected" | "waiting" | "failed";
  broker: string | null;
  host: string | null;
  secure: boolean;
  version: Version | null;
  filters: string[];
  qos: QoS;
  refused: { filter: string; reason: string }[];
  error: string | null;
  retryAt: number | null;
}

export interface Row {
  path: string;
  name: string;
  depth: number;
  /** Undefined for a topic without children. */
  open?: boolean;
  /** Topics below this one. */
  below: number;
  /** Undefined for a level that never had a message of its own. */
  value?: string;
  kind?: PayloadKind;
  time?: number;
  changed?: number;
  retained?: boolean;
  label?: string;
}

export interface TreeWindow {
  total: number;
  offset: number;
  rows: Row[];
  /** Topics that match the search; null without a search. */
  matches: number | null;
}

export interface FieldChange {
  /** Empty for the payload as a whole. */
  field: string;
  before: string | null;
  after: string | null;
}

export interface ChangeRow {
  path: string;
  label?: string;
  time: number;
  /** Changes since topicscope started, or since the mark. */
  count: number;
  changes: FieldChange[];
  more: number;
}

export interface ChangeList {
  marked: number | null;
  total: number;
  rows: ChangeRow[];
}

export interface HistoryRow {
  seq: number;
  time: number;
  preview: string;
  size: number;
  qos: QoS;
  retain: boolean;
  changed: boolean;
}

export interface Detail {
  path: string;
  label?: string;
  labelSource?: string;
  received: number;
  changed: number;
  retained: boolean;
  below: number;
  /** Newest first, not more than a page can show. */
  history: HistoryRow[];
  kept: number;
  fields: string[];
}

export interface Message extends HistoryRow {
  kind: PayloadKind;
  truncated: boolean;
  /** Indented, with every number as it was sent. */
  json: string | null;
  text: string | null;
  hex: string;
  hexCut: boolean;
  properties: Properties | null;
}

export interface FieldDiff {
  type: "json";
  changes: FieldChange[];
  same: number;
}

export interface LineDiff {
  type: "text";
  lines: { sign: " " | "-" | "+"; text: string }[];
  cut: boolean;
}

export interface ByteDiff {
  type: "binary";
  rows: { offset: number; before: string; after: string; changed: boolean }[];
  cut: boolean;
}

export type Diff = (FieldDiff | LineDiff | ByteDiff) & {
  equal: boolean;
  a: HistoryRow;
  b: HistoryRow;
};

export interface Series {
  field: string;
  /** Time in ms since 1970, and value. On/off values become 1 and 0. */
  points: [number, number][];
  onOff: boolean;
}

export interface RecordingFile {
  name: string;
  size: number;
  modified: number;
}

export interface RecordingState {
  name: string;
  started: number;
  messages: number;
  bytes: number;
}

export type JobState = {
  kind: "replay" | "clear";
  phase: "running" | "done" | "stopped" | "failed";
  total: number;
  done: number;
  text: string;
  /** Topics that are still retained after a clear. */
  left?: string[];
};

export interface ReplayPlan {
  token: string;
  file: string;
  target: string;
  confirm: string;
  messages: number;
  topics: number;
  durationMs: number;
  retained: number;
  skipped: number;
  droppedProperties: number;
  commandTopics: string[];
  sample: string[];
}

export interface ClearPlan {
  token: string;
  target: string;
  confirm: string;
  filter: string;
  count: number;
  topics: string[];
}

export interface Status {
  version: string;
  readOnly: boolean;
  connection: ConnectionState;
  topics: number;
  messages: number;
  rate: number;
  /** Messages kept per topic right now; lower than asked for when memory is short. */
  history: number;
  historyWanted: number;
  memory: number;
  memoryLimit: number;
  ignored: number;
  oversize: number;
  presets: Record<Preset, { enabled: boolean; names: number }>;
  recording: RecordingState | null;
  recordingError: string | null;
  job: JobState | null;
}

/** What one browser tab is looking at. */
export interface ViewPatch {
  offset?: number;
  limit?: number;
  search?: string;
  toggle?: string;
  /** Opens every level above this topic. */
  reveal?: string;
  all?: "open" | "closed";
  topic?: string | null;
  tab?: "tree" | "changes";
  quietFirst?: boolean;
}

/** Parts that did not change since the last frame are left out. */
export interface FrameParts {
  status?: Status;
  tree?: TreeWindow;
  changes?: ChangeList;
  detail?: Detail | null;
}

/** Frames reach the page by stream and as answers, so an older one can arrive later. */
export interface Frame extends FrameParts {
  n: number;
}
