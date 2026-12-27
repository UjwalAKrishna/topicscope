#!/usr/bin/env node
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { HELP, type Options, readOptions, UsageError } from "./args.ts";
import { formatAddress } from "./broker-url.ts";
import { RecordingFolder } from "./recording.ts";
import { Session } from "./session.ts";
import type { ConnectionState } from "./types.ts";
import { UiServer } from "./ui-server.ts";

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const say = (text: string) => process.stdout.write(`${text}\n`);

function listen(server: Server, { host, port }: Options): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "EADDRINUSE"
          ? new Error(`port ${port} is in use; choose another with --port`)
          : error,
      );
    });
    server.listen(port, host, resolve);
  });
}

function describe(state: ConnectionState): string {
  const { phase, broker, error } = state;
  switch (phase) {
    case "connected":
      return `connected to ${broker} with MQTT ${state.version === 5 ? "5" : "3.1.1"}`;
    case "waiting":
      return `${broker}: ${error}; trying again`;
    case "failed":
      return `${broker}: ${error}`;
    default:
      return "";
  }
}

async function main(options: Options): Promise<void> {
  const session = new Session({
    version,
    readOnly: options.readOnly,
    limits: {
      history: options.history,
      memory: options.memoryMb * 1024 * 1024,
    },
    recordings: new RecordingFolder(options.data),
  });
  const ui = new UiServer({
    session,
    tls: options.tls,
    allowedHosts: options.allowedHosts,
    defaults: { url: options.url, filters: options.filters },
  });
  const server = ui.createServer();
  await listen(server, options);

  const local = ["127.0.0.1", "0.0.0.0", "::", "::1"].includes(options.host);
  const name = local ? "localhost" : options.host;
  say(`topicscope ${version}`);
  say(
    `  open        http://${name.includes(":") ? `[${name}]` : name}:${options.port}`,
  );
  say(
    `  broker      ${options.broker ? formatAddress(options.broker.address) : "enter it on the page"}`,
  );
  say(`  recordings  ${session.options.recordings.directory}`);
  if (options.readOnly) say("  read-only   replay and clear are off");

  let last = "";
  session.on("change", () => {
    const line = describe(session.status.connection);
    if (line && line !== last) say(line);
    if (line) last = line;
  });
  if (options.broker) await session.connect(options.broker);

  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    await session.close();
    server.close();
    server.closeAllConnections();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}

try {
  const options = readOptions(process.argv.slice(2), process.env);
  if (options === "help") process.stdout.write(HELP);
  else if (options === "version") say(version);
  else await main(options);
} catch (error) {
  process.stderr.write(`topicscope: ${(error as Error).message}\n`);
  if (error instanceof UsageError) {
    process.stderr.write("Run topicscope --help for the flags.\n");
  }
  process.exit(error instanceof UsageError ? 2 : 1);
}
