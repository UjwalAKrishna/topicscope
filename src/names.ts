import { asText, parseJson } from "./payload.ts";
import type { Preset } from "./types.ts";

export const PRESETS: Preset[] = ["zigbee2mqtt", "tasmota", "homeassistant"];

/** When several describe the same topic, the name given in the device's own system wins. */
const PRIORITY = PRESETS;

type Json = Record<string, unknown>;
type Names = Map<string, string>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
const first = (object: Json, ...keys: string[]) => {
  for (const key of keys) {
    if (object[key] !== undefined) return object[key];
  }
  return undefined;
};

/**
 * `<base>/bridge/devices` lists all devices with friendly name, address and model.
 * https://www.zigbee2mqtt.io/guide/usage/mqtt_topics_and_messages.html
 */
function zigbee2mqtt(topic: string, value: unknown): Names {
  const names: Names = new Map();
  const base = topic.slice(0, -"/bridge/devices".length);
  if (!Array.isArray(value)) return names;
  for (const device of value) {
    if (!isObject(device)) continue;
    const friendly = text(device.friendly_name);
    const address = text(device.ieee_address);
    const definition = isObject(device.definition) ? device.definition : {};
    const model = [text(definition.vendor), text(definition.model)]
      .filter(Boolean)
      .join(" ");
    const note = text(device.description) ?? text(definition.description);
    const about = [model, note].filter(Boolean).join(", ");
    if (friendly && about) names.set(`${base}/${friendly}`, about);
    // Some set-ups publish under the address. Then the friendly name is the news.
    if (address && friendly && address !== friendly) {
      names.set(
        `${base}/${address}`,
        about ? `${friendly}, ${about}` : friendly,
      );
    }
  }
  return names;
}

/**
 * `tasmota/discovery/<mac>/config` has the device name, the topic and the template it is used in.
 * https://github.com/arendst/Tasmota, xdrv_12_discovery.ino
 */
function tasmota(value: unknown): Names {
  const names: Names = new Map();
  if (!isObject(value)) return names;
  const topic = text(value.t);
  const template = text(value.ft);
  const friendly = Array.isArray(value.fn) ? text(value.fn[0]) : undefined;
  const name = text(value.dn) ?? friendly;
  if (!topic || !template || !name || !Array.isArray(value.tp)) return names;
  const module = text(value.md);
  const label = module && module !== name ? `${name}, ${module}` : name;
  for (const prefix of value.tp) {
    if (typeof prefix !== "string") continue;
    const path = template
      .replaceAll("%prefix%", prefix)
      .replaceAll("%topic%", topic)
      .replaceAll("%hostname%", text(value.hn) ?? "%hostname%")
      .replaceAll("%id%", (text(value.mac) ?? "").slice(-6))
      .replace(/\/+$/, "");
    names.set(path, label);
  }
  return names;
}

const TOPIC_KEYS = [
  ["state_topic", "stat_t"],
  ["command_topic", "cmd_t"],
  ["json_attributes_topic", "json_attr_t"],
] as const;

/**
 * `homeassistant/<component>/[<node>/]<object>/config`, for one entity or a whole device.
 * https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery
 */
function homeassistant(topic: string, value: unknown): Names {
  const names: Names = new Map();
  if (!isObject(value)) return names;
  /** Topics with the entities that use them. */
  const uses = new Map<string, { device?: string; entity?: string }[]>();
  const addEntity = (entity: Json, device: Json | undefined, base: unknown) => {
    const deviceName = device && text(device.name);
    const entityName = text(entity.name);
    const tilde = text(entity["~"]) ?? text(base);
    for (const keys of TOPIC_KEYS) {
      let path = text(first(entity, ...keys));
      if (!path) continue;
      if (tilde) path = path.replace(/^~|~$/, tilde);
      const list = uses.get(path) ?? [];
      list.push({
        ...(deviceName ? { device: deviceName } : {}),
        ...(entityName ? { entity: entityName } : {}),
      });
      uses.set(path, list);
    }
  };
  const deviceValue = first(value, "device", "dev");
  const device = isObject(deviceValue) ? deviceValue : undefined;
  const addGroup = (group: Json, owner: Json | undefined) => {
    const components = first(group, "components", "cmps");
    if (!isObject(components)) return;
    for (const entity of Object.values(components)) {
      if (isObject(entity)) addEntity(entity, owner, value["~"]);
    }
  };
  addEntity(value, device, undefined);
  addGroup(value, device);
  const children = first(value, "child_devices", "cdevs");
  if (Array.isArray(children)) {
    for (const child of children) {
      if (isObject(child)) addGroup(child, text(child.name) ? child : device);
    }
  }
  for (const [path, entities] of uses) {
    const label = labelFor(entities);
    if (label) names.set(path, label);
  }
  // Other software also uses topics that end in /config.
  if (!device && uses.size === 0) return names;
  const own = [device && text(device.name), text(value.name)].filter(Boolean);
  if (own.length > 0) {
    names.set(topic.slice(0, -"/config".length), own.join(": "));
  }
  return names;
}

