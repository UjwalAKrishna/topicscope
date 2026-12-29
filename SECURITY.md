# Security Policy

## Supported versions

Only the latest release of topicscope receives security fixes.

## Reporting a vulnerability

Please do not open a public issue for security problems. Report them through GitHub private vulnerability reporting: **Security** tab, **Report a vulnerability**. Include the topicscope version, the Node.js version, the broker, the steps to reproduce and the impact you expect.

You can expect an acknowledgement within a few business days. Confirmed issues are fixed in a new release.

## What to know when you run it

- The page has no login. It listens on the loopback interface by default. Any program or user on the same machine can connect to it. With `--host`, so can everyone who reaches that address; put it behind something that authenticates, and use `--read-only` if nobody should publish.
- The container listens on all addresses inside the container. Publish the port on `127.0.0.1`, as in the README.
- Requests with an unknown `Host` or a foreign `Origin` header are refused, so other websites cannot use the page through your browser. IP addresses and `localhost` are accepted; add names with `--allow-host`.
- topicscope publishes only during a replay or a bulk clear. The server, not the page, checks the one-time plan and the typed broker name.
- The password of the broker is kept in memory for reconnecting. It is not written to disk, logged or sent to the page.
- Without TLS (`mqtt://`), the password and all messages cross the network unencrypted. `--insecure` accepts any certificate and gives no protection against someone in between.
- Recordings and backups are plain files with everything the broker sent. Treat them like the data they hold.
