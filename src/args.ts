import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseBrokerUrl } from "./broker-url.ts";
import type { BrokerSettings } from "./connection.ts";
import type { TlsFiles } from "./mqtt/client.ts";
import type { QoS } from "./mqtt/codec.ts";
import { isValidFilter } from "./mqtt/topics.ts";

export const DEFAULT_PORT = 18600;

export const HELP = `topicscope - look inside an MQTT broker

Usage: topicscope [broker-url] [flags]

  topicscope                                 enter the broker on the page
  topicscope mqtt://localhost                connect right away
  topicscope mqtts://user@broker.example     password from TOPICSCOPE_PASSWORD

Broker
  --sub <filter>       topic filter to subscribe to, repeatable (default "#")
  --mqtt <version>     auto, 5 or 3.1.1 (default auto)
  --qos <n>            highest QoS to subscribe with: 0, 1 or 2 (default 0)
  --username <name>    user name; the password comes from TOPICSCOPE_PASSWORD
  --client-id <id>     client id (default random)
  --ca <file>          PEM file with the certificate authority of the broker
  --cert <file>        PEM file with a client certificate
  --key <file>         PEM file with the key of the client certificate
  --insecure           accept any TLS certificate

Web app
  --port <n>           port (default ${DEFAULT_PORT})
  --host <address>     address to listen on (default 127.0.0.1)
  --allow-host <name>  accept this name in the address bar, repeatable
  --read-only          refuse replay and clear, the only things that publish

Data
  --history <n>        messages kept per topic (default 500)
  --memory <mb>        limit for everything kept in memory (default 256)
  --data <dir>         folder for recordings (default ~/.topicscope/recordings)

  --version, --help

Environment: TOPICSCOPE_URL, TOPICSCOPE_USERNAME, TOPICSCOPE_PASSWORD
`;

export class UsageError extends Error {}

export interface Options {
  port: number;
  host: string;
  allowedHosts: string[];
  readOnly: boolean;
  history: number;
  memoryMb: number;
  data: string;
  tls: TlsFiles;
  /** Without the password. */
  url: string;
  filters: string[];
  broker: BrokerSettings | null;
}

function wholeNumber(
  flag: string,
  value: string,
  min: number,
  max: number,
): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < min || number > max) {
    throw new UsageError(
      `--${flag} must be a whole number from ${min} to ${max}`,
    );
  }
  return number;
}

function readPem(flag: string, file: string | undefined): Buffer | undefined {
  if (file === undefined) return undefined;
  try {
    return readFileSync(file);
  } catch (error) {
    throw new UsageError(
      `--${flag}: cannot read ${file} (${(error as NodeJS.ErrnoException).code})`,
    );
  }
}

const VERSIONS: Record<string, BrokerSettings["version"]> = {
  auto: "auto",
  "5": 5,
  "5.0": 5,
  "3.1.1": 4,
};

/** Returns "help" or "version" when that is all that was asked for. */
export function readOptions(
  argv: string[],
  env: NodeJS.ProcessEnv,
): Options | "help" | "version" {
  const { values, positionals } = parse(argv);
  if (values.help) return "help";
  if (values.version) return "version";
  if (positionals.length > 1) {
    throw new UsageError(`unexpected argument ${positionals[1]}`);
  }
  const version = VERSIONS[values.mqtt];
  if (!version) throw new UsageError("--mqtt must be auto, 5 or 3.1.1");
  const filters = values.sub ?? ["#"];
  for (const filter of filters) {
    if (!isValidFilter(filter)) {
      throw new UsageError(`--sub: ${filter} is not a valid topic filter`);
    }
  }
  const qos = wholeNumber("qos", values.qos, 0, 2) as QoS;
  const ca = readPem("ca", values.ca);
  const cert = readPem("cert", values.cert);
  const key = readPem("key", values.key);
  if (!cert !== !key) throw new UsageError("--cert and --key go together");
  const tls: TlsFiles = {
    ...(ca ? { ca } : {}),
    ...(cert ? { cert } : {}),
    ...(key ? { key } : {}),
    insecure: values.insecure,
  };
  const url = positionals[0] ?? env.TOPICSCOPE_URL ?? "";
  const username = values.username ?? env.TOPICSCOPE_USERNAME;
  let broker: BrokerSettings | null = null;
  if (url) {
    let address: BrokerSettings["address"];
    try {
      address = parseBrokerUrl(url);
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    const password = address.password ?? env.TOPICSCOPE_PASSWORD;
    broker = {
      address: {
        ...address,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
      },
      version,
      filters,
      qos,
      tls,
      ...(values["client-id"] ? { clientId: values["client-id"] } : {}),
    };
  }
  return {
    port: wholeNumber("port", values.port, 1, 65_535),
    host: values.host,
    allowedHosts: (values["allow-host"] ?? []).map((name) =>
      name.toLowerCase(),
    ),
    readOnly: values["read-only"],
    history: wholeNumber("history", values.history, 2, 1_000_000),
    memoryMb: wholeNumber("memory", values.memory, 16, 65_536),
    data: values.data ?? path.join(os.homedir(), ".topicscope", "recordings"),
    tls,
    url: url.replace(/^([^/]*\/\/)?[^@/]*@/, "$1"),
    filters,
    broker,
  };
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        sub: { type: "string", multiple: true },
        mqtt: { type: "string", default: "auto" },
        qos: { type: "string", default: "0" },
        username: { type: "string" },
        "client-id": { type: "string" },
        ca: { type: "string" },
        cert: { type: "string" },
        key: { type: "string" },
        insecure: { type: "boolean", default: false },
        port: { type: "string", default: String(DEFAULT_PORT) },
        host: { type: "string", default: "127.0.0.1" },
        "allow-host": { type: "string", multiple: true },
        "read-only": { type: "boolean", default: false },
        history: { type: "string", default: "500" },
        memory: { type: "string", default: "256" },
        data: { type: "string" },
        version: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}
