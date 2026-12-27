/** Return codes of MQTT 3.1.1 and reason codes of MQTT 5, in plain words. */

const CONNECT_V4: Record<number, string> = {
  1: "the broker does not support this MQTT version",
  2: "the broker does not accept this client id",
  3: "the broker is not available",
  4: "wrong user name or password",
  5: "not authorised",
};

const V5: Record<number, string> = {
  128: "unspecified error",
  129: "malformed packet",
  130: "protocol error",
  131: "refused by the broker",
  132: "the broker does not support this MQTT version",
  133: "the broker does not accept this client id",
  134: "wrong user name or password",
  135: "not authorised",
  136: "the broker is not available",
  137: "the broker is busy",
  138: "banned by the broker",
  139: "the broker is shutting down",
  140: "bad authentication method",
  141: "the broker heard nothing from topicscope for too long",
  142: "another client connected with the same client id",
  143: "the broker does not accept this topic filter",
  144: "the broker does not accept this topic name",
  147: "too many messages in flight",
  148: "invalid topic alias",
  149: "the packet is too large for the broker",
  150: "the message rate is too high for the broker",
  151: "quota exceeded",
  152: "closed by an administrator",
  153: "payload format invalid",
  154: "the broker does not support retained messages",
  155: "the broker does not support this QoS",
  156: "the broker asks clients to use another server",
  157: "the broker has moved to another server",
  158: "the broker does not support shared subscriptions",
  159: "too many connections for the broker",
  160: "the broker closed the connection after its time limit",
  161: "the broker does not support subscription identifiers",
  162: "the broker does not support wildcard subscriptions",
};

export function describeReason(code: number, reason?: string): string {
  const known = V5[code] ?? `reason code ${code}`;
  return reason ? `${known} (${reason})` : known;
}

export function describeConnectCode(code: number, reason?: string): string {
  const known = CONNECT_V4[code];
  return known ?? describeReason(code, reason);
}

/** Codes that say "I do not speak MQTT 5". */
export const isVersionRefusal = (code: number) => code === 1 || code === 132;

/** Refusals that will not go away by trying again. */
export const isFinalRefusal = (code: number) =>
  [1, 2, 4, 5, 132, 133, 134, 135, 138, 140].includes(code);
