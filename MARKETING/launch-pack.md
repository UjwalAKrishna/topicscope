# Launch pack

Post only after the repository is public, the package is on npm, the image is public and the site is deployed. Fill in every bracketed placeholder, or delete the sentence.

## Product Hunt

Tagline:

> See everything on your MQTT broker, and what just changed

Description:

> topicscope is a local web app for MQTT 3.1.1 and 5. Browse the topic tree, find the topic of a device by using it, compare payloads, draw charts, record a session and replay it. One npx command or a container. No telemetry. MIT licensed.

First comment:

> Hi, I made topicscope. [Your own experience here.]
>
> The question I wanted answered is "which topic is this button?". Press Mark now, use the device, and look at the list. Topics that seldom change go to the top, because the power meter that reports every second is never the answer.
>
> It can also record a session and replay it, and clear retained messages in bulk. Both can move real devices, so you see a plan first and type the name of the broker before anything is published.
>
> It is not a broker and has no dashboards. The page has no login, so keep it on your own machine. It is tested against Mosquitto; if another broker misbehaves, its name and version is the most useful thing you can send me.

Gallery captions:

1. The topic tree with device names
2. Mark now, open the door, and there is its topic
3. The difference between two payloads, field by field
4. The plan before a replay

## Hacker News

Title:

> Show HN: Topicscope – a local web app to look inside an MQTT broker

First comment:

> topicscope connects to a broker, subscribes to everything and shows it as a tree, with history, diffs and charts per topic. `npx topicscope mqtt://localhost`.
>
> The server keeps the tree, and each browser tab only gets the rows it shows, so the page does the same work for a hundred topics as for the 100,000 in the tests.
>
> The MQTT client is written for this (3.1.1 and 5, TCP and TLS), which leaves no runtime dependencies. Testing it against real brokers paid off: Mosquitto takes 20 unconfirmed QoS 1 and 2 messages at a time by default, and with MQTT 3.1.1 it drops the ones above that without an error. The in-process test broker never did.
>
> Replay and bulk clear of retained messages can switch real things, so the server wants a one-time plan and the typed name of the broker before it publishes.
>
> Limits: history is in memory, no WebSocket transport, no login on the page, no Protobuf or Sparkplug. Tested against Mosquitto 1.6 and 2. Node 22+.
>
> [Your own reason for building it.]

## Reddit

Read each subreddit's rules on self-promotion before posting; they change.

### r/homeassistant

Title: Finding out which MQTT topic a device uses: press "Mark now", then press the button

> I made a small web app for looking inside an MQTT broker. You mark a moment, use the device, and see only what changed after that, with quiet topics first. It reads the discovery messages of Zigbee2MQTT, Tasmota and Home Assistant, so the names of devices and entities stand next to the topics.
>
> It also finds retained messages that old devices left behind and clears them, with a backup and a confirmation.
>
> Runs with npx or Docker, no telemetry, MIT. [repository link]

### r/selfhosted

Title: topicscope: an MQTT inspector as a local web app

> One command or one container, no runtime dependencies, no telemetry. Topic tree, history, payload diff, charts, record and replay.
>
> The page has no login, so the documented Docker command publishes it on 127.0.0.1 only. There is a read-only flag.
>
> What do you use to look at your broker today?
>
> [repository link]

## X

1. "Which MQTT topic is this button?" Mark now, press the button, read the answer. I built topicscope for that. [demo video]
2. `npx topicscope mqtt://your-broker`. MQTT 3.1.1 and 5, plain or TLS.
3. Compare any two payloads of a topic, field by field. Chart any number.
4. Names from Zigbee2MQTT, Tasmota and Home Assistant discovery stand next to the topics.
5. Record a session and replay it with its pauses. You see the plan and type the broker name first, because lamps are real.
6. No telemetry, no runtime dependencies. MIT. [repository link]

## LinkedIn

> MQTT brokers sit in the middle of many home and industrial installations, and it is surprisingly hard to see what is on one.
>
> I built topicscope, an open source web app that runs on your own machine and shows the topics of a broker, what changed a moment ago, and how two messages differ. It can record a session and replay it for debugging.
>
> A replay can switch real equipment. So the tool shows a plan and asks for the name of the broker before it publishes anything.
>
> [Your own experience here.]
>
> [repository link]

## Directories

Verify before submitting that each still accepts free submissions: AlternativeTo, LibHunt, DevHunt, Uneed, Peerlist Launchpad, selfh.st.

## Awesome lists

Read each list's contribution guide first. One pull request per list. Candidates: lists for MQTT, Home Assistant, IoT and self-hosting (verify).

Suggested entry:

> [topicscope](https://github.com/UjwalAKrishna/topicscope) - Local web app that shows the topics of an MQTT broker, what just changed, history, diffs and charts, with record and replay.

## Questions to expect

**Why not one of the existing desktop explorers?** They work, and some can do things this cannot, such as publishing single messages. topicscope runs in a browser or a container, and is built around the question of what just changed.

**Is it safe on a production broker?** It only subscribes unless you replay or clear. `--read-only` removes both. Subscribing to `#` on a busy broker is traffic; narrow it with `--sub`.

**Can I run it on my server all day?** It keeps history in memory within a limit and has no login. Put it behind something that authenticates.

**Does it support WebSocket?** No. TCP and TLS only.
