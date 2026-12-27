import type { MqttClient } from "./mqtt/client.ts";
import type { Properties, Publish } from "./mqtt/codec.ts";
import { readRecording } from "./recording.ts";

/** Topics by which devices are usually told to do something. */
const COMMAND =
  /(?:^|\/)(?:set|cmnd|cmd|command|commands|control|action)(?:\/|$)/i;

export interface RecordingSummary {
  messages: number;
  topics: number;
  durationMs: number;
  /** Messages with the retain flag. */
  retained: number;
  /** Messages on topics that start with $, which only a broker may publish. */
  skipped: number;
  withProperties: number;
  commandTopics: string[];
  sample: string[];
}

const LISTED = 50;

/** Reads the whole file, so that a broken line is found before the first message is sent. */
export async function summarizeRecording(
  file: string,
): Promise<RecordingSummary> {
  const topics = new Set<string>();
  const commandTopics = new Set<string>();
  const summary = {
    messages: 0,
    durationMs: 0,
    retained: 0,
    skipped: 0,
    withProperties: 0,
  };
  for await (const { t, message } of readRecording(file)) {
    if (message.topic.startsWith("$")) {
      summary.skipped++;
      continue;
    }
    summary.messages++;
    summary.durationMs = t;
    if (message.retain) summary.retained++;
    if (message.properties) summary.withProperties++;
    topics.add(message.topic);
    if (COMMAND.test(message.topic)) commandTopics.add(message.topic);
  }
  return {
    ...summary,
    topics: topics.size,
    commandTopics: [...commandTopics].slice(0, LISTED),
    sample: [...topics].slice(0, LISTED),
  };
}

/** Resolves early when the signal fires. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

const LONGEST_SLEEP = 60_000;

export interface ReplayOptions {
  file: string;
  client: MqttClient;
  /** Send the retain flag where the recording has it. Otherwise nothing is retained. */
  keepRetain: boolean;
  signal: AbortSignal;
  onProgress: (sent: number) => void;
}

/** Publishes a recording with the pauses it was recorded with. */
export async function replay(options: ReplayOptions): Promise<void> {
  const { client, signal, onProgress } = options;
  const start = performance.now();
  /** Messages with QoS 1 and 2 that the broker has not confirmed yet. */
  const open = new Set<Promise<void>>();
  let failure: Error | null = null;
  let sent = 0;
  for await (const { t, message } of readRecording(options.file)) {
    if (message.topic.startsWith("$")) continue;
    for (;;) {
      const left = start + t - performance.now();
      if (signal.aborted || failure || left <= 0) break;
      await sleep(Math.min(left, LONGEST_SLEEP), signal);
    }
    if (signal.aborted || failure) break;
    const sending = client
      .publish(prepare(message, options.keepRetain))
      .catch((error: Error) => {
        failure ??= error;
      })
      .finally(() => open.delete(sending));
    open.add(sending);
    // QoS 0 is done when the bytes are out. Waiting for the rest would change the timing.
    if (message.qos === 0 || open.size > 500) await sending;
    if (!failure) onProgress(++sent);
  }
  await Promise.all(open);
  if (failure) throw failure;
}

function prepare(message: Publish, keepRetain: boolean): Publish {
  const properties: Properties | undefined = message.properties;
  return {
    topic: message.topic,
    payload: message.payload,
    qos: message.qos,
    retain: keepRetain && message.retain,
    ...(properties ? { properties } : {}),
  };
}
