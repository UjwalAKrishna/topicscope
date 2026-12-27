import type {
  ClearPlan,
  Preset,
  RecordingFile,
  ReplayPlan,
  Status,
} from "../src/types.ts";
import {
  $,
  ApiError,
  bytes,
  count,
  duration,
  get,
  h,
  plural,
  post,
  send,
  time,
} from "./dom.ts";

const messageOf = (error: unknown) =>
  error instanceof ApiError
    ? error.message
    : "topicscope does not answer; is it still running?";

/** Runs an action, disables the button meanwhile, and shows what went wrong next to it. */
async function attempt(
  box: HTMLElement,
  button: HTMLButtonElement | null,
  action: () => Promise<void>,
): Promise<void> {
  const error = box.querySelector<HTMLElement>(".error");
  if (error) error.textContent = "";
  if (button) button.disabled = true;
  try {
    await action();
  } catch (reason) {
    if (error) error.textContent = messageOf(reason);
  } finally {
    if (button) button.disabled = false;
  }
}

const submitButton = (form: HTMLFormElement) =>
  form.querySelector<HTMLButtonElement>("[type=submit]");

function setUpDialogs(): void {
  for (const dialog of document.querySelectorAll("dialog")) {
    dialog.addEventListener("click", (event) => {
      const { target } = event;
      if (target === dialog || (target as Element).closest(".close")) {
        dialog.close();
      }
    });
  }
}

/**
 * The step before anything is published: what will happen, where, and the name of the broker to
 * type. The server checks the name again.
 */
function confirmForm(
  form: HTMLFormElement,
  options: {
    title: string;
    body: Node[];
    confirm: string;
    action: string;
    run: (typed: string) => Promise<void>;
    back: () => void;
  },
): void {
  const { confirm } = options;
  const input = h("input", {
    name: "confirm",
    autocomplete: "off",
    spellcheck: "false",
  });
  const button = h(
    "button",
    { type: "submit", class: "danger", disabled: true },
    options.action,
  );
  input.addEventListener("input", () => {
    button.disabled =
      input.value.trim().toLowerCase() !== confirm.toLowerCase();
  });
  form.replaceChildren(
    h("h2", {}, options.title),
    ...options.body,
    h(
      "label",
      {},
      h("span", {}, "Type ", h("b", {}, confirm), " to confirm"),
      input,
    ),
    h("p", { class: "error", role: "alert" }),
    h(
      "div",
      { class: "buttons" },
      h("button", { type: "button", click: options.back }, "Back"),
      h("span", { class: "space" }),
      button,
    ),
  );
  form.onsubmit = (event) => {
    event.preventDefault();
    void attempt(form, button, () => options.run(input.value));
  };
  input.focus();
}

function topicList(title: string, topics: string[], total: number): Node {
  return h(
    "details",
    {},
    h("summary", {}, title),
    h(
      "ul",
      { class: "topics" },
      ...topics.map((topic) => h("li", {}, topic)),
      total > topics.length &&
        h("li", { class: "none" }, `and ${count(total - topics.length)} more`),
    ),
  );
}

function setUpConnect(): (status: Status) => void {
  const dialog = $<HTMLDialogElement>("#connect-dialog");
  const form = $<HTMLFormElement>("#connect-form");
  const field = (name: string) =>
    form.elements.namedItem(name) as HTMLInputElement;
  let offered = false;

  void get<{ url: string; filters: string[] }>("defaults").then(
    (defaults) => {
      if (defaults.url) field("url").value = defaults.url;
      field("filters").value = defaults.filters.join("\n");
    },
    () => {},
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void attempt(form, submitButton(form), async () => {
      const version = field("version").value;
      await post("connect", {
        url: field("url").value,
        username: field("username").value,
        password: field("password").value,
        version: version === "auto" ? version : Number(version),
        qos: Number(field("qos").value),
        filters: field("filters")
          .value.split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
      });
      dialog.close();
    });
  });
  $("#disconnect").addEventListener("click", () => {
    void attempt(form, $<HTMLButtonElement>("#disconnect"), async () => {
      await post("disconnect");
      dialog.close();
    });
  });
  $("#connection").addEventListener("click", () => dialog.showModal());
  return ({ connection }) => {
    $("#disconnect").hidden = connection.phase === "idle";
    // Without a broker there is nothing else to do on the page.
    if (!offered && connection.phase === "idle") dialog.showModal();
    offered = true;
  };
}

