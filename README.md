<img src="assets/logo.svg" alt="" width="270">

# topicscope

Look inside an MQTT broker from your browser: the whole topic tree, what just changed, history, payload diff, charts, and recordings you can replay.

[![CI](https://img.shields.io/github/actions/workflow/status/UjwalAKrishna/topicscope/ci.yml?branch=main&label=CI)](https://github.com/UjwalAKrishna/topicscope/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/topicscope)](https://www.npmjs.com/package/topicscope)
[![licence: MIT](https://img.shields.io/badge/licence-MIT-green)](LICENSE)

```sh
npx topicscope mqtt://localhost
```

[![topicscope finding the topic of a door sensor, comparing payloads and drawing a chart](assets/demo.gif)](assets/demo.mp4)

topicscope runs on your machine and opens a page on `localhost`. It is a client and only reads: nothing is published unless you replay a recording or clear retained messages, and both ask you to type the name of the broker first.

## Quick start

Needs Node.js 22 or later.

1. Start it with the address of your broker:

   ```sh
   npx topicscope mqtt://192.168.1.10
   TOPICSCOPE_PASSWORD=secret npx topicscope mqtts://user@broker.example
   ```

2. Open <http://localhost:18600>.
3. To find the topic of a device, open **Just changed**, press **Mark now**, then use the device. Only what changed after the mark is listed.

Without an address, the page asks for one.

With Docker:

```sh
docker run --rm -p 127.0.0.1:18600:18600 -v topicscope:/data ghcr.io/ujwalakrishna/topicscope mqtt://192.168.1.10
```

`localhost` inside a container is the container itself. For a broker on the same machine use its LAN address, or `host.docker.internal` with Docker Desktop.

No broker at hand? The repository has a simulated home with its own:

```sh
git clone https://github.com/UjwalAKrishna/topicscope.git && cd topicscope
npm ci && npm run example
```

## What it does

- **Topic tree.** The server keeps the tree and the page only holds the rows on screen, so a large broker does not slow the page down. Search by text, by filter such as `+/temperature/#`, or by device name.
- **Just changed.** Topics whose payload changed, newest first, with the fields that changed. **Quiet topics first** moves the ones that seldom change to the top, so a door is not buried under power meters.
- **History and diff.** The last messages of each topic, and the difference between any two: by field for JSON, by line for text, by byte for binary data.
- **Charts** of any numeric or on/off field.
- **Payloads** as JSON, text or hex, with the MQTT 5 properties. Numbers are shown as they were sent, not rounded.
- **Record and replay** a session with its original pauses.
- **Clear retained messages** by filter, with a backup.
- **Device names** from Zigbee2MQTT, Tasmota and Home Assistant discovery messages. Switch each one off under **Names**.

## Replay and clear

Both publish to your broker, and real devices may react: a replayed command can switch a heater or open a lock. So nothing is sent before these steps:

1. topicscope shows what it would send: how many messages, to which broker, on which topics. A replay lists the topics that look like commands to devices.
2. You type the host name of the broker.
3. The server checks that name. A plan works once, expires after five minutes, and is void when the connection drops or changes.

A replay does not retain anything unless you tick **Keep the retain flag**. **Stop** ends a running job at once; what was sent stays sent.

Clear asks the broker again for what it retains right before the plan is made, skips topics that start with `$`, writes a backup unless you untick it, and checks afterwards what is left. To restore a backup, replay it with the retain flag kept.

`--read-only` switches both off.

## Usage

```text
topicscope [broker-url] [flags]
```

The address is `mqtt://[user[:password]@]host[:port]`, or `mqtts://` for TLS.

| Flag | Meaning |
| :-- | :-- |
| `--sub <filter>` | Topic filter to subscribe to; repeatable (default `#`) |
| `--mqtt <version>` | `auto`, `5` or `3.1.1` (default `auto`) |
| `--qos <n>` | Highest QoS to subscribe with: 0, 1 or 2 (default 0) |
| `--username <name>` | User name; the password comes from `TOPICSCOPE_PASSWORD` |
| `--client-id <id>` | Client id (default: random) |
| `--ca`, `--cert`, `--key <file>` | PEM files for TLS |
| `--insecure` | Accept any TLS certificate |
| `--port <n>` | Port of the page (default 18600) |
| `--host <address>` | Address to listen on (default 127.0.0.1) |
| `--allow-host <name>` | Accept this name in the address bar; repeatable |
| `--read-only` | Refuse replay and clear |
| `--history <n>` | Messages kept per topic (default 500) |
| `--memory <mb>` | Limit for everything kept in memory (default 256) |
| `--data <dir>` | Folder for recordings (default `~/.topicscope/recordings`) |

`TOPICSCOPE_URL`, `TOPICSCOPE_USERNAME` and `TOPICSCOPE_PASSWORD` do the same as the arguments. Prefer the last one over a password in the address, which other users of the machine can see in the process list.

Exit codes: 0 after Ctrl+C, 1 if the page could not be served, 2 for wrong usage. A broker that cannot be reached is not an exit; the page shows the error and topicscope tries again.

### Recordings

One JSON object per line, after a header line:

```json
{"topicscope":1,"started":"2026-12-28T10:00:00.000Z","broker":"localhost:1883"}
{"t":12.5,"topic":"home/kitchen/temperature","payload":"21.4","qos":0,"retain":false}
```

`t` is in milliseconds. Payloads that are not UTF-8 are stored as `base64` instead of `payload`. The full format is in [SPEC.md](SPEC.md).

## Limits

- **No login on the page.** It listens on your machine only. If you pass `--host`, or publish the container port on all addresses, everyone who can reach it can read your topics and, without `--read-only`, publish.
- **History lives in memory** and is gone when topicscope stops. Above the memory limit the history per topic is halved, and at the end new topics are ignored; the page says so. The limit is an estimate of the stored data, not of the whole process.
- **Payloads above 1 MB are cut** in memory (recordings keep them whole). Packets above 32 MB are skipped and counted.
- **QoS is capped by the subscription.** With the default `--qos 0` every message is shown, and recorded, with QoS 0.
- **MQTT 3.1.1 hides the retain flag** of messages that arrive live; only those sent right after subscribing carry it. With MQTT 5 it is always shown.
- **MQTT 3.1.1 has no refusal for a single message.** A broker that forbids a topic may drop a replayed message silently.
- TCP and TLS only: no WebSocket. No MQTT 3.1, no shared subscriptions, no enhanced authentication.
- No Protobuf, CBOR or Sparkplug decoding. No single publishes and no dashboards.

## Privacy

No telemetry. The only network connection is the one to your broker. Passwords are never written to disk, logged or sent to the page. More in [SECURITY.md](SECURITY.md).

## What has been tested

- In CI: the client against Mosquitto 1.6 and 2, and the container image next to Mosquitto 2.
- Everything else against an in-process broker, on Linux with Node.js 22, 24 and 26 and on Windows and macOS with Node.js 24. That includes 100,000 retained topics from the broker to the page.
- The page in Chromium. Other browsers have not been tested.
- Not tested: EMQX, HiveMQ, cloud brokers, and real devices. The discovery formats of Zigbee2MQTT, Tasmota and Home Assistant were taken from their documentation and source code.

## Tech stack

TypeScript compiled to ESM, Node.js 22 or later, no runtime dependencies; the MQTT client is part of the repository. Tests use `node:test` and Playwright; Biome handles lint and formatting. The page and the site are plain HTML, CSS and JavaScript.

## Deploy the site

The landing page in `website/` is static and has no build step. `wrangler.toml` configures the Cloudflare Pages project `topicscope`.

```sh
npx wrangler login
npx wrangler pages project create topicscope --production-branch main
npx wrangler pages deploy website --project-name topicscope
```

Static files are cached for 30 days; when you change one, raise its `?v=` number.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md). Security reports: [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE)
