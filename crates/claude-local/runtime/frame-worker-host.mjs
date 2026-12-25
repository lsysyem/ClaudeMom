// 在纯 Node 进程（ClaudeMom 的 proxy.mjs）里托管官方 3p 的 `frameLocalWorker.js`。
//
// 官方桌面端用 Electron `utilityProcess.fork` 拉起 worker，并通过 `MessageChannelMain` 传两个端口：
//   1. 首个 parentPort 消息里带的控制端口：收发 `{ kind: "init" | "list" | "page" | "api" | "tool" | ... , id, ... }` RPC；
//   2. 以 `{ type: "frame-local:events-port" }` 转移的事件端口：worker 推送 `changed` / `failed` / `consent` 等事件。
// 这里用 `node:worker_threads` 提供同构的 parentPort / MessagePort 语义，让官方 worker 无修改运行。
// 仓库不分发官方代码：worker 脚本与 wasm 均在运行时从本机 Claude Desktop 的 app.asar 读取（或 frame-runtime 覆写）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Worker, MessageChannel } from "node:worker_threads";

/**
 * 把 app.asar 里 frame-local-worker 与 resources/frame 释放到临时目录，供官方 worker 以普通文件路径访问。
 * worker 进程内是禁网沙箱逻辑且只信任真实目录（`dataRoot` 不能含符号链接），所以这里解到 os.tmpdir() 下的新目录，
 * 退出时尽量清理；版本/哈希不变时复用目录内的文件。
 */
