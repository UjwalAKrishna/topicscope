import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { readFile, rename, rm, stat } from "node:fs/promises";
import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseBrokerUrl } from "./broker-url.ts";
import type { BrokerSettings } from "./connection.ts";
import { diffPayloads } from "./diff.ts";
import type { TlsFiles } from "./mqtt/client.ts";
import { isValidFilter } from "./mqtt/topics.ts";
import { PRESETS } from "./names.ts";
import { asText, hexDump, indentJson, kindOf } from "./payload.ts";
import { summarizeRecording } from "./replay.ts";
import type { Session } from "./session.ts";
import type { StoredMessage, TopicNode } from "./store.ts";
import type {
  Diff,
  Frame,
  FrameParts,
  Message,
  Preset,
  ViewPatch,
} from "./types.ts";
import { historyRow, seriesOf, View } from "./view.ts";

export interface UiOptions {
  session: Session;
  /** Certificates only come from the command line. */
  tls: TlsFiles;
  /** Names besides localhost and IP addresses that may be in the address bar. */
  allowedHosts: string[];
  /** Shown in the form. */
  defaults: { url: string; filters: string[] };
}

const MAX_BODY = 256 * 1024;
const MAX_IMPORT = 1024 * 1024 * 1024;
const FRAME_MS = 200;
const HEX_LIMIT = 64 * 1024;
const MAX_VIEWS = 100;

/** Works from src/ and from dist/, which are both one level below the package folder. */
const PACKAGE = new URL("../", import.meta.url);
const FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "ui/index.html", type: "text/html; charset=utf-8" },
  "/styles.css": { file: "ui/styles.css", type: "text/css; charset=utf-8" },
  "/favicon.svg": { file: "ui/favicon.svg", type: "image/svg+xml" },
  ...Object.fromEntries(
    ["app", "chart", "detail", "dialogs", "dom", "lists"].map((name) => [
      `/${name}.js`,
      { file: `dist/ui/${name}.js`, type: "text/javascript; charset=utf-8" },
    ]),
  ),
};

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** One browser tab. */
interface Tab {
  view: View;
  stream: ServerResponse;
  /** What the page already has, part by part. */
  sent: Map<string, string>;
  revision: string;
  frames: number;
}

type Body = Record<string, unknown>;

const optionalText = (body: Body, key: string): string | undefined => {
  const value = body[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string")
    throw new HttpError(400, `${key} must be text`);
  return value;
};

const neededText = (body: Body, key: string): string => {
  const value = body[key];
  if (typeof value !== "string") throw new HttpError(400, `${key} is missing`);
  return value;
};

const neededSwitch = (body: Body, key: string): boolean => {
  const value = body[key];
  if (typeof value !== "boolean") {
    throw new HttpError(400, `${key} must be true or false`);
  }
  return value;
};

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(value));
}

/** The page, a small JSON API and one event stream per tab. */
export class UiServer {
  readonly #options: UiOptions;
  readonly #session: Session;
  readonly #tabs = new Map<string, Tab>();
  readonly #timer: NodeJS.Timeout;

