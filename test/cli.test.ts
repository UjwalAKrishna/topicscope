/** The built command, as a user runs it. */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { startBroker, type TestBroker, until } from "./helpers/broker.ts";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const BROKER = 18650;
const UI = 18651;
const TAKEN = 18652;

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const child: ChildProcess = spawn(process.execPath, [CLI, ...args], {
    env: { ...process.env, ...env },
  });
  const result = { child, output: "", code: null as number | null };
  child.stdout?.on("data", (data) => {
    result.output += data;
  });
  child.stderr?.on("data", (data) => {
    result.output += data;
  });
  child.on("exit", (code) => {
    result.code = code ?? -1;
  });
  return result;
}
const finished = async (args: string[]) => {
  const result = run(args);
  await until("the end", () => result.code !== null);
  return result;
};

describe("topicscope", () => {
  let broker: TestBroker;
  let directory: string;
  before(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "topicscope-cli-"));
    broker = await startBroker(BROKER, {
      authenticate: (_client, username, password, done) =>
        done(null, username === "me" && password?.toString() === "s3cret"),
    });
  });
  after(async () => {
    await broker.stop();
    await rm(directory, { recursive: true, force: true });
  });

  it("prints help and version", async () => {
    const help = await finished(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.output, /Usage: topicscope \[broker-url\]/);
    const version = await finished(["--version"]);
    assert.match(version.output, /^\d+\.\d+\.\d+\s*$/);
  });

  it("ends with 2 for wrong usage and 1 for a port in use", async () => {
    const wrong = await finished(["--qos", "7"]);
    assert.equal(wrong.code, 2);
    assert.match(wrong.output, /--qos must be a whole number from 0 to 2/);
    const blocker = net.createServer();
    await new Promise<void>((resolve) =>
      blocker.listen(TAKEN, "127.0.0.1", resolve),
    );
    const busy = await finished(["--port", String(TAKEN)]);
    blocker.close();
    assert.equal(busy.code, 1);
    assert.match(busy.output, /port 18652 is in use/);
  });

  it("connects, serves the page and hides the password", async () => {
    const session = run(
      [
        `mqtt://127.0.0.1:${BROKER}`,
        "--port",
        String(UI),
        "--data",
        directory,
        "--username",
        "me",
      ],
      { TOPICSCOPE_PASSWORD: "s3cret" },
    );
    try {
      await until("the connection", () =>
        /connected to 127\.0\.0\.1:18650 with MQTT 5/.test(session.output),
      );
      assert.match(session.output, /open +http:\/\/localhost:18651/);
      assert.ok(!session.output.includes("s3cret"));
      const files = [
        ["", "text/html"],
        ["app.js", "text/javascript"],
        ["chart.js", "text/javascript"],
        ["detail.js", "text/javascript"],
        ["dialogs.js", "text/javascript"],
        ["dom.js", "text/javascript"],
        ["lists.js", "text/javascript"],
        ["styles.css", "text/css"],
        ["favicon.svg", "image/svg+xml"],
      ];
      for (const [file, type] of files) {
        const response = await fetch(`http://127.0.0.1:${UI}/${file}`);
        assert.equal(response.status, 200, file);
        assert.ok(response.headers.get("content-type")?.startsWith(type ?? ""));
        assert.match(
          response.headers.get("content-security-policy") ?? "",
          /default-src 'none'/,
        );
        await response.arrayBuffer();
      }
      const missing = await fetch(`http://127.0.0.1:${UI}/package.json`);
      assert.equal(missing.status, 404);
    } finally {
      session.child.kill();
      await until("the end", () => session.code !== null);
    }
    // Windows has no signals; there the process is just ended.
    if (process.platform !== "win32") assert.equal(session.code, 0);
  });
});
