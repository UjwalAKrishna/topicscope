/**
 * A small simulated home behind an in-process broker, and topicscope connected to it.
 * Run with `npm run example`. Nothing here talks to a real device.
 */
import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { Aedes } from "aedes";
import { MqttClient } from "../src/mqtt/client.ts";
import type { Publish } from "../src/mqtt/codec.ts";

const BROKER_PORT = Number(process.env.BROKER_PORT ?? 18610);
const aedes = await Aedes.createBroker();
const server = net.createServer((socket) => aedes.handle(socket));
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(BROKER_PORT, "127.0.0.1", resolve);
});

const home = new MqttClient({
  host: "127.0.0.1",
  port: BROKER_PORT,
  tls: null,
  version: 5,
  clientId: "simulated-home",
});
await home.connect();

const publish = (topic: string, value: unknown, more: Partial<Publish> = {}) =>
  home.publish({
    topic,
    payload: Buffer.isBuffer(value)
      ? value
      : Buffer.from(typeof value === "string" ? value : JSON.stringify(value)),
    qos: 0,
    retain: false,
    ...more,
  });
const keep = (topic: string, value: unknown) =>
  publish(topic, value, { retain: true });

/* Zigbee2MQTT: lamps, buttons and climate sensors */

const devices = [
  ["living_room/desk_lamp", "IKEA", "LED1924G9", "bulb E27"],
  ["living_room/sofa_button", "IKEA", "E1743", "on/off switch"],
  ["hallway/door", "Aqara", "MCCGQ11LM", "door sensor"],
  ["hallway/motion", "Aqara", "RTCGQ11LM", "motion sensor"],
  ["kitchen/climate", "Sonoff", "SNZB-02D", "temperature and humidity"],
  ["bedroom/climate", "Sonoff", "SNZB-02D", "temperature and humidity"],
  ["bathroom/climate", "Sonoff", "SNZB-02D", "temperature and humidity"],
  ["kitchen/fridge_plug", "Innr", "SP 240", "smart plug with power meter"],
] as const;

await keep(
  "zigbee2mqtt/bridge/devices",
  devices.map(([friendly_name, vendor, model, description], i) => ({
    ieee_address: `0x00158d00018255d${i}`,
    friendly_name,
    definition: { vendor, model, description },
  })),
);
await keep("zigbee2mqtt/bridge/state", { state: "online" });

const lamp = { state: "OFF", brightness: 120, linkquality: 142 };
const door = { contact: true, battery: 97, linkquality: 88 };
await keep("zigbee2mqtt/living_room/desk_lamp", lamp);
await keep("zigbee2mqtt/hallway/door", door);
await keep("zigbee2mqtt/living_room/sofa_button", {
  action: "",
  battery: 81,
  linkquality: 109,
});

/* Tasmota: a boiler with an energy meter */

await keep("tasmota/discovery/AABBCC4F2A10/config", {
  ip: "192.168.1.40",
  dn: "Boiler",
  fn: ["Boiler", null],
  hn: "boiler-2576",
  mac: "AABBCC4F2A10",
  md: "Sonoff POW R3",
  t: "tasmota_4F2A10",
  ft: "%prefix%/%topic%/",
  tp: ["cmnd", "stat", "tele"],
});
await keep("tele/tasmota_4F2A10/LWT", "Online");

/* Home Assistant discovery: a self-made rain gauge */

await keep("homeassistant/sensor/rain/config", {
  name: "Rain today",
  state_topic: "garden/rain/total",
  unit_of_measurement: "mm",
  device: { identifiers: ["rain-1"], name: "Rain gauge" },
});

/* What earlier projects left behind */

for (let i = 1; i <= 12; i++) {
  await keep(`old-weather-station/sensor_${i}/state`, {
    value: 10 + i,
    firmware: "0.9",
  });
}
for (let floor = 1; floor <= 4; floor++) {
  for (let room = 1; room <= 10; room++) {
    await keep(`building/floor_${floor}/room_${room}/setpoint`, "20.5");
    await keep(`building/floor_${floor}/room_${room}/valve`, String(room * 7));
  }
}

const started = Date.now();
const wave = (minutes: number, height: number, shift = 0) =>
  Math.sin((Date.now() - started) / (minutes * 9550) + shift) * height;
const round = (value: number, digits = 1) => Number(value.toFixed(digits));

function every(ms: number, work: () => Promise<void>): void {
  setInterval(() => {
    // The connection is gone when the process ends.
    work().catch(() => {});
  }, ms);
}

const climates = ["kitchen", "bedroom", "bathroom"] as const;
climates.forEach((room, i) => {
  const send = () =>
    publish(`zigbee2mqtt/${room}/climate`, {
      temperature: round(21 + i + wave(0.6, 1.4, i)),
      humidity: round(48 + i * 4 + wave(0.9, 6, i * 2)),
      battery: 100 - i * 9,
      linkquality: Math.round(110 + wave(0.2, 20, i)),
    });
  void send();
  every(2100 + i * 700, send);
});

let energy = 1843.211;
every(1500, async () => {
  const power = Math.max(0, Math.round(1950 + wave(0.3, 60)));
  energy += power / 2_400_000;
  await publish("tele/tasmota_4F2A10/SENSOR", {
    Time: new Date().toISOString().slice(0, 19),
    ENERGY: {
      Total: round(energy, 3),
      Power: power,
      Voltage: Math.round(231 + wave(0.4, 3)),
      Current: round(power / 231, 3),
    },
  });
});
every(1800, () =>
  publish("zigbee2mqtt/kitchen/fridge_plug", {
    state: "ON",
    power: round(46 + wave(0.25, 9)),
    linkquality: Math.round(150 + wave(0.3, 12)),
  }),
);
every(5000, () =>
  publish(
    "garden/rain/total",
    round((Date.now() - started) / 60_000, 2).toFixed(2),
    {
      properties: {
        contentType: "text/plain",
        userProperties: [["unit", "mm"]],
      },
    },
  ),
);
every(4000, () =>
  publish(
    "garden/camera/thumbnail",
    Buffer.from(
      Array.from({ length: 96 }, (_, i) =>
        i < 4
          ? ([0xff, 0xd8, 0xff, 0xe0][i] ?? 0)
          : (Date.now() >> (i % 13)) & 255,
      ),
    ),
    { properties: { contentType: "image/jpeg" } },
  ),
);

/* The lamp obeys, so that a replayed command really does something. */

home.on("message", ({ topic, payload }) => {
  if (topic === "zigbee2mqtt/living_room/desk_lamp/set") {
    try {
      Object.assign(lamp, JSON.parse(payload.toString()));
    } catch {
      return;
    }
    void keep("zigbee2mqtt/living_room/desk_lamp", lamp);
  }
  // Used by the demo recording to open the door at the right moment.
  if (topic === "simulation/door") {
    door.contact = payload.toString() === "closed";
    void keep("zigbee2mqtt/hallway/door", door);
  }
});
await home.subscribe(
  ["zigbee2mqtt/living_room/desk_lamp/set", "simulation/#"],
  0,
);

console.log(`simulated home on mqtt://localhost:${BROKER_PORT}\n`);
const topicscope = spawn(
  process.execPath,
  [
    fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
    `mqtt://localhost:${BROKER_PORT}`,
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" },
);
topicscope.on("exit", (code) => process.exit(code ?? 1));
process.on("SIGINT", () => {});
process.on("SIGTERM", () => topicscope.kill());
