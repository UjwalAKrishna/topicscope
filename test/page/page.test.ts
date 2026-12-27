/** The page in Chromium, against the real server and an in-process broker. Needs `npm run build`. */
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { type Browser, chromium, type Page } from "playwright";
import type { MqttClient } from "../../src/mqtt/client.ts";
import type { Publish } from "../../src/mqtt/codec.ts";
import { RecordingFolder } from "../../src/recording.ts";
import { Session } from "../../src/session.ts";
import { UiServer } from "../../src/ui-server.ts";
import {
  connectTo,
  message,
  settingsFor,
  startBroker,
  type TestBroker,
  until,
} from "../helpers/broker.ts";

const BROKER = 18670;
const UI = 18671;

let broker: TestBroker;
let session: Session;
let server: Server;
let browser: Browser;
let page: Page;
let device: MqttClient;
let directory: string;
const problems: string[] = [];
const seen: Publish[] = [];

const say = (topic: string, payload: string | Buffer, retain = false) =>
  device.publish(message(topic, payload, { qos: 1, retain }));
const row = (topic: string) => page.locator(`.row[data-path="${topic}"]`);

before(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "topicscope-page-"));
  broker = await startBroker(BROKER);
  device = await connectTo(BROKER);
  session = new Session({
    version: "test",
    readOnly: false,
    limits: { history: 100, memory: 64 * 1024 * 1024 },
    recordings: new RecordingFolder(directory),
    scan: { quietMs: 200 },
  });
  await session.connect(settingsFor(BROKER));
  server = new UiServer({
    session,
    tls: {},
    allowedHosts: [],
    defaults: { url: "", filters: ["#"] },
  }).createServer();
  await new Promise<void>((resolve) => server.listen(UI, "127.0.0.1", resolve));
  browser = await chromium.launch();
  for (let i = 0; i < 3000; i++) await say(`many/${i}`, String(i));
  for (const value of [20, 21, 23]) {
    await say("room/climate", JSON.stringify({ temp: value, fan: value > 22 }));
    // A chart needs some width.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await say("room/html", "<img src=x onerror=alert(1)>");
  await say("room/raw", Buffer.from([0, 255, 1]));
  await say("old/1", "a", true);
  await say("old/2", "b", true);
});

beforeEach(async () => {
  await page?.close();
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("console", (one) => {
    if (one.type() === "error") problems.push(one.text());
  });
  page.on("pageerror", (error) => problems.push(String(error)));
  await page.goto(`http://localhost:${UI}/`);
  await row("room").waitFor();
});

after(async () => {
  await browser?.close();
  await session.close();
  server.close();
  server.closeAllConnections();
  await device.end();
  await broker.stop();
  await rm(directory, { recursive: true, force: true });
});

