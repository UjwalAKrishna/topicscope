# Contributing to topicscope

Thanks for considering a contribution. This document covers local setup, how the code is laid out, the branch and commit conventions, and how to open a pull request.

## Setup

Requirements: Node.js 22.18 or newer (the tests run the TypeScript sources directly) and npm. No broker is needed: the tests start one in the same process.

```sh
git clone https://github.com/UjwalAKrishna/topicscope.git
cd topicscope
npm ci
npm run example
```

`npm run example` starts a broker with a simulated home on port 18610 and topicscope on <http://localhost:18600>.

Before opening a pull request, run the same checks CI runs:

```sh
npm run lint
npm run typecheck
npm test
npm run build && npx playwright install chromium && npm run test:page
```

To run the client tests against a real broker on this machine, give its port. They only use topics below `topicscope-test/` and remove what they retain.

```sh
TEST_BROKER_PORT=1883 node --test test/broker.test.ts
```

## Layout

| Path | What it does |
| :-- | :-- |
| `src/mqtt/` | The MQTT client: packets (`codec.ts`), one connection (`client.ts`), filters, reason codes |
| `src/connection.ts` | Choice of the version, reconnection, subscriptions |
| `src/store.ts` | Topic tree and history within the memory limit |
| `src/view.ts` | What one browser tab shows: rows in the window, changes, selected topic |
| `src/payload.ts`, `src/diff.ts`, `src/names.ts` | Decoding, comparison, device names |
| `src/confirmation.ts`, `src/replay.ts`, `src/retained.ts` | Everything that publishes, and the check before it |
| `src/session.ts`, `src/ui-server.ts` | Ties the parts together; HTTP API and event stream |
| `ui/` | The page |
| `examples/home.ts` | Simulated home |

`test/session.test.ts` tries the ways around the confirmation. A change that publishes without one must fail there.

## Branches

Branch from `develop` and use one of these prefixes, followed by a short kebab-case description: `feat/`, `fix/`, `core/`, `docs/`, `chore/`, `refactor/`.

## Commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org/): `<type>(<scope>): <short imperative summary>`. One logical change per commit, lower-case subject, no trailing full stop.

```
feat(diff): compare binary payloads by byte
fix(mqtt): keep the packet id until pubcomp
docs(readme): document the --qos flag
```

## Pull requests

- Open pull requests against `develop`, not `main`.
- Keep them focused, and describe what changed and how you tested it.
- Make sure CI passes on Linux, macOS and Windows.

## Scope

topicscope is a local inspector with no runtime dependencies. Features outside [SPEC.md](SPEC.md) are unlikely to be accepted without a discussion first; please open an issue.

## Conduct

Participation in this project is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
