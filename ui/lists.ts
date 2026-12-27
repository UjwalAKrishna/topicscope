import type {
  ChangeList,
  ChangeRow,
  FieldChange,
  Row,
  TreeWindow,
  ViewPatch,
} from "../src/types.ts";
import { $, ago, count, h, plural } from "./dom.ts";

/** Same as the height of .row in styles.css. */
const ROW_HEIGHT = 28;
/** Rows above and below the visible part, so that scrolling does not show gaps. */
const EXTRA = 20;

const calm = matchMedia("(prefers-reduced-motion: reduce)");

function flash(element: Element): void {
  if (calm.matches) return;
  element.animate(
    [{ backgroundColor: "var(--flash)" }, { backgroundColor: "transparent" }],
    { duration: 900, easing: "ease-out" },
  );
}

type Patch = (patch: ViewPatch) => void;

/** The topic tree. Only the rows near the visible part exist, here and on the wire. */
export class Tree {
  readonly #box = $("#tree");
  readonly #size = $("#tree-size");
  readonly #count = $("#tree-count");
  readonly #empty = $("#tree-empty");
  readonly #patch: Patch;
  #window: TreeWindow = { total: 0, offset: 0, rows: [], matches: null };
  #elements = new Map<
    string,
    { element: HTMLElement; row: Row; json: string }
  >();
  #selected: string | null = null;
  /** Scroll here when the rows arrive. */
  #reveal: string | null = null;

  constructor(patch: Patch) {
    this.#patch = patch;
    this.#box.addEventListener("scroll", () => this.ask());
    new ResizeObserver(() => this.ask()).observe(this.#box);
    this.#box.addEventListener("click", (event) => {
      const element = (event.target as Element).closest<HTMLElement>(".row");
      const path = element?.dataset.path;
      if (path === undefined) return;
      const row = this.#elements.get(path)?.row;
      if (!row) return;
      const onArrow = (event.target as Element).closest(".arrow") !== null;
      // A level without a value of its own has nothing to select.
      if (onArrow || row.value === undefined) this.#toggle(row);
      if (!onArrow) this.#select(path);
    });
    this.#box.addEventListener("keydown", (event) => this.#key(event));
  }

  set selected(path: string | null) {
    this.#selected = path;
    this.#render();
  }

  /** Tells the server which rows are needed now. */
  ask(): void {
    const { clientHeight, scrollTop } = this.#box;
    if (clientHeight === 0) return;
    const first = Math.floor(scrollTop / ROW_HEIGHT);
    this.#patch({
      offset: Math.max(0, first - EXTRA),
      limit: Math.ceil(clientHeight / ROW_HEIGHT) + EXTRA * 2,
    });
  }

  reveal(path: string): void {
    this.#reveal = path;
    this.#patch({ reveal: path });
  }

  toTop(): void {
    this.#box.scrollTop = 0;
  }

  show(window: TreeWindow, search: string, topics: number): void {
    this.#window = window;
    this.#size.style.height = `${window.total * ROW_HEIGHT}px`;
    this.#count.textContent =
      window.matches === null
        ? plural(topics, "topic")
        : `${count(window.matches)} of ${plural(topics, "topic")}`;
    this.#empty.hidden = window.total > 0;
    this.#empty.textContent = search
      ? "No topic matches the search."
      : "No message has arrived yet.";
    this.#render();
    if (this.#reveal !== null) {
      const at = window.rows.findIndex((row) => row.path === this.#reveal);
      if (at >= 0) {
        this.#scrollTo(window.offset + at, true);
        this.#reveal = null;
      }
    }
  }

  #render(): void {
    const { offset, rows } = this.#window;
    const before = this.#elements;
    this.#elements = new Map();
    let active = "";
    rows.forEach((row, i) => {
      const old = before.get(row.path);
      const json = JSON.stringify(row);
      let element = old?.element;
      if (!element || old?.json !== json) {
        const fresh = this.#row(row);
        if (element) element.replaceWith(fresh);
        else this.#size.append(fresh);
        element = fresh;
        if (old && old.row.changed !== row.changed) flash(element);
      }
      before.delete(row.path);
      element.id = `row-${offset + i}`;
      element.style.transform = `translateY(${(offset + i) * ROW_HEIGHT}px)`;
      const selected = row.path === this.#selected;
      element.setAttribute("aria-selected", String(selected));
      if (selected) active = element.id;
      this.#elements.set(row.path, { element, row, json });
    });
    for (const { element } of before.values()) element.remove();
    if (active) this.#box.setAttribute("aria-activedescendant", active);
    else this.#box.removeAttribute("aria-activedescendant");
  }

  #row(row: Row): HTMLElement {
    const element = h(
      "div",
      {
        class: "row",
        role: "treeitem",
        "aria-level": row.depth + 1,
        "aria-expanded": row.open === undefined ? null : String(row.open),
        "data-path": row.path,
      },
      h(
        "span",
        { class: "arrow", "aria-hidden": "true" },
        row.open === undefined ? "" : row.open ? "▾" : "▸",
      ),
      h(
        "span",
        { class: row.name ? "name" : "name unnamed" },
        row.name || "(empty)",
      ),
      row.open !== undefined &&
        h("span", { class: "below", title: "Topics below" }, count(row.below)),
      row.label !== undefined && h("span", { class: "label" }, row.label),
      row.value !== undefined &&
        h(
          "span",
          { class: `preview ${row.kind}` },
          row.kind === "empty" ? "(empty)" : row.value,
        ),
      row.retained === true &&
        h("span", { class: "retained", title: "Retained by the broker" }, "R"),
    );
    element.style.paddingLeft = `${6 + Math.min(row.depth, 24) * 16}px`;
    return element;
  }

  #toggle(row: Row): void {
    if (row.open !== undefined) this.#patch({ toggle: row.path });
  }

  #select(path: string): void {
    this.selected = path;
    this.#patch({ topic: path });
  }

  #scrollTo(index: number, center = false): void {
    const top = index * ROW_HEIGHT;
    const { clientHeight, scrollTop } = this.#box;
    if (center) this.#box.scrollTop = top - clientHeight / 2;
    else if (top < scrollTop) this.#box.scrollTop = top;
    else if (top + ROW_HEIGHT > scrollTop + clientHeight) {
      this.#box.scrollTop = top + ROW_HEIGHT - clientHeight;
    }
  }

  #key(event: KeyboardEvent): void {
    const { rows, offset } = this.#window;
    const at = rows.findIndex((row) => row.path === this.#selected);
    const row = rows[at];
    const move = (to: number) => {
      const target = rows[to];
      if (!target) return;
      this.#select(target.path);
      this.#scrollTo(offset + to);
    };
    switch (event.key) {
      case "ArrowDown":
        move(at + 1);
        break;
      case "ArrowUp":
        move(at === -1 ? 0 : at - 1);
        break;
      case "ArrowRight":
        if (row?.open === false) this.#toggle(row);
        else if (row?.open) move(at + 1);
        break;
      case "ArrowLeft":
        if (row?.open) this.#toggle(row);
        else if (row) {
          for (let i = at - 1; i >= 0; i--) {
            if ((rows[i] as Row).depth < row.depth) {
              move(i);
              break;
            }
          }
        }
        break;
      case "Enter":
      case " ":
        if (row) this.#toggle(row);
        break;
      default:
        return;
    }
    event.preventDefault();
  }
}