  constructor(options: UiOptions) {
    this.#options = options;
    this.#session = options.session;
    this.#session.on("reset", () => {
      for (const { view } of this.#tabs.values()) view.use(this.#session.store);
    });
    this.#timer = setInterval(() => this.#tick(), FRAME_MS);
    this.#timer.unref();
  }

  createServer(): Server {
    const server = http.createServer((req, res) => {
      this.#handle(req, res).catch((error: Error) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        sendJson(res, error instanceof HttpError ? error.status : 500, {
          error: error.message,
        });
      });
    });
    server.on("close", () => clearInterval(this.#timer));
    return server;
  }

  #tick(): void {
    const { revision } = this.#session;
    for (const tab of this.#tabs.values()) {
      if (tab.revision === revision) continue;
      // A tab in the background may read slowly. It gets the newest state later instead of a queue.
      if (tab.stream.writableNeedDrain) continue;
      tab.revision = revision;
      const frame = this.#frame(tab);
      if (frame) tab.stream.write(`data: ${frame}\n\n`);
    }
  }

  /** The parts that differ from what the page has, as JSON. */
  #frame(tab: Tab): string {
    const { view } = tab;
    const parts: FrameParts = {
      status: this.#session.status,
      ...(view.tab === "tree"
        ? { tree: view.tree() }
        : { changes: view.changes() }),
      detail: view.detail(),
    };
    const fresh: string[] = [];
    for (const [key, value] of Object.entries(parts)) {
      const json = JSON.stringify(value);
      if (tab.sent.get(key) === json) continue;
      tab.sent.set(key, json);
      fresh.push(`${JSON.stringify(key)}:${json}`);
    }
    if (fresh.length === 0) return "";
    return `{"n":${++tab.frames},${fresh.join(",")}}`;
  }

  /** A page on another site can point its own name at this address; the Host header gives it away. */
  #isAllowedHost(host: string | undefined): boolean {
    const name = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(host ?? "")?.[1];
    if (!name) return false;
    if (name.toLowerCase() === "localhost") return true;
    if (isIP(name.replace(/^\[|\]$/g, "")) !== 0) return true;
    return this.#options.allowedHosts.includes(name.toLowerCase());
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { host, origin } = req.headers;
    if (!this.#isAllowedHost(host)) {
      throw new HttpError(
        403,
        "this host name is not allowed; start topicscope with --allow-host",
      );
    }
    if (origin !== undefined && !isSameHost(origin, host as string)) {
      throw new HttpError(403, "cross-origin requests are not allowed");
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/api/")) {
      await this.#api(req, res, url);
      return;
    }
    const entry = req.method === "GET" ? FILES[url.pathname] : undefined;
    if (!entry) throw new HttpError(404, "not found");
    const content = await readFile(fileURLToPath(new URL(entry.file, PACKAGE)));
    res.writeHead(200, { ...SECURITY_HEADERS, "content-type": entry.type });
    res.end(content);
  }

  async #api(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const { pathname, searchParams } = url;
    const route = `${req.method} ${pathname.slice("/api/".length)}`;
    const file = /^(GET|DELETE) recordings\/(.+)$/.exec(route);
    if (file) {
      await this.#recordingFile(res, file[1] as string, file[2] as string);
      return;
    }
    switch (route) {
      case "GET stream":
        this.#openStream(res);
        return;
      case "GET defaults":
        return sendJson(res, 200, this.#options.defaults);
      case "GET message": {
        const node = this.#node(searchParams);
        return sendJson(
          res,
          200,
          describeMessage(messageIn(node, searchParams.get("seq"))),
        );
      }
      case "GET diff": {
        const node = this.#node(searchParams);
        const a = messageIn(node, searchParams.get("a"));
        const b = messageIn(node, searchParams.get("b"));
        const diff: Diff = {
          ...diffPayloads(a.data, b.data),
          equal: a.data === b.data && a.size === b.size,
          a: historyRow(a),
          b: historyRow(b),
        };
        return sendJson(res, 200, diff);
      }
      case "GET series":
        return sendJson(
          res,
          200,
          seriesOf(this.#node(searchParams), searchParams.get("field") ?? ""),
        );
      case "GET recordings":
        return sendJson(
          res,
          200,
          await this.#session.options.recordings.list(),
        );
      case "POST import":
        return sendJson(res, 200, await this.#import(req));
    }
    if (req.method !== "POST") throw new HttpError(404, "not found");
    const body = await readJson(req);
    sendJson(res, 200, (await this.#action(pathname, body)) ?? { ok: true });
  }

  async #action(pathname: string, body: Body): Promise<unknown> {
    const session = this.#session;
    switch (pathname.slice("/api/".length)) {
      case "view":
        return this.#patchView(body);
      case "connect":
        await session.connect(this.#settings(body));
        return;
      case "disconnect":
        await session.disconnect();
        return;
      case "mark":
        session.mark(neededSwitch(body, "on") ? Date.now() : null);
        return;
      case "reset":
        session.reset();
        return;
      case "preset": {
        const preset = neededText(body, "preset") as Preset;
        if (!PRESETS.includes(preset)) {
          throw new HttpError(400, "unknown preset");
        }
        session.enablePreset(preset, neededSwitch(body, "enabled"));
        return;
      }
    }
    // Refusals of the actions below are answers for the user, not failures of the server.
    try {
      switch (pathname.slice("/api/".length)) {
        case "record/start":
          return {
            name: await session.startRecording(neededSwitch(body, "snapshot")),
          };
        case "record/stop":
          await session.stopRecording();
          return;
        case "replay/plan":
          return await session.planReplay(
            neededText(body, "file"),
            neededSwitch(body, "keepRetain"),
          );
        case "replay/start":
          session.start("replay", body.token, body.confirm);
          return;
        case "clear/plan":
          return await session.planClear(
            neededText(body, "filter"),
            neededSwitch(body, "backup"),
          );
        case "clear/start":
          session.start("clear", body.token, body.confirm);
          return;
        case "job/stop":
          session.stopJob();
          return;
        case "job/dismiss":
          session.dismissJob();
          return;
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const { code } = error as NodeJS.ErrnoException;
      throw code === "ENOENT"
        ? new HttpError(404, "this recording does not exist")
        : new HttpError(409, (error as Error).message);
    }
    throw new HttpError(404, "not found");
  }

  #openStream(res: ServerResponse): void {
    if (this.#tabs.size >= MAX_VIEWS) {
      throw new HttpError(503, "too many open tabs");
    }
    const id = randomBytes(8).toString("hex");
    const tab: Tab = {
      view: new View(this.#session.store, this.#session.names),
      stream: res,
      sent: new Map(),
      revision: "",
      frames: 0,
    };
    this.#tabs.set(id, tab);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "content-type": "text/event-stream",
    });
    res.write(`event: view\ndata: ${JSON.stringify(id)}\n\n`);
    res.on("close", () => this.#tabs.delete(id));
  }

  /** Answers with a frame right away, so that scrolling does not wait for the next tick. */
  #patchView(body: Body): Partial<Frame> {
    const tab = this.#tabs.get(neededText(body, "id"));
    if (!tab) throw new HttpError(410, "this view has expired");
    tab.view.patch(readPatch(body));
    tab.revision = this.#session.revision;
    const frame = this.#frame(tab);
    return frame ? JSON.parse(frame) : {};
  }

  #settings(body: Body): BrokerSettings {
    let address: BrokerSettings["address"];
    try {
      address = parseBrokerUrl(neededText(body, "url"));
    } catch (error) {
      throw error instanceof HttpError
        ? error
        : new HttpError(400, (error as Error).message);
    }
    const username = optionalText(body, "username") ?? address.username;
    const password = optionalText(body, "password") ?? address.password;
    const { version, filters, qos } = body;
    if (version !== "auto" && version !== 4 && version !== 5) {
      throw new HttpError(400, "version must be auto, 4 or 5");
    }
    if (qos !== 0 && qos !== 1 && qos !== 2) {
      throw new HttpError(400, "qos must be 0, 1 or 2");
    }
    if (
      !Array.isArray(filters) ||
      filters.length === 0 ||
      filters.length > 100 ||
      !filters.every((one) => typeof one === "string" && isValidFilter(one))
    ) {
      throw new HttpError(400, "enter at least one valid topic filter");
    }
    const clientId = optionalText(body, "clientId");
    return {
      address: {
        ...address,
        ...(username !== undefined ? { username } : {}),
        ...(password !== undefined ? { password } : {}),
      },
      version,
      filters: [...new Set(filters as string[])],
      qos,
      ...(clientId !== undefined ? { clientId } : {}),
      tls: this.#options.tls,
    };
  }

  #node(params: URLSearchParams): TopicNode {
    const node = this.#session.store.topics.get(params.get("topic") ?? "");
    if (!node) throw new HttpError(404, "no message was seen on this topic");
    return node;
  }

  async #recordingFile(
    res: ServerResponse,
    method: string,
    name: string,
  ): Promise<void> {
    const { recordings } = this.#session.options;
    let file: string;
    let size: number;
    try {
      file = recordings.resolve(decodeURIComponent(name));
      ({ size } = await stat(file));
    } catch {
      throw new HttpError(404, "this recording does not exist");
    }
    if (method === "DELETE") {
      if (this.#session.status.recording?.name === path.basename(file)) {
        throw new HttpError(409, "this recording is still running");
      }
      await recordings.remove(path.basename(file));
      sendJson(res, 200, { ok: true });
      return;
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "content-type": "application/x-ndjson",
      "content-disposition": `attachment; filename="${path.basename(file)}"`,
      "content-length": size,
    });
    // A running recording grows; only send what was announced.
    await pipeline(
      size > 0
        ? createReadStream(file, { end: size - 1 })
        : createReadStream(file),
      res,
    );
  }

  /** Takes a recording from another machine. It has to be complete and valid before it appears in the list. */
  async #import(req: IncomingMessage): Promise<{ name: string }> {
    if (req.headers["content-type"] !== "application/x-ndjson") {
      throw new HttpError(415, "send application/x-ndjson");
    }
    const { recordings } = this.#session.options;
    await recordings.create();
    const name = recordings.newName("imported-", "file");
    const target = recordings.resolve(name);
    const partial = `${target}.part`;
    let size = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > MAX_IMPORT)
          done(new HttpError(413, "the file is over 1 GB"));
        else done(null, chunk);
      },
    });
    try {
      await pipeline(req, limit, createWriteStream(partial, { flags: "wx" }));
      try {
        await summarizeRecording(partial);
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
      await rename(partial, target);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
    return { name };
  }
}