describe("the page", { timeout: 60_000 }, () => {
  it("only holds the rows near the visible part and fills in while scrolling", async () => {
    await row("many").locator(".arrow").click();
    await row("many/0").waitFor();
    assert.ok((await page.locator(".row").count()) < 100);
    await page.locator("#tree").evaluate((box) => {
      box.scrollTop = box.scrollHeight;
    });
    await row("room").waitFor();
    assert.ok(await row("many/999").isVisible());
    assert.ok((await page.locator(".row").count()) < 100);
  });

  it("can be used with the keyboard", async () => {
    await page.locator("#tree").focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await row("room/climate").waitFor();
    assert.equal(await row("room").getAttribute("aria-expanded"), "true");
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(
      () => document.querySelector("#topic")?.textContent === "room/climate",
    );
    await page.keyboard.press("ArrowLeft");
    await page.waitForFunction(
      () => document.querySelector("#topic")?.textContent === "room",
    );
  });

  it("shows value, history with diff, and chart", async () => {
    await page.fill("#search", "room/#");
    await row("room/climate").click();
    await page.locator("#value", { hasText: '"temp": 23' }).waitFor();
    await page.click('[data-format="hex"]');
    await page.locator("#value", { hasText: "00000000  7b 22" }).waitFor();
    await page.click("#tab-history");
    await page.locator("#diff del", { hasText: "21" }).waitFor();
    assert.deepEqual(await page.locator("#diff ins").allTextContents(), [
      "23",
      "true",
    ]);
    // The first message compared with the last.
    await page.locator("#history li").nth(2).locator("button").click();
    await page.locator("#diff .empty", { hasText: "oldest" }).waitFor();
    await page.locator("#history li").nth(0).locator("button").click();
    await page.click("text=Compare others with this one");
    await page.locator("#history li").nth(1).locator("button").click();
    await page.locator("#diff ins", { hasText: "21" }).waitFor();
    await page.click("#tab-chart");
    await page.locator("#chart path.line").waitFor();
    await page.locator("#chart-facts", { hasText: "highest 23" }).waitFor();
    await say("room/climate", '{"temp":30,"fan":true}');
    await page.locator("#chart-facts", { hasText: "highest 30" }).waitFor();
    await page.selectOption("#chart-field", "fan");
    await page.locator("#chart-facts", { hasText: "now on" }).waitFor();
  });

  it("shows payloads as text, never as HTML", async () => {
    await page.fill("#search", "room/#");
    await row("room/html").click();
    await page.locator("#value", { hasText: "<img src=x" }).waitFor();
    assert.equal(await page.locator("#value img, .row img").count(), 0);
    await row("room/raw").click();
    await page.locator("#value", { hasText: "00 ff 01" }).waitFor();
    assert.ok(await page.locator('[data-format="json"]').isDisabled());
  });

  it("finds the topic of a device with a mark", async () => {
    await page.click("#tab-changes");
    await page.click("#mark");
    await page
      .locator("#changes-empty", { hasText: "since the mark" })
      .waitFor();
    await say("room/climate", '{"temp":31,"fan":true}');
    const entry = page.locator("#changes li");
    await entry.waitFor();
    assert.match((await entry.textContent()) ?? "", /room\/climate.*temp30→31/);
    await entry.locator("button").click();
    await page.locator("#topic", { hasText: "room/climate" }).waitFor();
    await page.click("#tab-tree");
    await row("room/climate").waitFor();
    assert.equal(
      await row("room/climate").getAttribute("aria-selected"),
      "true",
    );
  });

  it("records, and replays only after the broker's name is typed", async () => {
    await page.click("#record");
    await page.locator("#record.on").waitFor();
    await say("room/lamp/set", "ON");
    await until("it", () => session.store.topics.has("room/lamp/set"));
    await page.click("#record");
    await page.locator("#record:not(.on)").waitFor();

    device.on("message", (one) => seen.push(one));
    await device.subscribe(["room/lamp/set"], 0);
    await page.click("#open-recordings");
    await page.click('#recordings button:has-text("Replay")');
    await page
      .locator("#replay-form .warning", { hasText: `127.0.0.1:${BROKER}` })
      .waitFor();
    await page
      .locator("summary", { hasText: "looks like a command" })
      .waitFor();
    const go = page.locator("#replay-form [type=submit]");
    assert.ok(await go.isDisabled());
    await page.fill("#replay-form [name=confirm]", "yes");
    assert.ok(await go.isDisabled());
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    assert.equal(session.status.job, null);
    assert.equal(seen.length, 0);
    await page.fill("#replay-form [name=confirm]", "127.0.0.1");
    await go.click();
    await page.locator("#job-text", { hasText: "Replay finished" }).waitFor();
    await until("the command", () => seen.length === 1);
    await page.click("#job-button");
    await page.locator("#job").waitFor({ state: "hidden" });
  });

  it("clears retained messages after a list and the broker's name", async () => {
    await page.click("#open-clear");
    await page.fill("#clear-find [name=filter]", "nothing/here");
    await page.click("#clear-find [type=submit]");
    await page
      .locator("#clear-find .error", { hasText: "no retained" })
      .waitFor();
    await page.fill("#clear-find [name=filter]", "old/#");
    await page.click("#clear-find [type=submit]");
    await page
      .locator("#clear-form .warning", { hasText: "2 retained messages" })
      .waitFor();
    assert.ok(await page.locator("#clear-form [type=submit]").isDisabled());
    await page.fill("#clear-form [name=confirm]", "127.0.0.1");
    await page.click("#clear-form [type=submit]");
    await page.locator("#job-text", { hasText: "Cleared 2 of 2" }).waitFor();
    const files = await readdir(directory);
    assert.ok(files.some((name) => name.startsWith("cleared-")));
  });

  it("has no errors in the console", () => {
    assert.deepEqual(problems, []);
  });
});
