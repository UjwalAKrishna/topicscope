import { EventEmitter } from "node:events";
import { Confirmation } from "./confirmation.ts";
import {
  BrokerConnection,
  type BrokerSettings,
  openSecondClient,
} from "./connection.ts";
import type { MqttClient } from "./mqtt/client.ts";
import type { Publish } from "./mqtt/codec.ts";
import { isValidFilter } from "./mqtt/topics.ts";
import { DeviceNames, PRESETS } from "./names.ts";
import { toBytes } from "./payload.ts";
import { Recorder, type RecordingFolder } from "./recording.ts";
import { replay, summarizeRecording } from "./replay.ts";
import { clearRetained, type ScanTiming, scanRetained } from "./retained.ts";
import { MAX_STORED_PAYLOAD, type StoreLimits, TopicStore } from "./store.ts";
import type {
  ClearPlan,
  ConnectionState,
  JobState,
  Preset,
  ReplayPlan,
  Status,
} from "./types.ts";

export interface SessionOptions {
  version: string;
  readOnly: boolean;
  limits: StoreLimits;
  recordings: RecordingFolder;
  scan?: ScanTiming;
}

type Work =
  | { kind: "replay"; name: string; keepRetain: boolean; messages: number }
  | {
      kind: "clear";
      messages: Map<string, Publish>;
      backup: boolean;
      filter: string;
    };

interface Events {
  change: [];
  /** Everything collected so far belongs to another broker. */
  reset: [];
}

const IDLE: ConnectionState = {
  phase: "idle",
  broker: null,
  host: null,
  secure: false,
  version: null,
  filters: [],
  qos: 0,
  refused: [],
  error: null,
  retryAt: null,
};

/** How many topics of a plan or a result are sent to the page by name. */
const LISTED = 500;

/** Ties the broker, the store, the recorder and the two jobs that publish together. */
export class Session extends EventEmitter<Events> {
  readonly options: SessionOptions;
  readonly names = new DeviceNames();
  store: TopicStore;
  #connection: BrokerConnection | null = null;
  #recorder: Recorder | null = null;
  #recordingError: string | null = null;
  #confirmation = new Confirmation<Work>();
  #job: JobState | null = null;
  #abort: AbortController | null = null;
  #oversize = 0;
  #rate = 0;
  #countedMessages = 0;
  #rateTimer: NodeJS.Timeout;
  #revision = 0;