function setUpRecordings(): void {
  const dialog = $<HTMLDialogElement>("#recordings-dialog");
  const listView = $("#recordings-list");
  const form = $<HTMLFormElement>("#replay-form");
  const list = $("#recordings");
  let status: Status | null = null;

  const showList = async () => {
    form.hidden = true;
    listView.hidden = false;
    await attempt(listView, null, async () => {
      const files = await get<RecordingFile[]>("recordings");
      list.replaceChildren(
        ...(files.length > 0
          ? files.map(fileRow)
          : [
              h(
                "li",
                { class: "empty" },
                "Press Record to make the first one.",
              ),
            ]),
      );
    });
  };

  const showPlan = async (file: string, keepRetain: boolean) => {
    const plan = await post<ReplayPlan>("replay/plan", { file, keepRetain });
    listView.hidden = true;
    form.hidden = false;
    const keep = h("input", { type: "checkbox", checked: keepRetain });
    keep.addEventListener("change", () => {
      void attempt(form, null, () => showPlan(file, keep.checked));
    });
    confirmForm(form, {
      title: "Replay to a broker",
      confirm: plan.confirm,
      action: `Publish ${plural(plan.messages, "message")}`,
      body: [
        h(
          "p",
          { class: "warning" },
          `This publishes ${plural(plan.messages, "message")} on ${plural(plan.topics, "topic")} to `,
          h("b", {}, plan.target),
          `, over ${duration(plan.durationMs)}. Every device and program that listens there will react as if the messages were new: lights, locks, heaters.`,
        ),
        ...(plan.commandTopics.length > 0
          ? [
              topicList(
                `${plural(plan.commandTopics.length, "topic")} in it ${plan.commandTopics.length === 1 ? "looks" : "look"} like a command to a device`,
                plan.commandTopics,
                plan.commandTopics.length,
              ),
            ]
          : []),
        topicList("Topics", plan.sample, plan.topics),
        h(
          "label",
          { class: "check" },
          keep,
          " Keep the retain flag, so that the broker stores those messages",
        ),
        h(
          "p",
          { class: "hint" },
          [
            keepRetain && plan.retained > 0
              ? `${plural(plan.retained, "message")} will be retained.`
              : "Nothing will be retained.",
            plan.skipped > 0
              ? `${plural(plan.skipped, "message")} on topics that start with $ will be left out.`
              : "",
            plan.droppedProperties > 0
              ? `MQTT 3.1.1 cannot carry the properties of ${plural(plan.droppedProperties, "message")}.`
              : "",
          ]
            .filter(Boolean)
            .join(" "),
        ),
      ],
      run: async (confirm) => {
        await post("replay/start", { token: plan.token, confirm });
        dialog.close();
      },
      back: () => void showList(),
    });
  };

  const fileRow = (file: RecordingFile) => {
    const running = status?.recording?.name === file.name;
    const remove = h("button", { type: "button", class: "link" }, "Delete");
    remove.addEventListener("click", () => {
      if (remove.textContent === "Delete") {
        remove.textContent = "Really delete?";
        remove.classList.add("sure");
        return;
      }
      void attempt(listView, remove, async () => {
        await send("DELETE", `recordings/${file.name}`);
        await showList();
      });
    });
    const replay: HTMLButtonElement = h(
      "button",
      {
        type: "button",
        disabled: running || (status?.readOnly ?? false),
        click: () =>
          void attempt(listView, replay, () => showPlan(file.name, false)),
      },
      "Replay",
    );
    return h(
      "li",
      {},
      h(
        "span",
        { class: "file" },
        h("b", {}, file.name),
        h(
          "small",
          {},
          running
            ? "still recording"
            : `${bytes(file.size)}, ${time(file.modified)}`,
        ),
      ),
      replay,
      h(
        "a",
        { class: "button", href: `api/recordings/${file.name}`, download: "" },
        "Download",
      ),
      !running && remove,
    );
  };

  $("#open-recordings").addEventListener("click", () => {
    dialog.showModal();
    void showList();
  });
  $("#import").addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    void attempt(listView, null, async () => {
      await send("POST", "import", file);
      await showList();
    }).finally(() => {
      input.value = "";
    });
  });
  listeners.push((next) => {
    status = next;
  });
}

