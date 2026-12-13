// Catalog refresh should not download every version every four seconds.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installMobileFixture, projectId } from "./helpers/mobile-fixture.mjs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const browser = await chromium.launch({ channel: "chrome" });
const out = resolve(process.env.ARTIFACT_DIR || "../test-results/library-cards");
const project = "/projects/" + projectId;
const base = (process.env.APP_URL || "http://127.0.0.1:5173") + project;
const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, reducedMotion: "reduce" });
const fixture = await installMobileFixture(context);
let catalog = 0, details = 0;
const errors = [];
const revision = n => ({
  media_id: "media-1", media_type: "image", ordinal: n, id: "v-" + n,
  filename: "ferry.png", size_bytes: 32341, uploaded_bytes: 32341, fingerprint: "x",
  status: "ready", original_hash: "fixture-image", poster_hash: "fixture-image",
  width: 960, height: 640,
});
const media = {
  id: "media-1", name: "朝雾中的渡船", tags: ["渡船"], description: "逆流而上",
  usage_count: 2, metadata_revision: 1, deleted_at: null,
};
try {
  await mkdir(out, { recursive: true });
  await context.route("**" + project + "/library/**", route => {
    const request = route.request(), uri = new URL(request.url());
    if (request.isNavigationRequest()) return route.fallback();
    assert.equal(request.method(), "GET");
    if (uri.pathname.endsWith("/library/catalog")) {
      const view = uri.searchParams.get("view");
      if (view !== "cards") errors.push("wrong format " + view);
      catalog++;
      const complete = catalog > 2;
      const latest = { ...revision(64), status: complete ? "ready" : "processing" };
      return route.fulfill({ json: {
        total: 1, items: [
          { ...media, version_count: 64, busy: !complete,
            versions_updated_at: complete ? "new" : "old",
            versions: complete ? [latest] : [latest, revision(63)] },
        ],
      } });
    }
    if (uri.pathname.endsWith("/library/items/media-1")) {
      details++;
      const versions = Array.from({ length: 64 }, (_, i) => revision(64 - i));
      if (catalog <= 2) versions[0].status = "processing";
      return route.fulfill({ json: { ...media, versions } });
    }
    return route.fallback();
  });
  const page = await context.newPage();
  page.on("pageerror", err => errors.push(err.message));
  await page.goto(base + "/library?media=media-1");
  await page.getByText(/64 个版本/).first().waitFor({ state: "attached" });
  assert.equal(catalog, 1);
  assert.equal(details, 1);
  // One unchanged busy poll, followed by a completed transcode, then idle.
  for (let i = 0; i < 100 && catalog < 2; i++) await page.waitForTimeout(100);
  assert.deepEqual([catalog, details], [2, 1]);
  for (let i = 0; i < 100 && details < 2; i++) await page.waitForTimeout(100);
  assert.deepEqual([catalog, details], [3, 2]);
  await page.waitForTimeout(5200);
  await page.screenshot({ path: resolve(out, "idle.png") });
  assert.deepEqual([catalog, details], [3, 2]);
  assert.deepEqual(fixture.blockedWrites, []);
  assert.deepEqual(errors, []);
  console.log("PASS 64 revisions with busy and idle refresh", { catalog, details });
} catch (e) {
  console.error(catalog, details, errors.slice(-3));
  const page = context.pages()[0];
  if (page) await page.screenshot({ path: resolve(out, "error.png") });
  throw e;
} finally {
  await browser.close();
}
