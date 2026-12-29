import type {
  Detail,
  Diff,
  HistoryRow,
  Message,
  Series,
} from "../src/types.ts";
import { Chart, formatValue } from "./chart.ts";
import { $, bytes, count, get, h, plural, time } from "./dom.ts";
import { changeLine } from "./lists.ts";

type Format = "json" | "text" | "hex";
type Tab = "value" | "history" | "chart";

const TABS: Tab[] = ["value", "history", "chart"];
const FORMATS: { id: Format; name: string }[] = [
  { id: "json", name: "JSON" },
  { id: "text", name: "Text" },
  { id: "hex", name: "Hex" },
];
/** Colours are for reading, not for megabytes. */
const COLOR_LIMIT = 200_000;

/** Runs one request at a time and only the newest of those that came in meanwhile. */
class Latest {
  #running = false;
  #next: (() => Promise<void>) | null = null;

  run(work: () => Promise<void>): void {
    if (this.#running) {
      this.#next = work;
      return;
    }
    this.#running = true;
    // A message can fall out of the history before it is asked for. The next frame corrects that.
    void work()
      .catch(() => {})
      .finally(() => {
        this.#running = false;
        const next = this.#next;
        this.#next = null;
        if (next) this.run(next);
      });
  }
}

export function selectTab(tabs: string[], chosen: string): void {
  for (const tab of tabs) {
    const button = $(`#tab-${tab}`);
    button.setAttribute("aria-selected", String(tab === chosen));
    button.tabIndex = tab === chosen ? 0 : -1;
    $(`#${tab}-panel`).hidden = tab !== chosen;
  }
}

/** Click and arrow keys for a row of tabs. */
export function wireTabs(tabs: string[], choose: (tab: string) => void): void {
  tabs.forEach((tab, i) => {
    const button = $(`#tab-${tab}`);
    button.addEventListener("click", () => choose(tab));
    button.addEventListener("keydown", (event) => {
      const step =
        event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (step === 0) return;
      const next = tabs[(i + step + tabs.length) % tabs.length] as string;
      choose(next);
      $(`#tab-${next}`).focus();
    });
  });
}

function colored(json: string): Node[] {
  const pattern =
    /("(?:[^"\\]|\\.)*")(\s*:)?|\b(true|false|null)\b|(-?\d[\d.eE+-]*)/g;
  const out: Node[] = [];
  let at = 0;
  const add = (name: string, text: string) =>
    out.push(h("span", { class: name }, text));
  for (const match of json.matchAll(pattern)) {
    if (match.index > at) {
      out.push(document.createTextNode(json.slice(at, match.index)));
    }
    if (match[1] && match[2]) {
      add("key", match[1]);
      out.push(document.createTextNode(match[2]));
    } else if (match[1]) add("string", match[1]);
    else add(match[3] ? "word" : "number", match[0]);
    at = match.index + match[0].length;
  }
  out.push(document.createTextNode(json.slice(at)));
  return out;
}

/** The right side: value, history with diff, and chart of the selected topic. */
export class DetailPane {
  readonly #chart = new Chart($("#chart"));
  readonly #valueRequests = new Latest();
  readonly #diffRequests = new Latest();
  readonly #chartRequests = new Latest();
  #detail: Detail | null = null;
  #path: string | null = null;
  #tab: Tab = "value";
  /** Null means the format that suits the payload. */
  #format: Format | null = null;
  #message: Message | null = null;
  /** Null follows the newest message. */
  #chosen: number | null = null;
  /** Null compares with the message before. */
  #base: number | null = null;
  #field: string | null = null;
  #rows = new Map<number, HTMLElement>();

