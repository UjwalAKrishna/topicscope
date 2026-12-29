import type { Series } from "../src/types.ts";
import { h, svg, time } from "./dom.ts";

const LEFT = 64;
const RIGHT = 18;
const TOP = 14;
const BOTTOM = 30;

const number = new Intl.NumberFormat("en", { maximumSignificantDigits: 7 });

export const formatValue = (value: number, onOff: boolean) =>
  onOff ? (value === 1 ? "on" : "off") : number.format(value);

/** Round steps (1, 2, 5 times a power of ten) that cover the range. */
function ticks(min: number, max: number, wanted: number): number[] {
  const rough = (max - min) / wanted;
  const power = 10 ** Math.floor(Math.log10(rough));
  const factor = rough / power;
  const step = power * (factor > 5 ? 10 : factor > 2 ? 5 : factor > 1 ? 2 : 1);
  const found: number[] = [];
  for (let i = Math.ceil(min / step); i * step <= max + step * 1e-6; i++) {
    found.push(Number((i * step).toPrecision(12)));
  }
  return found;
}

/** A line over time with a crosshair. The history tab is the same data as a table. */
export class Chart {
  readonly #box: HTMLElement;
  readonly #tip = h("p", { class: "tip", hidden: true });
  #series: Series | null = null;
  /** Position of the pointer, kept while new values come in. */
  #pointer: number | null = null;

  constructor(box: HTMLElement) {
    this.#box = box;
    new ResizeObserver(() => this.#draw()).observe(box);
    box.addEventListener("pointermove", (event) => {
      this.#pointer = event.clientX - box.getBoundingClientRect().left;
      this.#point();
    });
    box.addEventListener("pointerleave", () => {
      this.#pointer = null;
      this.#point();
    });
  }

  show(series: Series | null): void {
    this.#series = series;
    this.#draw();
  }

  #x: (time: number) => number = () => 0;
  #y: (value: number) => number = () => 0;
  #cross: SVGGElement | null = null;

  #draw(): void {
    const series = this.#series;
    const { clientWidth: width, clientHeight: height } = this.#box;
    this.#cross = null;
    if (!series || width === 0 || height === 0) return;
    const { points, onOff } = series;
    const first = points[0];
    const last = points[points.length - 1];
    if (!first || !last) {
      this.#box.replaceChildren(
        h("p", { class: "empty" }, "This field has no numeric values yet."),
      );
      return;
    }
    const values = points.map(([, value]) => value);
    let min = onOff ? 0 : values.reduce((a, b) => Math.min(a, b));
    let max = onOff ? 1 : values.reduce((a, b) => Math.max(a, b));
    const pad = max > min ? (max - min) * 0.08 : Math.abs(max) * 0.05 || 1;
    min -= pad;
    max += pad;
    const start = first[0];
    const span = Math.max(last[0] - start, 1);
    const right = width - RIGHT;
    const bottom = height - BOTTOM;
    this.#x = (at) =>
      points.length === 1
        ? (LEFT + right) / 2
        : LEFT + ((at - start) / span) * (right - LEFT);
    this.#y = (value) =>
      bottom - ((value - min) / (max - min)) * (bottom - TOP);

    const image = svg("svg", {
      width,
      height,
      role: "img",
      "aria-label": `${series.field || "value"} from ${time(start)} to ${time(last[0])}, now ${formatValue(last[1], onOff)}`,
    });
    for (const value of onOff ? [0, 1] : ticks(min, max, 4)) {
      const y = this.#y(value);
      image.append(
        svg("line", { x1: LEFT, x2: right, y1: y, y2: y, class: "grid" }),
        svg(
          "text",
          { x: LEFT - 10, y: y + 4, "text-anchor": "end" },
          formatValue(value, onOff),
        ),
      );
    }
    const labels = Math.max(2, Math.min(6, Math.floor((right - LEFT) / 130)));
    for (let i = 0; i < labels && points.length > 1; i++) {
      const share = i / (labels - 1);
      image.append(
        svg(
          "text",
          {
            x: LEFT + share * (right - LEFT),
            y: height - 8,
            "text-anchor":
              i === 0 ? "start" : i === labels - 1 ? "end" : "middle",
          },
          time(start + share * span, span < 10_000),
        ),
      );
    }
    const path = points
      .map(([at, value], i) => {
        const x = this.#x(at).toFixed(1);
        const y = this.#y(value).toFixed(1);
        if (i === 0) return `M${x} ${y}`;
        // A switch keeps its position until it is changed.
        return onOff ? `H${x}V${y}` : `L${x} ${y}`;
      })
      .join("");
    image.append(svg("path", { d: path, class: "line" }));
    if (points.length <= 40) {
      for (const [at, value] of points) {
        image.append(
          svg("circle", {
            cx: this.#x(at),
            cy: this.#y(value),
            r: 4,
            class: "dot",
          }),
        );
      }
    }
    this.#cross = svg("g", { class: "cross" });
    image.append(this.#cross);
    this.#box.replaceChildren(image, this.#tip);
    this.#point();
  }

  #point(): void {
    const series = this.#series;
    if (!series || !this.#cross) return;
    if (this.#pointer === null) {
      this.#cross.replaceChildren();
      this.#tip.hidden = true;
      return;
    }
    let nearest = series.points[0] as [number, number];
    for (const point of series.points) {
      const distance = Math.abs(this.#x(point[0]) - this.#pointer);
      if (distance <= Math.abs(this.#x(nearest[0]) - this.#pointer)) {
        nearest = point;
      }
    }
    const x = this.#x(nearest[0]);
    const y = this.#y(nearest[1]);
    this.#cross.replaceChildren(
      svg("line", {
        x1: x,
        x2: x,
        y1: TOP,
        y2: this.#box.clientHeight - BOTTOM,
      }),
      svg("circle", { cx: x, cy: y, r: 5, class: "dot" }),
    );
    this.#tip.hidden = false;
    this.#tip.replaceChildren(
      h("b", {}, formatValue(nearest[1], series.onOff)),
      ` ${time(nearest[0], true)}`,
    );
    const left = Math.min(
      Math.max(x - this.#tip.offsetWidth / 2, 4),
      this.#box.clientWidth - this.#tip.offsetWidth - 4,
    );
    this.#tip.style.transform = `translate(${left}px, ${Math.max(y - 48, 2)}px)`;
  }
}
