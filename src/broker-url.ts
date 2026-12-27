export interface BrokerAddress {
  host: string;
  port: number;
  secure: boolean;
  username?: string;
  password?: string;
}

const SCHEMES: Record<string, { secure: boolean; port: number }> = {
  mqtt: { secure: false, port: 1883 },
  tcp: { secure: false, port: 1883 },
  mqtts: { secure: true, port: 8883 },
  ssl: { secure: true, port: 8883 },
  tls: { secure: true, port: 8883 },
};

/** Accepts `mqtt://user:password@host:port`, and also just `host` or `host:port`. */
export function parseBrokerUrl(input: string): BrokerAddress {
  const value = input.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value)?.[1]?.toLowerCase();
  if (scheme === "ws" || scheme === "wss") {
    throw new Error(
      "MQTT over WebSocket is not supported; use mqtt:// or mqtts://",
    );
  }
  const kind = SCHEMES[scheme ?? "mqtt"];
  if (!kind)
    throw new Error(`unknown scheme ${scheme}://; use mqtt:// or mqtts://`);
  let url: URL;
  try {
    url = new URL(`mqtt://${value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")}`);
  } catch {
    throw new Error("the broker address is not a valid URL");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new Error("the broker address has no host");
  if (url.pathname.length > 1 || url.search || url.hash) {
    throw new Error("the broker address must end after the port");
  }
  let username: string;
  let password: string;
  try {
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw new Error("write % as %25 in the user name and password");
  }
  return {
    host,
    port: url.port ? Number(url.port) : kind.port,
    secure: kind.secure,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

/** For display and for recordings. Never contains the login. */
export function formatAddress({ host, port }: BrokerAddress): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}
