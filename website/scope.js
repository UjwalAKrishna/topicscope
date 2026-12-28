/**
 * The signature drawing: a topic tree in which every message lights up its branch. A few topics
 * chatter all the time; the buttons change a quiet one, which is what the visitor has to find.
 */
const CHATTER = {
  climate: () => `{"temperature":${(20.5 + Math.random() * 2).toFixed(1)}}`,
  plug: () => `{"power":${Math.round(38 + Math.random() * 16)}}`,
  boiler: () => `{"Power":${Math.round(1890 + Math.random() * 120)}}`,
};
const ACTIONS = {
  door: { field: "contact", states: ["true", "false"], labels: ["Open the door", "Close the door"] },
  lamp: { field: "state", states: ['"OFF"', '"ON"'], labels: ["Switch the lamp on", "Switch the lamp off"] },
};
const CHATTER_MS = 1100;

export function startScope(calm) {
  const root = document.querySelector("#scope");
  const found = root.querySelector("#found");
  const row = (name) => root.querySelector(`[data-topic="${name}"]`);

  /** Lights the row and the folders above it, one after the other. */
  const light = (element) => {
    const branch = [element];
    for (let up = element.dataset.parent; up; up = branch[0].dataset.parent) branch.unshift(row(up));
    branch.forEach((one, step) => {
      one.style.setProperty("--step", step);
      one.classList.remove("lit");
      void one.offsetWidth; // starts the animation again
      one.classList.add("lit");
    });
  };
  const set = (name, value) => {
    const element = row(name);
    element.querySelector("span").textContent = value;
    light(element);
  };
  const line = (className, ...parts) => {
    const p = document.createElement("p");
    p.className = className;
    p.append(...parts);
    return p;
  };
  const part = (className, text) => Object.assign(document.createElement("span"), { className, textContent: text });

  const buttons = [...root.querySelectorAll("[data-action]")];
  for (const button of buttons) {
    const name = button.dataset.action;
    const { field, states, labels } = ACTIONS[name];
    let now = 0;
    button.addEventListener("click", () => {
      const before = states[now];
      now = 1 - now;
      button.textContent = labels[now];
      set(name, `{"${field}":${states[now]}}`);
      for (const one of root.querySelectorAll(".wanted")) one.classList.remove("wanted");
      row(name).classList.add("wanted");
      found.replaceChildren(
        line("label", "Just changed, quiet topics first"),
        line("", row(name).dataset.path),
        line("", `${field}: `, part("from", before), " → ", part("to", states[now])),
      );
    });
  }
  root.querySelector(".scope-bar").hidden = false;

  if (calm.matches) return;
  let visible = false;
  let turn = 0;
  new IntersectionObserver((entries) => {
    visible = entries.at(-1).isIntersecting;
  }).observe(root);
  setInterval(() => {
    if (!visible || document.hidden || calm.matches) return;
    const names = Object.keys(CHATTER);
    const name = names[turn++ % names.length];
    set(name, CHATTER[name]());
  }, CHATTER_MS);
}
