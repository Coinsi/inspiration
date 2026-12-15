/** An empty override keeps following the provider. Do not persist suggested choices. */
type ParameterIssue = "duration" | "count" | "length" | "unsupported" | "required" | "empty";

/** The slider indexes the actual provider choices, including gaps such as 5, 8, 10. */
export function durationWindow(options: readonly (string | number)[], saved: readonly (string | number)[], cap: number) {
  const ticks = [...new Set(options.map(Number).filter(v => Number.isInteger(v) && v > 0))].sort((a, b) => a - b);
  const selection = new Set(saved.map(Number));
  const indices = ticks.flatMap((v, i) => (selection.size ? selection.has(v) : v <= cap) ? [i] : []);
  const low = indices[0] ?? 0;
  const high = indices[indices.length - 1] ?? Math.max(0, ticks.length - 1);
  const sparse = !!saved.length && (indices.length !== high - low + 1 || indices.length !== selection.size);
  return { ticks, low, high, sparse };
}

export function parseModelOptions(
  raw: string,
  key: string,
  seconds: number,
  protocol: string,
  allowed?: readonly (string | number)[],
): { values: (string | number)[]; error?: ParameterIssue; limit: number } {
  const duration = key === "duration";
  const limit = duration && ["happywan_video", "muse_video"].includes(protocol) ? 120 : 30;
  const parts = raw.split(/[,，、\n]/).map(part => part.trim()).filter(Boolean);
  const values: (string | number)[] = [];
  const invalid = (error: ParameterIssue) => ({ values, error, limit });
  if (!parts.length && raw.trim()) return invalid("empty");
  if (!parts.length && duration && protocol === "video_v1") return invalid("required");
  for (const part of parts) {
    let value: string | number = part;
    if (duration) {
      const match = /^(\d+)\s*(?:秒|s)?$/i.exec(part);
      if (!match || +match[1] < 1 || +match[1] > seconds) return invalid("duration");
      value = +match[1];
    }
    if (Array.from(String(value)).length > 80) return invalid("length");
    if (allowed && !allowed.some(item => String(item) === String(value))) {
      return invalid("unsupported");
    }
    if (!values.includes(value)) values.push(value);
    if (values.length > limit) return invalid("count");
  }
  return { values, limit };
}
