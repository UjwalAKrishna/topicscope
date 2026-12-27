import type { Frame, FrameParts, Status, ViewPatch } from "../src/types.ts";
import { DetailPane, selectTab, wireTabs } from "./detail.ts";
import { setUp } from "./dialogs.ts";
import { $, bytes, count, duration, h, plural, post, time } from "./dom.ts";
import { Changes, Tree } from "./lists.ts";

const LISTS = ["tree", "changes"] as const;
type List = (typeof LISTS)[number];

let view = "";
let status: Status | null = null;
let list: List = "tree";
let search = "";
/** Number of the newest frame that each part was taken from. */
let newest: Partial<Record<keyof FrameParts, number>> = {};

const waiting: ViewPatch[] = [];
let sending = false;

const isStep = ({ toggle, all, reveal }: ViewPatch) =>
  toggle !== undefined || all !== undefined || reveal !== undefined;

/** Changes to the view are joined while a request is on its way, so scrolling never queues up. */
function patch(change: ViewPatch): void {
  const last = waiting[waiting.length - 1];
  if (last && !(isStep(last) && isStep(change))) Object.assign(last, change);
  else waiting.push({ ...change });
  if (!sending) void sendPatches();
}

async function sendPatches(): Promise<void> {
  sending = true;
  try {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      if (view) receive(await post<Frame>("view", { id: view, ...next }));
    }
  } catch {
    // The stream notices a lost server and starts over with a new view.
    waiting.length = 0;
  } finally {
    sending = false;
  }
}

const tree = new Tree((change) => {
  if (change.topic !== undefined) detail.select(change.topic);
  patch(change);
});
const detail = new DetailPane();
const changes = new Changes((topic) => {
  detail.select(topic);
  changes.selected = topic;
  tree.selected = topic;
  patch({ topic });
});
const showInDialogs = setUp(() => detail.path);

function receive(frame: Frame): void {
  const isNew = (part: keyof FrameParts) => {
    if (frame[part] === undefined || (newest[part] ?? 0) > frame.n)
      return false;
    newest[part] = frame.n;
    return true;
  };
  if (isNew("status")) {
    status = frame.status as Status;
    showStatus(status);
    showInDialogs(status);
  }
  if (isNew("tree") && frame.tree) {
    tree.show(frame.tree, search, status?.topics ?? 0);
  }
  if (isNew("changes") && frame.changes) changes.show(frame.changes);
  if (isNew("detail")) detail.show(frame.detail ?? null);
}

function showList(next: List): void {
  list = next;
  selectTab([...LISTS], list);
  if (list === "tree" && detail.path !== null) tree.reveal(detail.path);
  patch({ tab: list });
  if (list === "tree") tree.ask();
}

const PHASES = {
  idle: "Not connected",
  connecting: "Connecting to",
  connected: "",
  waiting: "Waiting for",
  failed: "Refused by",
};

