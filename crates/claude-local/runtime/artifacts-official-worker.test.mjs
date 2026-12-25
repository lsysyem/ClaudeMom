import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { createArtifactService } from "./artifacts.mjs";
import { createFrameAssets, createOfficialAssets } from "./official-assets.mjs";

function mockRes() {
  const state = { status: 200, headers: {}, chunks: [] };
  let doneResolve;
  const done = new Promise((r) => { doneResolve = r; });
  return {
    res: {
      writeHead(s, h = {}) { state.status = s; Object.assign(state.headers, h); },
      end(b) {
        if (b !== undefined) state.chunks.push(Buffer.from(b));
        const body = Buffer.concat(state.chunks);
        doneResolve({ status: state.status, headers: state.headers, body, text: body.toString("utf8") });
      },
    },
    done,
  };
}

function mockReq(method, urlStr, body = null, headers = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = urlStr;
  req.headers = headers;
  queueMicrotask(() => {
    if (body !== null) req.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
    req.emit("end");
  });
  return req;
}

async function callFrameApi(svc, method, urlStr, body = null, headers = {}) {
  const u = new URL(urlStr, "https://claude.ai");
  const { res, done } = mockRes();
  const handled = svc.handleFrameApi(method, u, mockReq(method, urlStr, body, headers), res);
  assert.ok(handled, `unhandled ${method} ${urlStr}`);
  return done;
}

async function callFrameHost(svc, method, urlStr, headers = {}) {
  const u = new URL(urlStr);
  const { res, done } = mockRes();
  const handled = svc.handleFrameHost({ method, headers: { host: u.hostname, ...headers } }, res, u, u.hostname);
  assert.ok(handled, `unhandled frame host ${method} ${urlStr}`);
  return done;
}

test("official worker backend creates, publishes, serves boot & rendered HTML with kernel preamble", async (t) => {
  const { execFileSync } = await import("node:child_process");
  let resourcesDir = process.env.CLAUDE_LOCAL_DESKTOP_RESOURCES || "";
  if (!resourcesDir && process.platform === "win32") {
    try {
      const out = execFileSync("powershell", ["-NoProfile", "-Command", "(Get-AppxPackage -Name AnthropicPBC.Claude).InstallLocation"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (out) {
        const candidate = path.join(out, "app", "resources");
        if (fs.existsSync(path.join(candidate, "app.asar"))) resourcesDir = candidate;
      }
    } catch {}
  }
  if (!resourcesDir || !fs.existsSync(path.join(resourcesDir, "app.asar"))) {
    t.skip("official Claude Desktop app.asar not found on this machine");
    return;
  }
  const frameAssets = createFrameAssets(resourcesDir);
  const officialAssets = createOfficialAssets(resourcesDir);
  assert.ok(frameAssets, "frameAssets should load");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-official-art-"));
  const svc = createArtifactService({
    artifactRoot: path.join(tmp, "typed-artifacts"),
    origin: "https://claude.ai",
    frameAssets,
    officialAssets,
    useOfficialWorker: true,
    workerCacheDir: path.join(tmp, "cache"),
    liveArtifactsDir: path.join(tmp, "live", "Artifacts"),
  });
  try {
    await svc.ensureWorker();
    // 1. Create via POST /api/frame/types/<slug>/create
    const createRes = await callFrameApi(svc, "POST", "/api/frame/types/bcd2878f-a88d-4094-a616-8e39d8a5fd8a/create", { title: "Demo Board" });
    assert.equal(createRes.status, 200);
    const { slug: id } = JSON.parse(createRes.text);
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    // Must be created by official worker engine, not fall back silently to node store
    const desktopMeta = JSON.parse(fs.readFileSync(path.join(tmp, "typed-artifacts", id, "desktop.json"), "utf8"));
    assert.equal(desktopMeta.engine, "frame-worker", "expected official worker to own this artifact");

    // 2. Publish via MCP publish_files using inline content + on-disk path
    const diskFile = path.join(tmp, "canvas.json");
    fs.writeFileSync(diskFile, JSON.stringify({ version: 1, artboards: [{ id: "a1", name: "Main", width: 1440, height: 900 }] }));
    const pub = await svc.callToolAsync("publish_files", {
      slug: id,
      mode: "patch",
      files: [{ as: "project/canvas.json", path: diskFile }],
    });
    assert.equal(Boolean(pub.isError), false, JSON.stringify(pub));
    const pubJson = JSON.parse(pub.content[0].text);
    assert.equal(pubJson.slug, id);
    assert.ok(pubJson.version && pubJson.version !== "v1");

    // 3. Boot returns actual latest version and assetToken from official emulator
    const bootRes = await callFrameApi(svc, "GET", `/api/frame/${id}`);
    assert.equal(bootRes.status, 200);
    const boot = JSON.parse(bootRes.text);
    assert.equal(boot.ver, pubJson.version);
    assert.ok(boot.assetToken, "boot must include assetToken");

    // 4. Content HTML includes __FRAME_PREAMBLE and Design app scripts
    const htmlRes = await callFrameHost(svc, "GET", `https://${id}.claudeusercontent.com/_f/${boot.ver}/`, { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" });
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes("__FRAME_PREAMBLE"), "content HTML must inject __FRAME_PREAMBLE");
    assert.ok(htmlRes.text.includes("artifact-type/app.js"), "Design app script referenced");

    // 5. Asset fetch works and project canvas is served from content
    const jsRes = await callFrameHost(svc, "GET", `https://${id}.claudeusercontent.com/_f/${boot.ver}/artifact-type/store.js`, { "sec-fetch-dest": "script", "sec-fetch-site": "same-origin" });
    if (fs.existsSync(path.join(resourcesDir, ".."))) {
      // store.js exists in design artifact-type
      assert.equal(jsRes.status, 200);
    }

    // 6. Shell viewer attributes
    const shellOut = mockRes();
    svc.serveViewerShell({ headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" } }, shellOut.res, new URL(`https://claude.ai/code/artifact/${id}?chrome=none`));
    const shellHtml = await shellOut.done;
    assert.equal(shellHtml.status, 200);
    assert.ok(shellHtml.text.includes('data-frame-ucscheme="https:"'));
    assert.ok(shellHtml.text.includes(`data-frame-uchost="${id}.claudeusercontent.com"`));
  } finally {
    svc.close();
    await new Promise((r) => setTimeout(r, 100));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});