  constructor() {
    wireTabs(TABS, (tab) => {
      this.#tab = tab as Tab;
      selectTab(TABS, tab);
      this.#refresh();
    });
    selectTab(TABS, this.#tab);
    $("#formats").append(
      ...FORMATS.map(({ id, name }) =>
        h(
          "button",
          {
            type: "button",
            "data-format": id,
            click: () => {
              this.#format = id;
              this.#showValue();
            },
          },
          name,
        ),
      ),
    );
    $("#copy-topic").addEventListener("click", () =>
      copy($("#copy-topic"), this.#path ?? ""),
    );
    $("#copy-value").addEventListener("click", () =>
      copy($("#copy-value"), $("#value").textContent ?? ""),
    );
    $("#chart-field").addEventListener("change", (event) => {
      this.#field = (event.target as HTMLSelectElement).value;
      this.#loadChart();
    });
  }

  get path(): string | null {
    return this.#path;
  }

  /** Called when another topic is selected, before its data arrives. */
  select(path: string | null): void {
    if (path === this.#path) return;
    this.#path = path;
    this.#detail = null;
    this.#message = null;
    this.#chosen = null;
    this.#base = null;
    this.#field = null;
    this.#format = null;
    this.#rows.clear();
    $("#history").replaceChildren();
    $("#diff").replaceChildren();
    $("#value").replaceChildren();
    this.#chart.show(null);
    $("#nothing").hidden = path !== null;
    $("#something").hidden = path === null;
    $("#topic").textContent = path || "(empty)";
    this.#head();
  }

  show(detail: Detail | null): void {
    if ((detail?.path ?? this.#path) !== this.#path) return;
    this.#detail = detail;
    this.#head();
    this.#refresh();
  }

  #head(): void {
    const detail = this.#detail;
    $("#topic-body").hidden = !detail;
    $("#no-message").hidden = detail !== null;
    $("#no-message").textContent =
      "No message has arrived on this level itself. Open it to see the topics below.";
    const facts = $("#topic-facts");
    if (!detail) {
      facts.replaceChildren();
      return;
    }
    facts.replaceChildren(
      ...(detail.label
        ? [
            h(
              "span",
              { class: "label", title: `Name from ${detail.labelSource}` },
              detail.label,
            ),
          ]
        : []),
      ...(detail.retained ? [h("span", { class: "badge" }, "retained")] : []),
      h("span", {}, plural(detail.received, "message")),
      h("span", {}, plural(detail.changed, "change")),
      ...(detail.below > 0
        ? [h("span", {}, `${plural(detail.below, "topic")} below`)]
        : []),
    );
  }

  #refresh(): void {
    if (!this.#detail) return;
    if (this.#tab === "value") this.#loadValue();
    else if (this.#tab === "history") this.#showHistory();
    else this.#loadChart();
  }

  #loadValue(): void {
    const path = this.#path;
    const newest = this.#detail?.history[0];
    if (!newest || path === null) return;
    if (this.#message?.seq === newest.seq) {
      this.#showValue();
      return;
    }
    this.#valueRequests.run(async () => {
      const message = await get<Message>("message", {
        topic: path,
        seq: newest.seq,
      });
      if (this.#path !== path) return;
      this.#message = message;
      this.#showValue();
    });
  }

  #showValue(): void {
    const message = this.#message;
    if (!message) return;
    const available: Record<Format, boolean> = {
      json: message.json !== null,
      text: message.text !== null,
      hex: true,
    };
    const suited: Format = available.json
      ? "json"
      : available.text
        ? "text"
        : "hex";
    const format =
      this.#format && available[this.#format] ? this.#format : suited;
    for (const button of document.querySelectorAll<HTMLButtonElement>(
      "#formats button",
    )) {
      const id = button.dataset.format as Format;
      button.disabled = !available[id];
      button.setAttribute("aria-pressed", String(id === format));
    }
    $("#value-facts").textContent = [
      time(message.time, true),
      bytes(message.size),
      `QoS ${message.qos}`,
      message.truncated ? "only the first 1 MB is kept" : "",
      format === "hex" && message.hexCut ? "first 64 KB shown" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const box = $("#value");
    const text = message[format] ?? "";
    const { scrollTop } = box;
    if (message.size === 0) {
      box.replaceChildren(h("span", { class: "none" }, "(empty payload)"));
    } else if (format === "json" && text.length < COLOR_LIMIT) {
      box.replaceChildren(...colored(text));
    } else box.textContent = text;
    box.scrollTop = scrollTop;
    this.#showProperties(message);
  }

  #showProperties({ properties }: Message): void {
    const list = $("#properties");
    list.hidden = properties === null;
    if (!properties) return;
    const rows: [string, string][] = [];
    const add = (name: string, value: unknown) => {
      if (value !== undefined) rows.push([name, String(value)]);
    };
    add("Content type", properties.contentType);
    add(
      "Payload format",
      properties.payloadFormat === undefined
        ? undefined
        : properties.payloadFormat === 1
          ? "UTF-8 text"
          : "bytes",
    );
    add(
      "Expires after",
      properties.messageExpiry === undefined
        ? undefined
        : `${count(properties.messageExpiry)} s`,
    );
    add("Response topic", properties.responseTopic);
    add("Correlation data", properties.correlationData);
    add("Subscription ids", properties.subscriptionIds?.join(", "));
    for (const [name, value] of properties.userProperties ?? []) {
      add(`User property ${name}`, value);
    }
    list.replaceChildren(
      ...rows.map(([name, value]) =>
        h("div", {}, h("dt", {}, name), h("dd", {}, value)),
      ),
    );
  }

  #showHistory(): void {
    const { history, kept } = this.#detail as Detail;
    const list = $("#history");
    const before = this.#rows;
    this.#rows = new Map();
    let previous: Element | null = null;
    for (const row of history) {
      const element = before.get(row.seq) ?? this.#historyRow(row);
      before.delete(row.seq);
      const place: Element | null = previous
        ? previous.nextElementSibling
        : list.firstElementChild;
      if (place !== element) list.insertBefore(element, place);
      previous = element;
      this.#rows.set(row.seq, element);
    }
    for (const element of before.values()) element.remove();
    list.title =
      kept > history.length
        ? `The newest ${count(history.length)} of ${count(kept)} messages`
        : "";
    const has = (seq: number | null) =>
      seq !== null && history.some((row) => row.seq === seq);
    if (!has(this.#chosen)) this.#chosen = null;
    if (!has(this.#base)) this.#base = null;
    this.#loadDiff();
  }

  #historyRow(row: HistoryRow): HTMLElement {
    return h(
      "li",
      {},
      h(
        "button",
        {
          type: "button",
          click: () => {
            this.#chosen = row.seq;
            this.#loadDiff();
          },
        },
        h("time", {}, time(row.time, true)),
        h(
          "span",
          { class: row.changed ? "preview" : "preview same" },
          row.preview || "(empty)",
        ),
        row.retain && h("span", { class: "retained", title: "Retained" }, "R"),
        h("span", { class: "size" }, bytes(row.size)),
      ),
    );
  }

  #loadDiff(): void {
    const path = this.#path;
    const history = this.#detail?.history ?? [];
    const at = Math.max(
      0,
      history.findIndex((row) => row.seq === this.#chosen),
    );
    const chosen = history[at];
    const base =
      this.#base === null
        ? history[at + 1]
        : history.find((row) => row.seq === this.#base);
    for (const [seq, element] of this.#rows) {
      element.classList.toggle("selected", seq === chosen?.seq);
      element.classList.toggle("base", seq === base?.seq);
    }
    if (!chosen || path === null) return;
    if (!base) {
      $("#diff").replaceChildren(
        h(
          "p",
          { class: "empty" },
          "This is the oldest message kept, so there is nothing before it to compare with.",
        ),
      );
      return;
    }
    this.#diffRequests.run(async () => {
      const diff = await get<Diff>("diff", {
        topic: path,
        a: base.seq,
        b: chosen.seq,
      });
      if (this.#path === path) this.#showDiff(diff);
    });
  }

  #showDiff(diff: Diff): void {
    const box = $("#diff");
    const head = h(
      "div",
      { class: "tools small" },
      h(
        "span",
        {},
        `${time(diff.a.time, true)} compared with ${time(diff.b.time, true)}`,
      ),
      h("span", { class: "space" }),
      this.#base === null
        ? h(
            "button",
            {
              type: "button",
              class: "link",
              title: "Compare every message you select with this one",
              click: () => {
                this.#base = diff.b.seq;
                this.#loadDiff();
              },
            },
            "Compare others with this one",
          )
        : h(
            "button",
            {
              type: "button",
              class: "link",
              click: () => {
                this.#base = null;
                this.#loadDiff();
              },
            },
            "Compare with the message before",
          ),
    );
    box.replaceChildren(head, ...diffBody(diff));
  }

  #loadChart(): void {
    const detail = this.#detail as Detail;
    const select = $<HTMLSelectElement>("#chart-field");
    const { fields } = detail;
    if (this.#field === null || !fields.includes(this.#field)) {
      // Keep the choice while a device sends something else for a moment.
      if (this.#field === null) this.#field = fields[0] ?? null;
    }
    const options = [
      ...new Set([...fields, ...(this.#field === null ? [] : [this.#field])]),
    ];
    if (
      options.join("\n") !== [...select.options].map((o) => o.value).join("\n")
    ) {
      select.replaceChildren(
        ...options.map((field) =>
          h("option", { value: field }, field || "the value itself"),
        ),
      );
    }
    select.disabled = options.length === 0;
    if (this.#field !== null) select.value = this.#field;
    const field = this.#field;
    if (field === null) {
      $("#chart-facts").textContent = "";
      this.#chart.show({ field: "", points: [], onOff: false });
      return;
    }
    this.#chartRequests.run(async () => {
      const series = await get<Series>("series", { topic: detail.path, field });
      if (this.#path !== detail.path || this.#field !== field) return;
      this.#chart.show(series);
      const values = series.points.map(([, value]) => value);
      const show = (value: number) => formatValue(value, series.onOff);
      $("#chart-facts").textContent =
        values.length === 0
          ? ""
          : series.onOff
            ? `${plural(values.length, "value")}, now ${show(values.at(-1) as number)}`
            : `${plural(values.length, "value")}, lowest ${show(values.reduce((a, b) => Math.min(a, b)))}, highest ${show(values.reduce((a, b) => Math.max(a, b)))}, now ${show(values.at(-1) as number)}`;
    });
  }
}

function diffBody(diff: Diff): Node[] {
  if (diff.equal) {
    return [h("p", { class: "empty" }, "The two payloads are identical.")];
  }
  switch (diff.type) {
    case "json":
      return [
        diff.changes.length === 0
          ? h(
              "p",
              { class: "empty" },
              "All fields are equal. Only the spelling is different, for example spaces.",
            )
          : h(
              "ul",
              { class: "fields" },
              ...diff.changes.map((change) => h("li", {}, changeLine(change))),
            ),
        h("p", { class: "hint" }, `${plural(diff.same, "field")} unchanged`),
      ];
    case "text":
      return [
        h(
          "pre",
          { class: "lines" },
          ...diff.lines.map(({ sign, text }) =>
            h(
              "span",
              { class: sign === "+" ? "added" : sign === "-" ? "removed" : "" },
              `${sign} ${text}\n`,
            ),
          ),
        ),
        ...(diff.cut
          ? [
              h(
                "p",
                { class: "hint" },
                "Only the first 2000 lines are compared.",
              ),
            ]
          : []),
      ];
    case "binary":
      return [
        h(
          "pre",
          { class: "lines" },
          ...diff.rows.map(({ offset, before, after, changed }) =>
            h(
              "span",
              { class: changed ? "touched" : "" },
              `${offset.toString(16).padStart(6, "0")}  ${before.padEnd(23)}  ${changed ? "→" : " "}  ${after}\n`,
            ),
          ),
        ),
        ...(diff.cut
          ? [h("p", { class: "hint" }, "Only the first 16 KB are compared.")]
          : []),
      ];
  }
}

/** navigator.clipboard needs https or localhost, and topicscope may be opened by IP address. */
async function copy(button: HTMLElement, text: string): Promise<void> {
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
  } catch {
    button.textContent = "The browser did not allow it";
  }
  setTimeout(() => {
    button.textContent = label;
  }, 1500);
}