function isSameHost(origin: string, host: string): boolean {
  try {
    return new URL(origin).host === new URL(`http://${host}`).host;
  } catch {
    return false;
  }
}

async function readJson(req: IncomingMessage): Promise<Body> {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "send application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "the body is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "send a JSON object");
  }
  return value as Body;
}

function readPatch(body: Body): ViewPatch {
  const patch: ViewPatch = {};
  for (const key of ["offset", "limit"] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || (value as number) < 0) {
      throw new HttpError(400, `${key} must be a whole number`);
    }
    patch[key] = value as number;
  }
  for (const key of ["search", "toggle", "reveal"] as const) {
    if (body[key] !== undefined) patch[key] = neededText(body, key);
  }
  if (body.topic !== undefined) {
    patch.topic = body.topic === null ? null : neededText(body, "topic");
  }
  if (body.all === "open" || body.all === "closed") patch.all = body.all;
  if (body.tab === "tree" || body.tab === "changes") patch.tab = body.tab;
  if (body.quietFirst !== undefined) {
    patch.quietFirst = neededSwitch(body, "quietFirst");
  }
  return patch;
}

function messageIn(node: TopicNode, seq: string | null): StoredMessage {
  const message = node.history.find((one) => String(one.seq) === seq);
  if (!message) {
    throw new HttpError(404, "this message is no longer in the history");
  }
  return message;
}

function describeMessage(message: StoredMessage): Message {
  const { data, size } = message;
  const text = asText(data);
  const kind = kindOf(data);
  return {
    ...historyRow(message),
    kind,
    truncated: size > data.length,
    json: text !== null && kind === "json" ? indentJson(text) : null,
    text,
    hex: hexDump(data, HEX_LIMIT),
    hexCut: data.length > HEX_LIMIT,
    properties: message.properties,
  };
}