function labelFor(
  entities: { device?: string; entity?: string }[],
): string | undefined {
  const device = entities.find((one) => one.device)?.device;
  const entity = entities.length === 1 ? entities[0]?.entity : undefined;
  return [device, entity].filter(Boolean).join(": ") || undefined;
}

function presetFor(topic: string): Preset | null {
  if (topic.endsWith("/bridge/devices")) return "zigbee2mqtt";
  if (!topic.endsWith("/config")) return null;
  if (topic.includes("/discovery/") && topic.startsWith("tasmota/")) {
    return "tasmota";
  }
  return "homeassistant";
}

interface Source {
  preset: Preset;
  names: Names;
}

/** Names for topics, learnt from the discovery messages that pass by. */
export class DeviceNames {
  readonly enabled: Record<Preset, boolean> = {
    zigbee2mqtt: true,
    tasmota: true,
    homeassistant: true,
  };
  /** Goes up when a name may have changed. */
  revision = 0;
  #sources = new Map<string, Source>();
  /** Topic to the discovery messages that name it. */
  #byTopic = new Map<string, Map<string, Source>>();

  /** Looks at a message. Cheap for everything that is not a discovery message. */
  learn(topic: string, stored: string): void {
    const preset = presetFor(topic);
    if (!preset) return;
    const old = this.#sources.get(topic);
    if (old) this.#remove(topic, old);
    const names = this.#read(preset, topic, stored);
    if (names.size > 0) {
      const source = { preset, names };
      this.#sources.set(topic, source);
      for (const path of names.keys()) {
        let sources = this.#byTopic.get(path);
        if (!sources) {
          sources = new Map();
          this.#byTopic.set(path, sources);
        }
        sources.set(topic, source);
      }
    }
    if (old || names.size > 0) this.revision++;
  }

  get(topic: string): { label: string; preset: Preset } | null {
    const sources = this.#byTopic.get(topic);
    if (!sources) return null;
    for (const preset of PRIORITY) {
      if (!this.enabled[preset]) continue;
      const labels = new Set<string>();
      for (const source of sources.values()) {
        if (source.preset === preset) {
          labels.add(source.names.get(topic) as string);
        }
      }
      if (labels.size > 0) return { label: merge([...labels]), preset };
    }
    return null;
  }

  /** The name of the topic, or of the device it belongs to: `tele/plug/SENSOR` is part of `tele/plug`. */
  nearest(topic: string): { label: string; preset: Preset } | null {
    for (let path = topic; path; path = path.slice(0, path.lastIndexOf("/"))) {
      const found = this.get(path);
      if (found) return found;
      if (!path.includes("/")) break;
    }
    return null;
  }

  count(preset: Preset): number {
    let count = 0;
    for (const source of this.#sources.values()) {
      if (source.preset === preset) count += source.names.size;
    }
    return count;
  }

  enable(preset: Preset, enabled: boolean): void {
    this.enabled[preset] = enabled;
    this.revision++;
  }

  clear(): void {
    this.#sources.clear();
    this.#byTopic.clear();
    this.revision++;
  }

  #read(preset: Preset, topic: string, stored: string): Names {
    const json = asText(stored);
    const value = json ? parseJson(json) : undefined;
    switch (preset) {
      case "zigbee2mqtt":
        return zigbee2mqtt(topic, value);
      case "tasmota":
        return tasmota(value);
      case "homeassistant":
        return homeassistant(topic, value);
    }
  }

  #remove(topic: string, source: Source): void {
    this.#sources.delete(topic);
    for (const path of source.names.keys()) {
      const sources = this.#byTopic.get(path);
      sources?.delete(topic);
      if (sources?.size === 0) this.#byTopic.delete(path);
    }
  }
}

/** Ten sensors of one device share a state topic: "Desk lamp: Power" and "Desk lamp: Colour" become "Desk lamp". */
function merge(labels: string[]): string {
  const only = labels[0] as string;
  if (labels.length === 1) return only;
  const devices = new Set(labels.map((label) => label.split(": ")[0]));
  const [device] = devices;
  return devices.size === 1 && device ? device : `${only} and others`;
}
