import type { MqttClient } from "./mqtt/client.ts";
import type { Publish } from "./mqtt/codec.ts";

/** The broker has sent all retained messages when nothing came for this long. */
const QUIET_MS = 1000;
const LONGEST_SCAN_MS = 60_000;

export interface ScanTiming {
  quietMs?: number;
  longestMs?: number;
}

/**
 * Asks the broker which messages it retains for a filter. Brokers send them right after a
 * subscription, with the retain flag set, but do not say when they are done.
 */
export async function scanRetained(
  client: MqttClient,
  filter: string,
  { quietMs = QUIET_MS, longestMs = LONGEST_SCAN_MS }: ScanTiming = {},
): Promise<Map<string, Publish>> {
  const found = new Map<string, Publish>();
  let last = Date.now();
  let oversize = false;
  const onMessage = (message: Publish) => {
    if (message.topic.startsWith("$")) return;
    // Live messages do not count, except that they can empty a topic while we look.
    if (message.payload.length === 0) found.delete(message.topic);
    else if (message.retain) {
      found.set(message.topic, message);
      last = Date.now();
    }
  };
  const onOversize = () => {
    oversize = true;
  };
  client.on("message", onMessage);
  client.on("oversize", onOversize);
  try {
    const [refused] = await client.subscribe([filter], 0);
    if (refused) throw new Error(`the filter was refused: ${refused.reason}`);
    const start = Date.now();
    last = Math.max(last, start);
    while (Date.now() - last < quietMs) {
      if (Date.now() - start > longestMs) {
        throw new Error(
          "the broker is still sending retained messages after a minute; use a narrower filter",
        );
      }
      if (!client.connected) {
        throw new Error("the connection was lost during the scan");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (oversize) {
      throw new Error(
        "a message is larger than 32 MB, so the list would not be complete",
      );
    }
    return found;
  } finally {
    client.off("message", onMessage);
    client.off("oversize", onOversize);
  }
}

/**
 * Publishes an empty retained message to each topic, which is how MQTT deletes one.
 * A refusal for one topic does not stop the others; the scan afterwards shows what is left.
 */
export async function clearRetained(
  client: MqttClient,
  topics: string[],
  signal: AbortSignal,
  onProgress: (done: number) => void,
): Promise<void> {
  let done = 0;
  let next = 0;
  let failure: Error | null = null;
  const worker = async () => {
    while (next < topics.length && !signal.aborted && !failure) {
      const topic = topics[next++] as string;
      try {
        await client.publish({
          topic,
          payload: Buffer.alloc(0),
          qos: 1,
          retain: true,
        });
      } catch (error) {
        if (!client.connected) failure ??= error as Error;
      }
      if (!failure) onProgress(++done);
    }
  };
  await Promise.all(Array.from({ length: 20 }, worker));
  if (failure) throw failure;
}
