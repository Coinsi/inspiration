/** An empty override keeps following the provider. Do not persist suggested choices. */
type ParameterIssue = "duration" | "count" | "length" | "unsupported" | "required" | "empty";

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
