import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

test("an image edit retains its key across a lost response and tab reload", async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../src/lib/image-edit-request.ts", import.meta.url))],
    write: false, bundle: true, format: "esm",
    plugins: [{
      name: "test-api",
      setup(build) {
        build.onResolve({ filter: /^\.\/api$/ }, () => ({ path: "api", namespace: "fixture" }));
        build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: "export const api = { post: (...args) => globalThis.postEdit(...args) }",
        }));
      },
    }],
  });
  const url = "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64");
  const saved = new Map();
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key),
  } });
  const keys = [];
  globalThis.postEdit = async (_, body) => {
    keys.push(body.request_key);
    if (keys.length === 1) throw new Error("response lost");
    return { id: "job" };
  };
  try {
    const body = { provider: "fixture", prompt: "change sleeve", strokes: [] };
    const page = await import(url + "#first");
    await assert.rejects(page.submitImageEdit("/inpaint", body), /response lost/);
    const reload = await import(url + "#reload");
    await reload.submitImageEdit("/inpaint", body);
    await reload.submitImageEdit("/inpaint", body);
    assert.equal(keys[0], keys[1]);
    assert.notEqual(keys[1], keys[2]);
    assert.equal(saved.size, 0);
  } finally {
    delete globalThis.postEdit;
    delete globalThis.sessionStorage;
  }
});
