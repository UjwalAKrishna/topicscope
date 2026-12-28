# topicscope: specification

## Problem

You have an MQTT broker with hundreds or thousands of topics and one question: what is on it, and what just changed? Command-line
clients print a stream that scrolls away. Desktop explorers slow down on large brokers, and the best known one has not had a stable
release for years. topicscope is a local web app, started with one command, that keeps the whole topic tree usable at 100,000 topics
and answers "which topic is this button?" directly.

It is a client, never a broker.

## First version

1. Connects to a broker over TCP or TLS with MQTT 5 or 3.1.1. The version is found automatically unless it is set.
2. Topic tree that stays fast at 100,000 topics: the server keeps the tree and the page only ever holds the rows on screen.
   Search by text, by MQTT filter (`+`, `#`) or by device name.
3. "Just changed": topics whose payload changed, newest first, with what changed inside the payload. "Mark now" hides everything
   older; "quiet topics first" puts the topics that seldom change at the top.
4. History per topic, in memory, within a memory limit.
5. Payload diff between any two messages of a topic: by field for JSON, by line for text, by byte for binary.
6. Chart of any numeric or on/off field of a topic.
7. Payloads as JSON, text or hex. MQTT 5 properties are shown.
8. Record a session to an NDJSON file. Replay it to the connected broker at original speed after an explicit confirmation.
9. Clear retained messages in bulk after an explicit confirmation, with a backup recording first.
10. Device names from Zigbee2MQTT, Tasmota and Home Assistant discovery messages, each of which can be switched off.
11. No telemetry. The only network connection is the one to the broker.

## Command line

```text
topicscope [broker-url] [flags]
```

The broker URL is `mqtt://[user[:password]@]host[:port]` or `mqtts://...`. Without one, the page shows a connection form.

| Flag | Meaning |
| :-- | :-- |
| `--port <n>` | Port of the web app (default 18600) |
| `--host <address>` | Address to listen on (default 127.0.0.1) |
| `--allow-host <name>` | Also accept this name in the browser's address bar; repeatable |
| `--sub <filter>` | Topic filter to subscribe to (default `#`); repeatable |
| `--mqtt <version>` | `auto`, `5` or `3.1.1` (default `auto`) |
| `--qos <n>` | Highest QoS to subscribe with: 0, 1 or 2 (default 0) |
| `--username <name>` | User name. The password comes from `TOPICSCOPE_PASSWORD` or the URL |
| `--client-id <id>` | Client id (default: random) |
| `--ca <file>`, `--cert <file>`, `--key <file>` | PEM files for TLS |
| `--insecure` | Accept any TLS certificate |
| `--history <n>` | Messages kept per topic (default 500) |
| `--memory <mb>` | Limit for everything kept in memory (default 256) |
| `--data <dir>` | Folder for recordings (default `~/.topicscope/recordings`) |
| `--read-only` | Refuse everything that publishes: replay and clear |
| `--version`, `--help` | |

Environment: `TOPICSCOPE_URL`, `TOPICSCOPE_USERNAME`, `TOPICSCOPE_PASSWORD` (for the container image).

Exit codes: 0 after Ctrl+C, 1 if the web app could not start, 2 for wrong usage. A broker that is not reachable is not an exit:
the page shows the error and topicscope tries again.

There is no `--json`: the one command starts a server. The recording format is the machine-readable output.

## Recording format

NDJSON. The first line is a header, every other line is one message:

```json
{"topicscope":1,"started":"2026-12-28T10:00:00.000Z","broker":"localhost:1883"}
{"t":12.5,"topic":"home/kitchen/temperature","payload":"21.4","qos":0,"retain":false}
{"t":80.1,"topic":"cam/thumb","base64":"/9j/4AAQ","qos":0,"retain":false,"properties":{"contentType":"image/jpeg"}}
```

`t` is milliseconds since the start. `payload` is used when the bytes are valid UTF-8, `base64` otherwise.

## Behaviour that must hold

- Nothing is ever published except by a replay or a bulk clear. Both need a plan that says what will be sent and where, and then the
  broker's host name typed by the user. The server enforces this, not the page: a plan can be used once, expires after five minutes,
  and is void when the connection changes.
- A bulk clear looks at the broker again right before the plan is made, never touches topics that start with `$`, and checks afterwards
  what is still retained.
- Payload bytes are kept exactly. Numbers in JSON are shown as sent, not as JavaScript would round them.
- Limits are visible: truncated payloads, shortened histories and ignored topics are reported in the page.
- Passwords are never written to disk, logged, or sent to the page.
- The web app listens on loopback by default, refuses unknown `Host` headers and cross-origin requests.

## Dependencies

Runtime: none. The MQTT client is part of the repository (about 1,000 lines): the usual client library brings some thirty packages
for features that are not used here (WebSocket, SOCKS, persistence).

Development: `typescript`, `@biomejs/biome`, `@types/node`; `aedes` (in-process broker for tests and the example); `playwright`
(tests of the page).

## Tests

- Unit: packet encoding and parsing split at every byte, topic filters, tree and view, history limits, JSON formatting, diff, names,
  recording files.
- Client against the in-process aedes broker, MQTT 3.1.1 and 5, plain and TLS, all QoS levels, refused logins, lost connections.
- Record, replay and clear end to end over the HTTP API, including every way to skip the confirmation.
- 100,000 retained topics from a broker to a rendered window.
- The page in Chromium.
- CI also runs the client tests against real Mosquitto brokers and starts the container image.

## Left out

Being a broker, dashboards, AI, publishing single messages, WebSocket transport, MQTT 3.1, shared subscriptions, enhanced
authentication, storing history on disk, user accounts, decoding Protobuf, CBOR or Sparkplug.
