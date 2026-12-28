# Changelog

All notable changes to this project are documented here. The format follows Keep a Changelog and the project uses Semantic Versioning.

## [1.0.0] - Unreleased

Initial release.

### Added

- MQTT 5 and 3.1.1 client over TCP and TLS, with automatic choice of the version and reconnection
- Topic tree with search by text, topic filter or device name
- "Just changed" list with a mark and an order that puts quiet topics first
- History, payload diff and charts per topic; JSON, text and hex views; MQTT 5 properties
- Recording to NDJSON and replay with the original pauses, after a confirmation
- Bulk clear of retained messages with a backup, after a confirmation
- Device names from Zigbee2MQTT, Tasmota and Home Assistant discovery
- Container image for amd64 and arm64