export function materializeWorkerBundle({ frameAssets, cacheDir }) {
  if (typeof frameAssets?.readAppMember !== "function" || typeof frameAssets?.listFrameMembers !== "function") return null;
  const workerItem = frameAssets.readAppMember(".vite/build/frame-local-worker/frameLocalWorker.js");
  const wasmItem = frameAssets.readAppMember(".vite/build/frame-local-worker/dist/html_rewriter_bg.wasm");
  const frameMembers = frameAssets.listFrameMembers(); // [{ path, size }]
  if (!workerItem?.body || !wasmItem?.body || !frameMembers.length) return null;

  const bundle = {
    workerJs: workerItem.body,
    wasm: wasmItem.body,
    frameFiles: [],
    runtimeManifest: (() => {
      try {
        const m = frameAssets.readRuntimeManifest?.();
        return m?.name || "";
      } catch { return ""; }
    })(),
  };
  for (const entry of frameMembers) {
    if (!entry?.path || entry.path.includes("\0")) continue;
    const data = frameAssets.readFrameMember(entry.path);
    if (data?.body) bundle.frameFiles.push({ path: entry.path, data: data.body });
  }
  if (!bundle.frameFiles.length) return null;

  const sig = crypto.createHash("sha256")
    .update(bundle.workerJs)
    .update(bundle.wasm)
    .update(bundle.runtimeManifest || "")
    .digest("hex").slice(0, 16);
  const dir = cacheDir
    ? path.join(cacheDir, "official-frame-worker", sig)
    : path.join(os.tmpdir(), `claude-mom-frame-worker-${sig}`);

  const marker = path.join(dir, ".complete");
  if (!fs.existsSync(marker)) {
    const tmpDir = `${dir}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "frameLocalWorker.js"), bundle.workerJs);
    fs.mkdirSync(path.join(tmpDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "dist", "html_rewriter_bg.wasm"), bundle.wasm);
    fs.mkdirSync(path.join(tmpDir, "resources", "frame"), { recursive: true });
    const frameOut = path.join(tmpDir, "resources", "frame");
    for (const file of bundle.frameFiles) {
      if (!isSafeRel(file.path)) continue;
      const dest = path.join(frameOut, file.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.data);
    }
    fs.writeFileSync(path.join(tmpDir, ".complete"), sig);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmpDir, dir);
  }

  return {
    workerScript: path.join(dir, "frameLocalWorker.js"),
    wasmFile: path.join(dir, "dist", "html_rewriter_bg.wasm"),
    shellDir: path.join(frameOutOf(dir), "shell"),
    runtimeDir: path.join(frameOutOf(dir), "runtime"),
    typesDir: path.join(frameOutOf(dir), "types"),
  };
}

function frameOutOf(dir) {
  return path.join(dir, "resources", "frame");
}

function isSafeRel(p) {
  return typeof p === "string" && p.length > 0 && !p.startsWith("/") && !p.includes("\\") && !p.includes("..") && !p.includes("\0");
}

/** 可用的本地类型目录（从解压目录扫描 .artifact.json）。 */
export function listAvailableTypeDirs(typesDir) {
  const result = [];
  let entries = [];
  try { entries = fs.readdirSync(typesDir, { withFileTypes: true }); } catch { return result; }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith(".artifact.json")) continue;
    const key = e.name.slice(0, -".artifact.json".length);
    const dir = path.join(typesDir, key);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      const manifestPath = path.join(typesDir, e.name);
      JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      result.push({ key, dir, artifact: manifestPath });
    } catch {}
  }
  return result;
}

/**
 * 创建并启动官方 worker 宿主。
 * options:
 *   - workerScript, wasmFile: 物化后的官方 worker 脚本和 html_rewriter_bg.wasm 路径
 *   - dataRoot, shellDir, runtimeDir, types: [{ key, dir, artifact }]
 *   - account, organization, person: 身份字符串
 *   - shellOrigin: 外层页面 origin（默认 "https://claude.ai"）
 *   - viewerOrigin: 内容页里 `__FRAME_PREAMBLE.origins` 信任的宿主 origin（默认同 shellOrigin）
 *   - contentHostSuffix: 内容域后缀（默认 ".claudeusercontent.com"）
 *   - log
 */
export function createFrameWorkerHost(options) {
  const {
    workerScript,
    wasmFile,
    dataRoot,
    shellDir,
    runtimeDir,
    types,
    account,
    organization,
    person = account,
    shellOrigin = "https://claude.ai",
    viewerOrigin = shellOrigin,
    contentHostSuffix = ".claudeusercontent.com",
    log = () => {},
  } = options;

  fs.mkdirSync(dataRoot, { recursive: true });

  let worker = null;
  let ctrlPort = null;
  let evPort = null;
  let readyPromise = null;
  let closed = false;
  let nextReq = 1;
  const pending = new Map(); // key = `${kindPrefix}:${id}` or `req:${requestId}`
  const eventHandlers = new Set();

  const failAll = (err) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  function startWorker() {
    if (closed) return Promise.reject(new Error("frame worker host closed"));

    const wrapperSource = `
      "use strict";
      const { parentPort, MessageChannel } = require("node:worker_threads");
      const { EventEmitter } = require("node:events");
      const fs = require("node:fs");
      const path = require("node:path");

      const fakeParent = new EventEmitter();
      parentPort.on("message", (msg) => {
        if (msg && Array.isArray(msg.__ports)) fakeParent.emit("message", { data: msg.data, ports: msg.__ports });
        else fakeParent.emit("message", { data: msg, ports: [] });
      });
      process.parentPort = fakeParent;

      // Node MessagePort 的 message 回调直接传值；Electron 传 { data, ports }。
      const mpProto = Object.getPrototypeOf(new MessageChannel().port1);
      const origOn = mpProto.on;
      const origOnce = mpProto.once;
      function wrap(fn) {
        return (val) => {
          if (val && typeof val === "object" && val.__isPortMessage && Array.isArray(val.ports)) {
            return fn({ data: val.data, ports: val.ports });
          }
          return fn({ data: val });
        };
      }
      mpProto.on = function(ev, fn) { return origOn.call(this, ev, ev === "message" ? wrap(fn) : fn); };
      mpProto.once = function(ev, fn) { return origOnce.call(this, ev, ev === "message" ? wrap(fn) : fn); };

      // Worker 源码用绝对路径读取 html_rewriter_bg.wasm（或以 fileURL 读），这里兜底重定向到实际 wasm 文件。
      const realWasm = ${JSON.stringify(wasmFile)};
      const origReadSync = fs.readFileSync.bind(fs);
      fs.readFileSync = (p, ...rest) => {
        if (String(p).endsWith("html_rewriter_bg.wasm")) return origReadSync(realWasm, ...rest);
        return origReadSync(p, ...rest);
      };

      require(${JSON.stringify(workerScript)});
    `;

    worker = new Worker(wrapperSource, { eval: true, name: "official-frame-worker" });
    const { port1: ctrlMain, port2: ctrlPeer } = new MessageChannel();
    const { port1: evMain, port2: evInit } = new MessageChannel();
    ctrlPort = ctrlMain;
    evPort = evMain;

    ctrlMain.on("message", (raw) => {
      const m = raw && typeof raw === "object" ? raw : {};
      // 匹配回包：init.reply / list.reply 无 id（按同类串行匹配）；其余按 `${请求kind}:${id}`。
      let entry = null;
      if (m.kind === "init.reply") {
        const found = [...pending.entries()].find(([, v]) => v.kindLabel === "init");
        if (found) { pending.delete(found[0]); entry = found[1]; }
      } else if (m.kind === "list.reply") {
        const found = [...pending.entries()].find(([, v]) => v.kindLabel === "list");
        if (found) { pending.delete(found[0]); entry = found[1]; }
      } else if (typeof m.kind === "string" && m.kind.endsWith(".reply")) {
        const reqKind = m.kind.slice(0, -6);
        const key = `${reqKind}:${m.id}`;
        entry = pending.get(key) || null;
        if (entry) pending.delete(key);
      }
      if (entry) {
        clearTimeout(entry.timer);
        entry.resolve(m);
      }
    });
    ctrlMain.start();

    evMain.on("message", (raw) => {
      const ev = raw && typeof raw === "object" ? raw : {};
      if (ev.kind === "failed" && ev.reason) log(`[frame-worker] ${ev.of || ""} ${ev.reason}${ev.code ? " (" + ev.code + ")" : ""}`);
      for (const fn of eventHandlers) {
        try { fn(ev); } catch {}
      }
    });
    evMain.start();

    worker.postMessage({ data: { type: "init" }, __ports: [ctrlPeer] }, [ctrlPeer]);
    setTimeout(() => {
      if (closed) return;
      const msg = { __isPortMessage: true, data: { type: "frame-local:events-port" }, ports: [evInit] };
      ctrlMain.postMessage(msg, [evInit]);
    }, 50);

    worker.on("error", (err) => {
      log(`[frame-worker] worker error: ${err?.message || err}`);
      failAll(err instanceof Error ? err : new Error(String(err)));
    });
    worker.on("exit", (code) => {
      if (!closed) {
        log(`[frame-worker] worker exited with code ${code}`);
        failAll(new Error(`frame worker exited (${code})`));
      }
    });

    // 等 worker 顶层代码完成初始化并挂好事件监听后再发 init。
    const initPayload = buildInitPayload({
      dataRoot, shellDir, runtimeDir, types, account, organization,
      shellOrigin, viewerOrigin, contentHostSuffix,
    });
    const promise = rawRequest({ kind: "init", ...initPayload }, { key: "init:init", timeoutMs: 30000 });
    readyPromise = promise.then((reply) => {
      if (reply.error) throw new Error(reply.error.message || "frame worker init refused");
      log(`[frame-worker] official worker ready; types=${(reply.types || []).map((t) => t.key).join(",")}`);
      return reply;
    }).catch((err) => {
      readyPromise = null;
      throw err;
    });
    return readyPromise;
  }

  function rawRequest(message, { key, timeoutMs = 60000 } = {}) {
    const mapKey = key || `${message.kind}:${message.id}`;
    const kindLabel = message.kind === "init" || message.kind === "list" ? message.kind : null;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(mapKey)) reject(new Error(`frame worker timeout: ${message.kind}`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(mapKey, { resolve, reject, timer, kindLabel });
      ctrlPort.postMessage(message);
    });
  }

  async function call(request, { timeoutMs = 60000 } = {}) {
    if (!readyPromise) throw new Error("frame worker host is not started");
    await readyPromise;
    return rawRequest(request, { timeoutMs });
  }

  return {
    start() {
      if (!readyPromise) return startWorker();
      return readyPromise;
    },
    async list() {
      const r = await call({ kind: "list" });
      return Array.isArray(r.rows) ? r.rows : [];
    },
    async page({ uuid, method = "GET", url, headers = [], dest = "", capture = false, timeoutMs = 30000 }) {
      return call({
        kind: "page",
        id: crypto.randomUUID(),
        uuid,
        method,
        url,
        headers,
        dest,
        capture,
      }, { timeoutMs });
    },
    async api({ uuid, method = "GET", url, headers = [], body, mayBeUnderHipaa = false, timeoutMs = 60000 }) {
      return call({
        kind: "api",
        id: crypto.randomUUID(),
        uuid,
        method,
        url,
        headers,
        ...(body !== undefined && body !== null ? { body } : {}),
        person,
        offered: types.map((t) => t.key),
        mayBeUnderHipaa,
      }, { timeoutMs });
    },
    async tool(name, args = {}, { sessionId = "local_chat", reach = "own", timeoutMs = 60000 } = {}) {
      return call({
        kind: "tool",
        id: crypto.randomUUID(),
        name,
        args,
        files: args.__files || [],
        caller: { sessionId, reach },
        person,
        offered: types.map((t) => t.key),
        listsNoDesignSystems: true,
      }, { timeoutMs });
    },
    /** 专用于带外部读盘后的 files 字节（publish_files 需要）。 */
    async toolWithFiles(name, args, files, { sessionId = "local_chat", reach = "own", timeoutMs = 120000 } = {}) {
      const cleanArgs = { ...args };
      delete cleanArgs.__files;
      return call({
        kind: "tool",
        id: crypto.randomUUID(),
        name,
        args: cleanArgs,
        files,
        caller: { sessionId, reach },
        person,
        offered: types.map((t) => t.key),
        listsNoDesignSystems: true,
      }, { timeoutMs });
    },
    onEvent(fn) { eventHandlers.add(fn); return () => eventHandlers.delete(fn); },
    close() {
      closed = true;
      try { ctrlPort?.close(); } catch {}
      try { evPort?.close(); } catch {}
      try { worker?.terminate(); } catch {}
      failAll(new Error("frame worker host closed"));
    },
  };
}

export function buildInitPayload({ dataRoot, shellDir, runtimeDir, types, account, organization, shellOrigin, viewerOrigin, contentHostSuffix }) {
  return {
    dataRoot,
    shellDir,
    runtimeDir,
    types: types.map(({ dir, artifact }) => ({ dir, artifact })),
    shellOrigin,
    viewerOrigin,
    account: String(account).toLowerCase(),
    organization: String(organization).toLowerCase(),
    contentHostSuffix,
    cannotLook: true,
    consent: {},
  };
}
