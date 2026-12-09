import { unzipRaw } from "unzipit";

type Entry = {
  name: string;
  size: number;
  encrypted: boolean;
  text: () => Promise<string>;
};
const LIMIT = 128 * 1024 ** 2;
const decoder = new TextDecoder();

// The ordinary single-disk EPUB only needs a filename index. Materialize a
// member on access. Extended ZIP variants use unzipit's general reader.
export async function epubArchive(
  file: File,
): Promise<(name: string) => Entry | undefined> {
  const tail = new DataView(
    await file.slice(Math.max(0, file.size - 65557)).arrayBuffer(),
  );
  let end = tail.byteLength - 22;
  for (; end >= 0; end--) {
    if (
      tail.getUint32(end, true) === 0x06054b50 &&
      end + 22 + tail.getUint16(end + 20, true) === tail.byteLength
    )
      break;
  }
  if (end < 0) throw Error("未找到 EPUB 目录");
  const count = tail.getUint16(end + 10, true);
  const size = tail.getUint32(end + 12, true);
  const offset = tail.getUint32(end + 16, true);
  if (
    count === 65535 ||
    size === 0xffffffff ||
    offset === 0xffffffff ||
    tail.getUint32(end + 4, true)
  ) {
    const { entries } = await unzipRaw(file);
    if (
      entries.length > 20000 ||
      entries.reduce((n, e) => n + e.size, 0) > LIMIT
    )
      throw Error("书籍过大");
    const files = new Map(entries.map((entry) => [entry.name, entry]));
    return (name) => files.get(name);
  }
  if (count > 20000 || size > 32 * 1024 ** 2 || offset + size > file.size)
    throw Error("书籍目录异常");
  const bytes = new Uint8Array(
    await file.slice(offset, offset + size).arrayBuffer(),
  );
  const dir = new DataView(bytes.buffer);
  const positions = new Map<string, number>();
  let total = 0,
    pos = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > size || dir.getUint32(pos, true) !== 0x02014b50)
      throw Error("书籍目录异常");
    const namesize = dir.getUint16(pos + 28, true);
    const next =
      pos +
      46 +
      namesize +
      dir.getUint16(pos + 30, true) +
      dir.getUint16(pos + 32, true);
    total += dir.getUint32(pos + 24, true);
    if (next > size || total > LIMIT) throw Error("书籍过大或目录损坏");
    positions.set(
      decoder.decode(bytes.subarray(pos + 46, pos + 46 + namesize)),
      pos,
    );
    pos = next;
  }
  return (name: string) => {
    const at = positions.get(name);
    if (at === undefined) return undefined;
    const length = dir.getUint32(at + 24, true);
    const encrypted = !!(dir.getUint16(at + 8, true) & 1);
    return {
      name,
      size: length,
      encrypted,
      async text() {
        if (encrypted || length > 32 * 1024 ** 2)
          throw Error("书页过大或已加密");
        const headerAt = dir.getUint32(at + 42, true);
        const header = new DataView(
          await file.slice(headerAt, headerAt + 30).arrayBuffer(),
        );
        if (
          header.byteLength !== 30 ||
          header.getUint32(0, true) !== 0x04034b50
        )
          throw Error("书页损坏");
        const start =
          headerAt +
          30 +
          header.getUint16(26, true) +
          header.getUint16(28, true);
        const compressed = dir.getUint32(at + 20, true);
        if (start + compressed > offset) throw Error("书页范围异常");
        const payload = file.slice(start, start + compressed);
        const method = dir.getUint16(at + 10, true);
        if (method === 0 && compressed === length) return payload.text();
        if (method !== 8) throw Error("此书页需要在线解析");
        const reader = payload
          .stream()
          .pipeThrough(new DecompressionStream("deflate-raw"))
          .getReader();
        const chunks: Uint8Array[] = [];
        let actual = 0;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          actual += value.byteLength;
          if (actual > length) {
            await reader.cancel();
            throw Error("书页超出声明大小");
          }
          chunks.push(value);
        }
        if (actual !== length) throw Error("书页不完整");
        const output = new Uint8Array(length);
        let written = 0;
        for (const chunk of chunks) {
          output.set(chunk, written);
          written += chunk.length;
        }
        return decoder.decode(output);
      },
    };
  };
}