  constructor(options: SessionOptions) {
    super();
    this.options = options;
    this.store = new TopicStore(options.limits);
    this.#rateTimer = setInterval(() => {
      const rate = this.store.messages - this.#countedMessages;
      this.#countedMessages = this.store.messages;
      if (rate !== this.#rate) {
        this.#rate = rate;
        this.#changed();
      }
    }, 1000);
    this.#rateTimer.unref();
  }

  /** Changes whenever a frame could look different. */
  get revision(): string {
    return `${this.store.revision} ${this.names.revision} ${this.#revision}`;
  }

  get status(): Status {
    const { store, names, options } = this;
    return {
      version: options.version,
      readOnly: options.readOnly,
      connection: this.#connection?.state ?? IDLE,
      topics: store.topics.size,
      messages: store.messages,
      rate: this.#rate,
      history: store.history,
      historyWanted: options.limits.history,
      memory: store.memory,
      memoryLimit: options.limits.memory,
      ignored: store.ignored,
      oversize: this.#oversize,
      presets: Object.fromEntries(
        PRESETS.map((preset) => [
          preset,
          { enabled: names.enabled[preset], names: names.count(preset) },
        ]),
      ) as Status["presets"],
      recording: this.#recorder?.state ?? null,
      recordingError: this.#recordingError,
      job: this.#job,
    };
  }

  async connect(settings: BrokerSettings): Promise<void> {
    await this.disconnect();
    this.reset();
    const connection = new BrokerConnection(settings);
    this.#connection = connection;
    connection.on("message", (message) => this.#receive(message));
    connection.on("oversize", () => {
      this.#oversize++;
      this.#changed();
    });
    connection.on("change", () => {
      if (connection.state.phase !== "connected") this.#confirmation.cancel();
      this.#changed();
    });
    void connection.start();
  }

  async disconnect(): Promise<void> {
    this.#confirmation.cancel();
    this.stopJob();
    await this.stopRecording();
    const connection = this.#connection;
    this.#connection = null;
    connection?.removeAllListeners();
    await connection?.close();
    this.#changed();
  }

  async close(): Promise<void> {
    clearInterval(this.#rateTimer);
    await this.disconnect();
  }

  /** Forgets all topics and messages. */
  reset(): void {
    this.store = new TopicStore(this.options.limits);
    this.names.clear();
    this.#oversize = 0;
    this.#countedMessages = 0;
    this.#rate = 0;
    this.#job = null;
    this.emit("reset");
    this.#changed();
  }

  /** Null takes the mark away. */
  mark(time: number | null): void {
    if (time === null) this.store.unmark();
    else this.store.mark(time);
    this.#changed();
  }

  enablePreset(preset: Preset, enabled: boolean): void {
    this.names.enable(preset, enabled);
    this.#changed();
  }

  /** With a snapshot, the recording starts with the retained messages that are known now. */
  async startRecording(snapshot: boolean): Promise<string> {
    if (this.#recorder) throw new Error("a recording is already running");
    const { broker } = this.#need().state;
    const { recordings } = this.options;
    await recordings.create();
    const name = recordings.newName("", broker as string);
    this.#recordingError = null;
    const recorder = new Recorder(
      recordings.resolve(name),
      broker as string,
      (error) => {
        this.#recordingError = `the recording stopped: ${error.message}`;
        this.#recorder = null;
        this.#changed();
      },
    );
    if (snapshot) {
      for (const message of this.#knownRetained()) recorder.add(message, 0);
    }
    this.#recorder = recorder;
    this.#changed();
    return name;
  }

  async stopRecording(): Promise<void> {
    const recorder = this.#recorder;
    if (!recorder) return;
    this.#recorder = null;
    await recorder.stop();
    this.#changed();
  }

  async planReplay(name: string, keepRetain: boolean): Promise<ReplayPlan> {
    const connection = this.#mayPublish();
    if (this.#recorder?.name === name) {
      throw new Error("this recording is still running; stop it first");
    }
    const summary = await summarizeRecording(
      this.options.recordings.resolve(name),
    );
    if (summary.messages === 0) {
      throw new Error("there is nothing to replay in this recording");
    }
    this.#sameConnection(connection);
    const { broker, host, version } = connection.state;
    const token = this.#confirmation.offer(
      { kind: "replay", name, keepRetain, messages: summary.messages },
      host as string,
    );
    return {
      token,
      file: name,
      target: broker as string,
      confirm: host as string,
      messages: summary.messages,
      topics: summary.topics,
      durationMs: summary.durationMs,
      retained: keepRetain ? summary.retained : 0,
      skipped: summary.skipped,
      droppedProperties: version === 5 ? 0 : summary.withProperties,
      commandTopics: summary.commandTopics,
      sample: summary.sample,
    };
  }

  async planClear(filter: string, backup: boolean): Promise<ClearPlan> {
    const connection = this.#mayPublish();
    if (!isValidFilter(filter))
      throw new Error("this is not a valid topic filter");
    if (filter.startsWith("$")) {
      throw new Error("topics that start with $ belong to the broker");
    }
    const messages = await this.#withSecondClient(connection, (client) =>
      scanRetained(client, filter, this.options.scan),
    );
    this.#sameConnection(connection);
    const { broker, host } = connection.state;
    const topics = [...messages.keys()].sort();
    const token = this.#confirmation.offer(
      { kind: "clear", messages, backup, filter },
      host as string,
    );
    return {
      token,
      target: broker as string,
      confirm: host as string,
      filter,
      count: topics.length,
      topics: topics.slice(0, LISTED),
    };
  }

  /** Starts what was planned. Throws if the confirmation is not right. */
  start(kind: Work["kind"], token: unknown, typed: unknown): void {
    const connection = this.#mayPublish();
    const work = this.#confirmation.accept(token, typed);
    if (work.kind !== kind) throw new Error("this plan is for something else");
    const abort = new AbortController();
    this.#abort = abort;
    const run =
      work.kind === "replay"
        ? this.#replay(connection, work, abort.signal)
        : this.#clear(connection, work, abort.signal);
    run
      .then((text) => {
        if (this.#abort !== abort) return;
        this.#updateJob({
          phase: abort.signal.aborted ? "stopped" : "done",
          text,
        });
      })
      .catch((error: Error) => {
        if (this.#abort !== abort) return;
        this.#updateJob({ phase: "failed", text: error.message });
      });
  }

  stopJob(): void {
    this.#abort?.abort();
  }

  dismissJob(): void {
    if (this.#job?.phase !== "running") this.#job = null;
    this.#changed();
  }

  async #replay(
    connection: BrokerConnection,
    work: Extract<Work, { kind: "replay" }>,
    signal: AbortSignal,
  ): Promise<string> {
    this.#job = {
      kind: "replay",
      phase: "running",
      total: work.messages,
      done: 0,
      text: work.name,
    };
    this.#changed();
    await replay({
      file: this.options.recordings.resolve(work.name),
      client: connection.client,
      keepRetain: work.keepRetain,
      signal,
      onProgress: (done) => this.#updateJob({ done }),
    });
    return work.name;
  }

  async #clear(
    connection: BrokerConnection,
    work: Extract<Work, { kind: "clear" }>,
    signal: AbortSignal,
  ): Promise<string> {
    const topics = [...work.messages.keys()];
    this.#job = {
      kind: "clear",
      phase: "running",
      total: topics.length,
      done: 0,
      text: work.filter,
    };
    this.#changed();
    let text = "";
    if (work.backup && topics.length > 0) {
      text = ` Backup: ${await this.#backUp(connection, work.messages.values())}`;
    }
    return this.#withSecondClient(connection, async (client) => {
      await clearRetained(client, topics, signal, (done) =>
        this.#updateJob({ done }),
      );
      const after = await this.#withSecondClient(connection, (scanner) =>
        scanRetained(scanner, work.filter, this.options.scan),
      );
      const left = topics.filter((topic) => after.has(topic));
      this.#updateJob({ left: left.slice(0, LISTED) });
      const cleared = topics.length - left.length;
      return `Cleared ${cleared} of ${topics.length} retained messages.${
        left.length > 0 && !signal.aborted
          ? ` The broker still has ${left.length}; it may not allow you to publish there, or a device published again.`
          : ""
      }${text}`;
    });
  }

  /** Resolves with the file name once the backup is on disk. */
  async #backUp(
    connection: BrokerConnection,
    messages: Iterable<Publish>,
  ): Promise<string> {
    const { recordings } = this.options;
    await recordings.create();
    const { broker } = connection.state;
    const name = recordings.newName("cleared-", broker as string);
    let failure: Error | null = null;
    const recorder = new Recorder(
      recordings.resolve(name),
      broker as string,
      (error) => {
        failure = error;
      },
    );
    for (const message of messages) recorder.add(message, 0);
    await recorder.stop();
    if (failure) {
      throw new Error(
        `nothing was cleared, because the backup failed: ${(failure as Error).message}`,
      );
    }
    return name;
  }

  async #withSecondClient<T>(
    connection: BrokerConnection,
    use: (client: MqttClient) => Promise<T>,
  ): Promise<T> {
    const { settings, client } = connection;
    const second = await openSecondClient({
      ...settings,
      version: client.version,
    });
    try {
      return await use(second);
    } finally {
      await second.end();
    }
  }

  *#knownRetained(): Generator<Publish> {
    for (const [topic, node] of this.store.topics) {
      const { latest } = node;
      // A cut payload would be a wrong one.
      if (!node.retained || !latest || latest.size > MAX_STORED_PAYLOAD)
        continue;
      yield {
        topic,
        payload: toBytes(latest.data),
        qos: latest.qos,
        retain: true,
        ...(latest.properties ? { properties: latest.properties } : {}),
      };
    }
  }

  #receive(message: Publish): void {
    this.#recorder?.add(message);
    const node = this.store.add(message, Date.now());
    if (node?.latest) this.names.learn(message.topic, node.latest.data);
  }

  #need(): BrokerConnection {
    if (this.#connection?.state.phase !== "connected") {
      throw new Error("not connected to a broker");
    }
    return this.#connection;
  }

  #mayPublish(): BrokerConnection {
    if (this.options.readOnly) {
      throw new Error("topicscope was started with --read-only");
    }
    if (this.#job?.phase === "running") {
      throw new Error(`a ${this.#job.kind} is running; stop it first`);
    }
    return this.#need();
  }

  /** A plan names a broker. It must still be the one we are connected to. */
  #sameConnection(connection: BrokerConnection): void {
    if (this.#need() !== connection) {
      throw new Error("the connection changed; try again");
    }
  }

  #updateJob(patch: Partial<JobState>): void {
    if (!this.#job) return;
    this.#job = { ...this.#job, ...patch };
    this.#changed();
  }

  #changed(): void {
    this.#revision++;
    this.emit("change");
  }
}