function showStatus(now: Status): void {
  const { connection, recording, job } = now;
  const button = $("#connection");
  button.dataset.phase = connection.phase;
  $("#connection-text").textContent = [
    PHASES[connection.phase],
    connection.broker,
    connection.version
      ? `· MQTT ${connection.version === 5 ? "5" : "3.1.1"}${connection.secure ? " · TLS" : ""}`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  $("#stats").textContent =
    `${plural(now.topics, "topic")} · ${plural(now.messages, "message")} · ${count(now.rate)}/s`;
  document.title = connection.broker
    ? `${connection.broker} - topicscope`
    : "topicscope";

  const connected = connection.phase === "connected";
  const record = $<HTMLButtonElement>("#record");
  record.disabled = !connected && !recording;
  record.classList.toggle("on", recording !== null);
  $("#record-text").textContent = recording
    ? `Stop, ${plural(recording.messages, "message")}`
    : "Record";
  $<HTMLButtonElement>("#open-clear").disabled = !connected || now.readOnly;

  $("#notices").replaceChildren(
    ...noticesFor(now).map((text) => h("p", {}, text)),
  );

  const box = $("#job");
  box.hidden = job === null;
  if (!job) return;
  const running = job.phase === "running";
  const what = job.kind === "replay" ? "Replay" : "Clear";
  const progress = $<HTMLProgressElement>("#job-progress");
  progress.max = Math.max(job.total, 1);
  progress.value = job.done;
  progress.hidden = !running;
  box.dataset.phase = job.phase;
  const text = {
    running: `${what} running: ${count(job.done)} of ${plural(job.total, "message")}`,
    done:
      job.kind === "replay"
        ? `Replay finished: ${plural(job.done, "message")} published`
        : job.text,
    stopped: `${what} stopped after ${count(job.done)} of ${plural(job.total, "message")}`,
    failed: `${what} failed after ${count(job.done)} of ${plural(job.total, "message")}: ${job.text}`,
  }[job.phase];
  $("#job-text").replaceChildren(
    text,
    ...(job.left && job.left.length > 0
      ? [h("span", { class: "left" }, ` Still there: ${job.left.join(", ")}`)]
      : []),
  );
  const action = $<HTMLButtonElement>("#job-button");
  action.textContent = running ? "Stop" : "Close";
  action.onclick = () => void post(running ? "job/stop" : "job/dismiss");
}

function noticesFor(now: Status): string[] {
  const { connection } = now;
  const notices: string[] = [];
  if (connection.error) {
    const next =
      connection.phase === "waiting" && connection.retryAt
        ? ` Trying again at ${time(connection.retryAt)}.`
        : "";
    notices.push(`${connection.broker}: ${connection.error}.${next}`);
  }
  for (const { filter, reason } of connection.refused) {
    notices.push(`The subscription to ${filter} failed: ${reason}.`);
  }
  if (now.recordingError) notices.push(`${now.recordingError}.`);
  if (now.history < now.historyWanted) {
    notices.push(
      `Memory limit of ${bytes(now.memoryLimit)}: only the last ${plural(now.history, "message")} of each topic ${now.history === 1 ? "is" : "are"} kept. Raise it with --memory.`,
    );
  }
  if (now.ignored > 0) {
    notices.push(
      `The memory is full. ${plural(now.ignored, "message")} on new topics ${now.ignored === 1 ? "was" : "were"} not kept.`,
    );
  }
  if (now.oversize > 0) {
    notices.push(
      `${plural(now.oversize, "message")} over 32 MB ${now.oversize === 1 ? "was" : "were"} skipped.`,
    );
  }
  return notices;
}

wireTabs([...LISTS], (next) => showList(next as List));
selectTab([...LISTS], list);

let typing = 0;
$("#search").addEventListener("input", (event) => {
  const { value } = event.target as HTMLInputElement;
  clearTimeout(typing);
  typing = setTimeout(() => {
    search = value;
    tree.toTop();
    patch({ search, offset: 0 });
  }, 120);
});
$("#open-all").addEventListener("click", () => patch({ all: "open" }));
$("#close-all").addEventListener("click", () => {
  tree.toTop();
  patch({ all: "closed", offset: 0 });
});
$("#mark").addEventListener("click", () => void post("mark", { on: true }));
$("#unmark").addEventListener("click", () => void post("mark", { on: false }));
$("#quiet").addEventListener("change", (event) =>
  patch({ quietFirst: (event.target as HTMLInputElement).checked }),
);
$("#record").addEventListener("click", () => {
  void post(
    status?.recording ? "record/stop" : "record/start",
    status?.recording ? {} : { snapshot: true },
  ).catch((error: Error) => {
    $("#notices").replaceChildren(h("p", {}, `${error.message}.`));
  });
});
setInterval(() => {
  const started = status?.recording?.started;
  $("#record").title = started
    ? `Recording for ${duration(Date.now() - started)}`
    : "Write all messages to a file, starting with the retained ones";
}, 1000);

const stream = new EventSource("api/stream");
stream.addEventListener("view", (event) => {
  view = JSON.parse((event as MessageEvent<string>).data);
  newest = {};
  document.body.classList.remove("offline");
  patch({
    tab: list,
    search,
    topic: detail.path,
    quietFirst: $<HTMLInputElement>("#quiet").checked,
  });
  tree.ask();
});
stream.addEventListener("message", (event) =>
  receive(JSON.parse((event as MessageEvent<string>).data)),
);
stream.addEventListener("error", () => {
  view = "";
  document.body.classList.add("offline");
  const button = $("#connection");
  button.dataset.phase = "failed";
  $("#connection-text").textContent = "topicscope is not running";
});