const shown = (value: string | null, missing: string) =>
  value === null ? missing : value === "" ? "(empty)" : value;

export function changeLine(change: FieldChange): HTMLElement {
  return h(
    "span",
    { class: "change" },
    change.field && h("span", { class: "field" }, change.field),
    h(
      "del",
      { class: change.before === null ? "none" : "" },
      shown(change.before, "not set"),
    ),
    h("span", { class: "to", "aria-label": "became" }, "→"),
    h(
      "ins",
      { class: change.after === null ? "none" : "" },
      shown(change.after, "removed"),
    ),
  );
}

/** "Just changed": one entry per topic. */
export class Changes {
  readonly #list = $("#changes");
  readonly #count = $("#changes-count");
  readonly #empty = $("#changes-empty");
  readonly #open: (topic: string) => void;
  #elements = new Map<string, { element: HTMLElement; row: ChangeRow }>();
  #selected: string | null = null;

  constructor(open: (topic: string) => void) {
    this.#open = open;
    setInterval(() => this.#age(), 1000);
  }

  set selected(path: string | null) {
    this.#selected = path;
    for (const [topic, { element }] of this.#elements) {
      element.classList.toggle("selected", topic === path);
    }
  }

  show(list: ChangeList): void {
    $("#unmark").hidden = list.marked === null;
    this.#count.textContent = plural(list.total, "topic");
    this.#empty.hidden = list.total > 0;
    this.#empty.textContent =
      list.marked === null
        ? "No payload has changed yet. The first value of a topic does not count as a change."
        : "Nothing has changed since the mark. Press the button or flip the switch you are looking for.";
    const before = this.#elements;
    this.#elements = new Map();
    let previous: Element | null = null;
    for (const row of list.rows) {
      const old = before.get(row.path);
      let element = old?.element;
      if (
        !element ||
        old?.row.time !== row.time ||
        old.row.count !== row.count ||
        old.row.label !== row.label
      ) {
        const fresh = this.#row(row);
        element?.replaceWith(fresh);
        element = fresh;
        flash(element);
      }
      before.delete(row.path);
      const place: Element | null = previous
        ? previous.nextElementSibling
        : this.#list.firstElementChild;
      if (place !== element) this.#list.insertBefore(element, place);
      previous = element;
      this.#elements.set(row.path, { element, row });
    }
    for (const { element } of before.values()) element.remove();
  }

  #row(row: ChangeRow): HTMLElement {
    return h(
      "li",
      { class: row.path === this.#selected ? "selected" : "" },
      h(
        "button",
        { type: "button", click: () => this.#open(row.path) },
        h(
          "span",
          { class: "line" },
          h("span", { class: "path" }, row.path),
          row.label !== undefined && h("span", { class: "label" }, row.label),
          h("span", { class: "space" }),
          h(
            "span",
            { class: "times", title: "Changes" },
            `${count(row.count)}x`,
          ),
          h("time", {}, ago(row.time)),
        ),
        ...row.changes.map(changeLine),
        row.more > 0 && h("span", { class: "more" }, `and ${row.more} more`),
      ),
    );
  }

  #age(): void {
    for (const { element, row } of this.#elements.values()) {
      const label = element.querySelector("time");
      if (label) label.textContent = ago(row.time);
    }
  }
}
