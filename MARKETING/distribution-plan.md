# Distribution plan

Work through the steps in order. Items marked "verify" depend on a third party and were not tested.

## Repository metadata

Description:

> Look inside an MQTT broker: topic tree, what just changed, history, payload diff, charts, record and replay. Local web app.

Homepage: `https://topicscope.pages.dev`

Topics: `mqtt`, `mqtt-client`, `mqtt5`, `mqtt-explorer`, `mosquitto`, `zigbee2mqtt`, `tasmota`, `home-assistant`, `iot`, `smart-home`, `debugging`, `developer-tools`, `self-hosted`, `typescript`, `nodejs`

These are already set.

## 1. Make the repository public

Do this before the first release. npm does not generate provenance for private repositories, and `release.yml` publishes with `--provenance`.

- [ ] Check the history for anything that should not be public. `test/fixtures/broker.key` is a throwaway key for the TLS tests; a secret scanner may report it.
- [ ] Settings > General > Change visibility
- [ ] Enable private vulnerability reporting (SECURITY.md points to it)

## 2. npm

- [ ] `npm view topicscope` still returns "not found"
- [ ] Create a short-lived npm access token that may publish
- [ ] GitHub: Settings > Environments, create `npm`; add the token as the secret `NPM_TOKEN`. `release.yml` uses it when it exists.
- [ ] After the first publish: npmjs.com > package settings > trusted publisher, with owner `UjwalAKrishna`, repository `topicscope`, workflow `release.yml`, environment `npm` (verify)
- [ ] Then delete the secret and revoke the token. Without the secret the workflow uses trusted publishing.

## 3. Release v1.0.0

- [ ] On a release branch from `develop`, replace "Unreleased" in `CHANGELOG.md` with the date, and merge it into `main` through a pull request
- [ ] After CI passes on `main`:

```sh
git checkout main && git pull
git tag v1.0.0
git push origin v1.0.0
```

- [ ] Watch `release.yml`: it publishes to npm, pushes the image to GHCR and creates the GitHub Release
- [ ] In an empty directory, run `npx topicscope --version`

## 4. Container image

- [ ] GitHub > Packages > `topicscope` > Package settings: change the visibility to public. A new package is private at first (verify).
- [ ] On a machine that is not logged in: `docker run --rm ghcr.io/ujwalakrishna/topicscope --version`

## 5. Website

- [ ] Deploy with the commands in the README ("Deploy the site"). If the project name `topicscope` is taken on Cloudflare Pages, the address changes: update the canonical and `og:` tags, `sitemap.xml`, `robots.txt` and `package.json`.
- [ ] Repository settings > Social preview: upload `assets/og-preview.png`
- [ ] Check the social card with a link preview tool

## 6. Before announcing

- [ ] Use it for a while with a real Zigbee2MQTT, Tasmota or Home Assistant set-up. The names were only tested with messages written from the documentation and source code of those projects.
- [ ] Replay a recording to a test device
- [ ] Try one broker other than Mosquitto
- [ ] Add what you learn to "What has been tested" in the README
- [ ] Fill in the placeholders in `launch-pack.md`

## 7. Announce

One channel a day, so that there is time to answer. Suggested order: Hacker News, r/homeassistant, r/homeautomation, r/selfhosted, the Home Assistant and openHAB forums, X and LinkedIn, Product Hunt, directories and lists.

## 8. Afterwards

- [ ] Turn questions that come up twice into README or FAQ entries
- [ ] Label reports with the name and version of the broker, so that a compatibility list can be built from facts
