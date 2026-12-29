/** Topic names and topic filters, section 4.7 of the MQTT specifications. */

export function isValidTopic(topic: string): boolean {
  return (
    topic.length > 0 &&
    Buffer.byteLength(topic) <= 65_535 &&
    !/[+#\0]/.test(topic)
  );
}

export function isValidFilter(filter: string): boolean {
  if (
    filter.length === 0 ||
    Buffer.byteLength(filter) > 65_535 ||
    filter.includes("\0")
  )
    return false;
  const levels = filter.split("/");
  return levels.every(
    (level, i) =>
      level === "+" ||
      (level === "#" && i === levels.length - 1) ||
      !/[+#]/.test(level),
  );
}

/** Returns a function so that the filter is only taken apart once. */
export function topicMatcher(filter: string): (topic: string) => boolean {
  const wanted = filter.split("/");
  const wildcardFirst = wanted[0] === "#" || wanted[0] === "+";
  return (topic) => {
    if (wildcardFirst && topic.startsWith("$")) return false;
    const levels = topic.split("/");
    for (let i = 0; i < wanted.length; i++) {
      if (wanted[i] === "#") return true;
      if (i >= levels.length) return false;
      if (wanted[i] !== "+" && wanted[i] !== levels[i]) return false;
    }
    return levels.length === wanted.length;
  };
}