function setUpClear(selected: () => string | null): void {
  const dialog = $<HTMLDialogElement>("#clear-dialog");
  const find = $<HTMLFormElement>("#clear-find");
  const form = $<HTMLFormElement>("#clear-form");
  const filter = find.elements.namedItem("filter") as HTMLInputElement;
  const backup = find.elements.namedItem("backup") as HTMLInputElement;

  const showFind = () => {
    form.hidden = true;
    find.hidden = false;
    filter.focus();
  };
  $("#open-clear").addEventListener("click", () => {
    const topic = selected();
    if (topic !== null) filter.value = topic;
    dialog.showModal();
    showFind();
  });
  find.addEventListener("submit", (event) => {
    event.preventDefault();
    const button = submitButton(find);
    const label = button?.textContent ?? "";
    if (button) button.textContent = "Asking the broker";
    void attempt(find, button, async () => {
      const plan = await post<ClearPlan>("clear/plan", {
        filter: filter.value,
        backup: backup.checked,
      });
      if (plan.count === 0) {
        throw new ApiError(
          404,
          "The broker has no retained message for this filter.",
        );
      }
      find.hidden = true;
      form.hidden = false;
      confirmForm(form, {
        title: "Clear retained messages",
        confirm: plan.confirm,
        action: `Clear ${plural(plan.count, "message")}`,
        body: [
          h(
            "p",
            { class: "warning" },
            `This deletes ${plural(plan.count, "retained message")} from `,
            h("b", {}, plan.target),
            ". Programs that start later will not find these values, and devices that listen receive an empty message on each topic.",
          ),
          topicList("Topics", plan.topics, plan.count),
          h(
            "p",
            { class: "hint" },
            backup.checked
              ? "A backup is written first. To restore it, replay it with the retain flag kept."
              : "No backup is made. This cannot be undone.",
          ),
        ],
        run: async (confirm) => {
          await post("clear/start", { token: plan.token, confirm });
          dialog.close();
        },
        back: showFind,
      });
    }).finally(() => {
      if (button) button.textContent = label;
    });
  });
}

const PRESET_TEXT: Record<Preset, [string, string]> = {
  zigbee2mqtt: ["Zigbee2MQTT", "model and description from bridge/devices"],
  tasmota: ["Tasmota", "device names from tasmota/discovery"],
  homeassistant: [
    "Home Assistant discovery",
    "device and entity names from homeassistant/.../config",
  ],
};

function setUpNames(): (status: Status) => void {
  const dialog = $<HTMLDialogElement>("#names-dialog");
  $("#open-names").addEventListener("click", () => dialog.showModal());
  const rows = (Object.keys(PRESET_TEXT) as Preset[]).map((preset) => {
    const box = h("input", { type: "checkbox" });
    const found = h("small");
    box.addEventListener("change", () => {
      void post("preset", { preset, enabled: box.checked });
    });
    const [name, source] = PRESET_TEXT[preset];
    const row = h(
      "li",
      {},
      h(
        "label",
        { class: "check" },
        box,
        h("span", {}, h("b", {}, name), found),
      ),
    );
    return { preset, box, found, row, source };
  });
  $("#presets").append(...rows.map(({ row }) => row));
  return (status) => {
    for (const { preset, box, found, source } of rows) {
      const { enabled, names } = status.presets[preset];
      box.checked = enabled;
      found.textContent = `${source}: ${names > 0 ? plural(names, "topic") : "none found"}`;
    }
  };
}

const listeners: ((status: Status) => void)[] = [];

/** Returns a function that passes the newest status on to all dialogs. */
export function setUp(selected: () => string | null): (status: Status) => void {
  setUpDialogs();
  listeners.push(setUpConnect(), setUpNames());
  setUpRecordings();
  setUpClear(selected);
  return (status) => {
    for (const listener of listeners) listener(status);
  };
}
