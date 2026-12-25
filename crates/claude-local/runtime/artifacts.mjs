// Artifacts：本地 typed-artifact 存储、frame 页面/运行时、以及给模型的 artifact 工具。
//
// 官方 Claude Desktop 的 artifact 能力分三层：
//   1. 存储：<Claude>/typed-artifacts/<账号8位>/<组织8位>/<uuid>/{desktop.json,artifact.json,blobs/*}
//   2. 页面：/code/artifact/<uuid>（frame-shell.html）+ <uuid>.claudeusercontent.com/_f/<ver>/*
//   3. 工具：/api/artifacts/mcp 上的 claude-artifacts MCP（create_from_type / publish_version …）
//
// frame 运行时与类型应用优先直接从本机 Claude Desktop 的 app.asar（resources/frame/）只读加载，
// 并支持 <ClaudeMom 状态目录>/frame-runtime/ 作为可选本地覆写；仓库不分发任何官方资源。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createFrameWorkerHost,
  listAvailableTypeDirs,
  materializeWorkerBundle,
} from "./frame-worker-host.mjs";

/** 官方内置类型。slug 是类型 UUID，前端用 slug 建实例，不要写成 "design"。 */
const TYPES = {
  design: {
    slug: "bcd2878f-a88d-4094-a616-8e39d8a5fd8a",
    title: "Design",
    icon: "Palette",
    tint: "violet",
    icon_key: "palette",
    favicon: "\u{1F3A8}",
    description: "Design canvas for websites, landing pages, screens, UI mockups, wireframes, posters, visual social posts, visuals, ads, invites and digital media: live artboards laid out on a canvas.",
  },
  slides: {
    slug: "3e9dc3d6-8a10-4143-ac0b-5af4f2b03a61",
    title: "Slides",
    icon: "Slides",
    tint: "yellow",
    icon_key: "slides",
    favicon: "\u{1F4FD}\u{FE0F}",
    description: "Presentation decks: 16:9 or 4:3 slides to present, page through and download.",
  },
  docs: {
    slug: "c8f0b311-af6a-4d22-a07b-61eb818fc35d",
    title: "Docs",
    icon: "File",
    tint: "blue",
    icon_key: "file",
    favicon: "\u{1F4C4}",
    description: "Editable docs — documents, reports, plans, memos, briefs that people and Claude read and edit together.",
  },
  design_system: {
    slug: "23336be2-ea67-47fa-abc1-ead8c645a326",
    title: "Design System",
    icon: "Palette",
    tint: "violet",
    icon_key: "palette",
    favicon: "\u{1F3A8}",
    description: "Reusable design systems: colors, typography, spacing, tokens, and components applied across designs and slides.",
  },
};

const TYPE_BY_SLUG = new Map(Object.entries(TYPES).map(([name, type]) => [type.slug, { name, ...type }]));
const TYPE_ALIASES = new Map([
  ["design-system", "design_system"],
  ["designsystem", "design_system"],
  ["design system", "design_system"],
  ["design_systems", "design_system"],
  ["design-systems", "design_system"],
  ["design systems", "design_system"],
  ["1e573998-cfe9-4209-be31-18596f11217d", "design_system"], // staging slug
  ["pages", "docs"],
  ["doc", "docs"],
  ["e015270b-7cc2-40a9-b8eb-9fa85bd8d33d", "docs"], // staging slug
  ["18da19e7-3bf2-4717-b333-9fcd4dd08304", "design"], // staging slug
  ["5f2af361-2827-4891-afd7-5c5a0d5c7b66", "slides"], // staging slug
]);
const DEFAULT_TYPE = "design";
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const TYPE_DEFAULTS_FILE = "_type_defaults.json";
const NO_USER_DEFAULT_NOTE = "This user has chosen to have no default for this type.";

function typeOf(name) {
  return TYPES[name] ? { name, ...TYPES[name] } : { name: DEFAULT_TYPE, ...TYPES[DEFAULT_TYPE] };
}

function typeBySlug(slug, fallback = DEFAULT_TYPE) {
  const key = String(slug || "").trim().toLowerCase();
  if (TYPES[key]) return key;
  const hit = TYPE_BY_SLUG.get(key);
  if (hit) return hit.name;
  const alias = TYPE_ALIASES.get(key);
  return alias || fallback;
}

/** 短 id：官方 URL 里 22 位十六进制（uuid 去掉连字符的前 22 位）。 */
export function frameShortId(uuid) {
  return String(uuid).replace(/-/g, "").slice(0, 22);
}

/**
 * 由 uuid / 短 id（忽略连字符、唯一前缀匹配）找回 store 里真实存在的目录名。
 * 只返回 names 里的值或 null，绝不回传调用方输入；前缀命中多于 1 项时视为歧义返回 null，
 * 避免短前缀误删/误改其他作品。
 */
export function resolveId(names, value) {
  const raw = String(value || "");
  if (!raw || !/^[0-9a-f-]+$/i.test(raw)) return null;
  if (names.includes(raw)) return raw;
  const needle = raw.replace(/-/g, "").toLowerCase();
  if (needle.length < 8) return null;
  const matches = names.filter((name) => name.replace(/-/g, "").toLowerCase().startsWith(needle));
  return matches.length === 1 ? matches[0] : null;
}

/** 校验并规范相对路径：拒绝 ..、.、盘符、绝对路径、反斜杠、空段与控制字符。 */
function sanitizeRelPath(input) {
  const raw = String(input || "").replace(/^\/+/, "");
  if (!raw || /[\x00-\x1f\x7f\\]/.test(raw) || /^[a-zA-Z]:/.test(raw) || path.isAbsolute(raw)) {
    return null;
  }
  const parts = raw.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return parts.join("/");
}

function safeDiskPath(baseDir, relPath) {
  if (!baseDir) return null;
  const clean = sanitizeRelPath(relPath);
  if (!clean) return null;
  const root = path.resolve(baseDir);
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function blankBoardHtml() {
  return '<!doctype html>\n<html>\n<head><meta charset="utf-8"></head>\n<body>\n<x-dc>\n  <helmet><style>html, body { margin: 0; height: 100%; } body { background: #ffffff; }</style></helmet>\n  <section class="stage" style="width:100%;height:100vh"></section>\n</x-dc>\n</body>\n</html>\n';
}

function blankCanvas(title) {
  const board = "Artboard-1.dc.html";
  return {
    v: 3,
    attachments: {},
    boards: { [board]: { h: 600, title: "Artboard 1", w: 800, x: 0, y: 0 } },
    createdOnFiles: { at: new Date().toISOString(), v: 1 },
    designSystems: [],
    launch: {},
    notes: {},
    order: [board],
    pages: [],
    title: title || "Design",
  };
}

function blankDesignSystemJson(title) {
  return {
    v: 1,
    title: title || "Design System",
    namespace: String(title || "design-system").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "design-system",
    tokens: "project/tokens.json",
  };
}

function blankDesignSystemTokens(title) {
  return {
    name: title || "Design System",
    color: {
      themes: [
        {
          id: "light",
          name: "Light",
          tokens: {
            background: "#faf9f5",
            surface: "#ffffff",
            text: "#1f1e1d",
            accent: "#b4472e",
          },
        },
      ],
    },
  };
}

/** 从 URL、cart_<uuid> 或裸 id 里提取候选标识，再交给 resolveId 做严格校验。 */
function normalizeIdCandidate(value) {
  let raw = String(value || "").trim();
  if (!raw) return "";
  const urlMatch = raw.match(/\/(?:code\/(?:artifact|frame)|artifact)\/([0-9A-Za-z_-]{8,64})(?:[/?#]|$)/i);
  if (urlMatch) raw = urlMatch[1];
  if (raw.toLowerCase().startsWith("cart_")) raw = raw.slice(5);
  return raw;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

function mimeOf(file) {
  return MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
}

/**
 * @param {object} options
 * @param {string} options.artifactRoot  typed-artifacts 根（通常 <APPDATA>/Claude/typed-artifacts/<acct8>/<org8>）
 * @param {string} [options.frameRoot]   可选：用户自定义或录制的 frame 运行时根（<state>/frame-runtime）
 * @param {string} [options.origin]      对外 origin（默认 https://claude.ai）
 * @param {object} [options.officialAssets] 只读的 ion-dist.asar（取 frame-shell.html）
 * @param {object} [options.frameAssets]    只读的 app.asar resources/frame/（开箱即用的运行时与类型应用）
 * @param {{uuid?:string, name?:string, email?:string}} [options.localAccount] 本地身份（perm/user-resolve 用）
 * @param {(line: string) => void} [options.log]
 */
export function createArtifactService({
  artifactRoot,
  frameRoot = "",
  origin = "https://claude.ai",
  officialAssets = null,
  frameAssets = null,
  localAccount = null,
  log = () => {},
  useOfficialWorker = false,
  workerCacheDir = "",
  liveArtifactsDir = "",
}) {
  const LOCAL_ACCOUNT = {
    uuid: String(localAccount?.uuid || "00000000-0000-0000-0000-000000000000"),
    name: String(localAccount?.name || "You"),
    email: String(localAccount?.email || "you@local"),
  };

  // ── 官方 3p frame-local worker 后端 ──────────────────────────
  // 有 worker 时：类型、版本、kernel 注入、内容 API、数据库、评论全部由官方本地服务执行；
  // 本文件自己的 HTTP 门面保留管理接口与 Design System（官方 3p 安装包不含这些类型目录时）。
  let workerHost = null;
  let workerStartPromise = null;
  let workerTypes = [];
  const LIVE_ARTIFACTS_MANIFEST = liveArtifactsDir ? path.join(liveArtifactsDir, "artifacts.json") : "";

  function workerEnabled() {
    return Boolean(useOfficialWorker && frameAssets?.readAppMember && frameAssets?.listFrameMembers);
  }

  async function ensureWorker() {
    if (!workerEnabled()) return null;
    if (workerHost) {
      try { await workerStartPromise; return workerHost; } catch {}
    }
    if (!workerStartPromise || !workerHost) {
      workerStartPromise = (async () => {
        const bundle = materializeWorkerBundle({ frameAssets, cacheDir: workerCacheDir || undefined });
        if (!bundle) throw new Error("official frame worker resources unavailable");
        const types = listAvailableTypeDirs(bundle.typesDir);
        if (!types.length) throw new Error("official frame worker types unavailable");
        workerTypes = types;
        const host = createFrameWorkerHost({
          workerScript: bundle.workerScript,
          wasmFile: bundle.wasmFile,
          dataRoot: artifactRoot,
          shellDir: bundle.shellDir,
          runtimeDir: bundle.runtimeDir,
          types,
          account: LOCAL_ACCOUNT.uuid,
          organization: localAccount?.orgUuid || "00000000-0000-0000-0000-000000000000",
          person: LOCAL_ACCOUNT.uuid,
          shellOrigin: origin,
          viewerOrigin: origin,
          contentHostSuffix: ".claudeusercontent.com",
          log,
        });
        host.onEvent((ev) => {
          if (ev.kind === "changed") {
            for (const item of ev.acts || []) {
              if (item?.uuid) syncLiveArtifactMirror(item.uuid).catch(() => {});
            }
          }
        });
        await host.start();
        workerHost = host;
        // 扫描已有作品：ClaudeMom 旧格式与官方格式兼容；官方作品首次也同步 Live 镜像供原生窗口打开。
        try {
          const rows = await host.list();
          for (const row of rows) {
            if (row?.uuid) syncLiveArtifactMirror(row.uuid).catch(() => {});
          }
        } catch {}
        return host;
      })().catch((error) => {
        log(`[artifacts] official worker unavailable, falling back to node store: ${error?.message || error}`);
        workerHost = null;
        workerStartPromise = null;
        return null;
      });
    }
    return workerStartPromise;
  }

  function isWorkerType(name) {
    if (!workerTypes.length) return true;
    return workerTypes.some((t) => t.key === name);
  }

  /** 把作品的文本 HTML 内容镜像为官方 Live Artifact 目录，桌面主进程原生抽屉 / cowork-artifact://local 可直接打开。 */
  async function syncLiveArtifactMirror(id) {
    if (!LIVE_ARTIFACTS_MANIFEST || !liveArtifactsDir) return;
    try {
      const meta = metaOf(id);
      if (!meta || !meta.type) return;
      const html = buildStandalonePreviewHtml(id);
      if (!html) return;
      const liveId = `cm_${id.replace(/-/g, "").slice(0, 20)}`;
      const folder = path.join(liveArtifactsDir, liveId);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "index.html"), html);
      const now = Date.now();
      const versions = (() => {
        const { versions } = versionsOf(id);
        const v1 = versions[0] ? Date.parse(versions[0].createdAt) || now : now;
        return versions.length > 1 ? [v1] : [];
      })();
      let list = [];
      try { list = JSON.parse(fs.readFileSync(LIVE_ARTIFACTS_MANIFEST, "utf8")); } catch {}
      if (!Array.isArray(list)) list = [];
      const prev = list.find((x) => x && x.id === liveId);
      const rec = {
        id: liveId,
        name: meta.title || "Artifact",
        createdAt: prev?.createdAt || now,
        updatedAt: now,
        isStarred: meta.starred === true,
        ...(meta.description || (prev?.description ? { description: meta.description || prev.description } : {})),
        ...(versions.length ? { versions } : {}),
      };
      const idx = list.findIndex((x) => x && x.id === liveId);
      if (idx >= 0) list[idx] = { ...list[idx], ...rec };
      else list.push(rec);
      fs.mkdirSync(path.dirname(LIVE_ARTIFACTS_MANIFEST), { recursive: true });
      fs.writeFileSync(LIVE_ARTIFACTS_MANIFEST, JSON.stringify(list));
    } catch (error) {
      log(`[artifacts] live mirror failed: ${error?.message || error}`);
    }
  }

  /** 给官方 typed 类型提供一个完整的、可直接运行的 HTML 预览（用于镜像到原生窗口 / 列表预览）。 */
  function buildStandalonePreviewHtml(id) {
    const meta = metaOf(id);
    const typeName = normalizedTypeName(meta);
    const title = escapeHtml(meta.title || typeOf(typeName).title);
    // 纯 HTML 页面直接原样返回 index.html / project/index.html
    const direct = readFileOf(id, "index.html") || readFileOf(id, "project/index.html");
    const icon = typeOf(typeName).favicon;
    const summary = typeName === "slides"
      ? buildDeckSummary(id)
      : typeName === "design"
        ? buildDesignSummary(id)
        : "";
    const filesHtml = direct ? direct.toString("utf8") : `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>
:root { color-scheme: light; }
body { font-family: "Inter", "Segoe UI", system-ui, sans-serif; margin: 0; padding: 32px; background: #faf9f5; color: #1f1e1b; }
.card { max-width: 1100px; margin: 0 auto; background: #fff; border: 1px solid #e6e3dc; border-radius: 14px; padding: 28px; box-shadow: 0 2px 12px rgba(0,0,0,.04); }
h1 { margin: 0 0 6px; font-size: 24px; }
.sub { color: #6b6860; font-size: 13px; margin-bottom: 20px; }
pre { background: #f6f5f1; border-radius: 8px; padding: 14px; overflow: auto; font-size: 12px; }
</style></head><body><div class="card"><h1>${icon} ${title}</h1><div class="sub">${escapeHtml(typeOf(typeName).title)} · Local artifact</div>${summary || '<p>在 Claude 桌面端内打开以使用完整交互编辑器（支持直接编辑、评论与数据库）。</p>'}</div></body></html>`;
    // Live Artifact 沙箱禁止 connect-src 且只允许白名单 CDN：移除外部 <link>/<script src="http..."> 避免报错，但保留内联脚本。
    return String(filesHtml);
  }

  function buildDeckSummary(id) {
    const deckRaw = readFileOf(id, "project/deck.json");
    let deck = null;
    try { deck = deckRaw ? JSON.parse(deckRaw.toString("utf8")) : null; } catch {}
    if (!deck) return "";
    const slides = Array.isArray(deck.slides) ? deck.slides : [];
    const items = slides.map((s, i) => {
      const t = typeof s?.title === "string" ? s.title : (typeof s?.heading === "string" ? s.heading : `Slide ${i + 1}`);
      const f = s?.file || s?.html || "";
      return `<li style="margin:8px 0;padding:10px 14px;border:1px solid #eee;border-radius:8px"><b>${i + 1}. ${escapeHtml(t)}</b>${f ? `<div style="color:#888;font-size:12px;margin-top:4px">${escapeHtml(String(f))}</div>` : ""}</li>`;
    }).join("");
    return `<p>共 ${slides.length} 页幻灯片。打开在线查看器可逐页播放与编辑。</p><ol style="padding:0;list-style:none">${items}</ol>`;
  }

  function buildDesignSummary(id) {
    const raw = readFileOf(id, "project/canvas.json");
    if (!raw) return "";
    const text = raw.toString("utf8");
    if (text.length < 120000) return `<pre>${escapeHtml(text)}</pre>`;
    return `<pre>${escapeHtml(text.slice(0, 20000))}…</pre>`;
  }

  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }

  /** 读取 worker api 响应的 JSON 文本（兼容 Uint8Array body）。 */
  function responseBodyText(r) {
    if (!r || r.body === undefined || r.body === null) return "";
    if (typeof r.body === "string") return r.body;
    return Buffer.from(r.body).toString("utf8");
  }

  function writeWorkerResponse(res, method, r, extraHeaders = {}) {
    const status = Number(r?.status) || 500;
    const headers = { "cache-control": "no-store", ...extraHeaders };
    for (const [k, v] of r?.headers || []) {
      const lower = String(k).toLowerCase();
      if (["content-length", "connection", "transfer-encoding", "origin-agent-cluster"].includes(lower)) continue;
      if (lower === "content-type" && !v) continue;
      headers[lower] = v;
    }
    const body = method === "HEAD" || r?.body === undefined || r?.body === null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body);
    res.writeHead(status, headers);
    res.end(method === "HEAD" ? undefined : body);
  }

  // ── 存储 ───────────────────────────────────────────────────
  function storeRoot() {
    return artifactRoot;
  }

  function names() {
    try {
      return fs
        .readdirSync(artifactRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^[0-9a-f-]+$/i.test(entry.name))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  function dirOf(id) {
    return path.join(artifactRoot, id);
  }

  function metaOf(id) {
    return readJson(path.join(dirOf(id), "desktop.json"), {});
  }

  function versionsOf(pathOrId) {
    const doc = readJson(path.isAbsolute(pathOrId) ? pathOrId : path.join(dirOf(pathOrId), "artifact.json"), {});
    return { doc, versions: Array.isArray(doc.versions) ? doc.versions : [] };
  }

  function blobPath(id, hash) {
    return path.join(dirOf(id), "blobs", hash);
  }

  function readBlob(id, entry) {
    try {
      return fs.readFileSync(blobPath(id, entry[1]));
    } catch {
      return null;
    }
  }

  /** 一个作品的最新版本 */
  function latestOf(id) {
    const { doc, versions } = versionsOf(id);
    return { doc, versions, latest: versions[versions.length - 1] || null, first: versions[0] || null };
  }

  /** 官方 GET /api/frame/artifacts 的行形状。starred/last_viewed_at 持久化在 desktop.json。 */
  function rowOf(id) {
    try {
      const meta = metaOf(id);
      const { versions, latest, first } = latestOf(id);
      const type = typeOf(meta.type);
      const createdAt = first?.createdAt || null;
      const updatedAt = latest?.createdAt || createdAt;
      const title = meta.title || type.title;
      const slugSource = String(meta.slug || title || id).toLowerCase();
      const slug = slugSource.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || id;
      const hasFiles = Array.isArray(latest?.files) && latest.files.length > 0;
      return {
        id,
        uuid: id,
        slug,
        kind: "page",
        rel: "mine",
        owner_account: null,
        role: null,
        label: null,
        description: type.description,
        icon: type.icon,
        tint: type.tint,
        type_slug: type.slug,
        type_title: type.title,
        typeSlug: type.slug,
        created_at: createdAt,
        updated_at: updatedAt,
        createdAt,
        updatedAt,
        thumbnail_url: null,
        thumbnail_dark_url: null,
        thumbnail_dark_urls: false,
        source: "chat",
        audience: "owner",
        starred: meta.starred === true,
        soft_deleted: false,
        empty: !hasFiles,
        renamable: true,
        removable: true,
        duplicable: true,
        duplicate_available: true,
        duplicate_notice: null,
        duplicate_disabled_reason: null,
        duplicate_disabled_type_title: null,
        view_count: 0,
        public_view_count: 0,
        last_edit: null,
        artifact_labels: [],
        artifact_label_defs: [],
        outside_organization: false,
        title,
        favicon: type.favicon,
        icon_key: type.icon_key,
        open_url: `${origin}/code/artifact/${id}`,
        short_id: frameShortId(id),
        last_viewed_at: meta.last_viewed_at || updatedAt,
        sort_time: meta.last_viewed_at || updatedAt,
        versionCount: versions.length,
        hasFiles,
        can: ["move"],
      };
    } catch {
      return null;
    }
  }

  function listArtifacts() {
    const rows = names().map(rowOf).filter(Boolean);
    rows.sort((a, b) => String(b.sort_time || "").localeCompare(String(a.sort_time || "")));
    return rows;
  }

  /** desktop.json 局部更新（starred / last_viewed_at 等）。 */
  function patchMeta(id, patch) {
    const dir = dirOf(id);
    if (!fs.existsSync(dir)) return null;
    const meta = { ...metaOf(id), ...patch };
    writeJson(path.join(dir, "desktop.json"), meta);
    return meta;
  }

  function setStarred(id, starred) {
    return patchMeta(id, { starred: starred === true }) !== null;
  }

  function touchViewed(id) {
    patchMeta(id, { last_viewed_at: new Date().toISOString() });
  }

  /** 复制作品目录为新 uuid（duplicate）。 */
  function duplicateArtifact(id) {
    const src = dirOf(id);
    if (!fs.existsSync(src)) return null;
    const newId = crypto.randomUUID();
    const dest = dirOf(newId);
    fs.cpSync(src, dest, { recursive: true });
    const meta = metaOf(newId);
    const type = typeOf(meta.type);
    meta.title = `${meta.title || type.title} (copy)`;
    meta.createdTitle = meta.title;
    meta.duplicatedFrom = id;
    writeJson(path.join(dest, "desktop.json"), meta);
    log(`artifact duplicated ${id} -> ${newId}`);
    return { id: newId, url: `${origin}/code/artifact/${newId}` };
  }

  /** 新建一个空作品，返回 uuid（同步基础版；worker 模式用 createArtifactAsync 获得官方内核初始化）。 */
  function createArtifact(typeSlug, title = "") {
    const type = typeBySlug(typeSlug);
    const id = crypto.randomUUID();
    const dir = dirOf(id);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, "desktop.json"), {
      format: 1,
      type,
      title: String(title || typeOf(type).title),
      createdTitle: String(title || typeOf(type).title),
      createdBySessionId: "",
    });
    writeJson(path.join(dir, "artifact.json"), {
      format: 1,
      versions: [{ ver: "v1", createdAt: new Date().toISOString(), entry: "publish", files: [] }],
    });
    log(`artifact created ${id} type=${type}`);
    return { id, url: `${origin}/code/artifact/${id}` };
  }

  /** worker 模式下通过官方 create_from_type 建实例（加载类型 release + v1 快照），并套用 title。 */
  async function createArtifactAsync(typeSlug, title = "", sessionId = "local_chat") {
    const type = typeBySlug(typeSlug);
    const host = await ensureWorker();
    if (host && isWorkerType(type)) {
      const typeSlugUuid = typeOf(type).slug;
      const r = await host.tool("create_from_type", {
        slug: typeSlugUuid,
        ...(title ? { title: String(title) } : {}),
      }, { sessionId });
      if (r?.result?.created) {
        const id = r.result.created;
        const meta = metaOf(id);
        meta.engine = "frame-worker";
        if (title) meta.title = String(title);
        writeJson(path.join(dirOf(id), "desktop.json"), meta);
        log(`[artifacts] worker created ${id} type=${type}`);
        return { id, url: `${origin}/code/artifact/${id}` };
      }
      log(`[artifacts] worker create_from_type failed for ${type}: ${r?.error?.message || "unknown"}; using node store`);
    }
    return createArtifact(typeSlug, title);
  }

  /** 追加一个版本（同步；worker 模式请用 publishVersionAsync）。 */
  function publishVersion(id, files = [], { title, remove = [] } = {}) {
    const dir = dirOf(id);
    if (!fs.existsSync(dir)) throw new Error(`artifact not found: ${id}`);
    const meta = metaOf(id);
    if (title) {
      meta.title = String(title);
      writeJson(path.join(dir, "desktop.json"), meta);
    }
    fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });
    const existingNames = names();
    const entries = [];
    for (const file of files) {
      if (!file || typeof file !== "object") continue;
      const fromRef = file.from_slug || file.artifact || "";
      const fromPathRaw = file.from_path || "";
      if (fromRef && fromPathRaw) {
        const srcId = resolveId(existingNames, normalizeIdCandidate(fromRef));
        const cleanFrom = sanitizeRelPath(fromPathRaw);
        const destPath = sanitizeRelPath(file.path || file.as || file.name || cleanFrom || "");
        if (!srcId || !cleanFrom || !destPath) continue;
        const copied = readFileOf(srcId, cleanFrom);
        if (!copied) continue;
        const hash = sha256(copied);
        fs.writeFileSync(blobPath(id, hash), copied);
        entries.push([destPath, hash, file.content_type || file.contentType || mimeOf(destPath)]);
        continue;
      }
      const diskCandidate = file.file_path || (file.as && file.path && path.isAbsolute(String(file.path)) ? file.path : "");
      const filePath = sanitizeRelPath(file.as || (!diskCandidate ? (file.path || file.name) : file.name) || "");
      if (!filePath) continue;
      let buffer;
      if (diskCandidate && fs.existsSync(diskCandidate) && fs.statSync(diskCandidate).isFile()) {
        buffer = fs.readFileSync(diskCandidate);
      } else {
        const raw = String(file.content ?? file.text ?? "");
        buffer = file.encoding === "base64" ? Buffer.from(raw, "base64") : Buffer.from(raw, "utf8");
      }
      const hash = sha256(buffer);
      fs.writeFileSync(blobPath(id, hash), buffer);
      entries.push([filePath, hash, file.content_type || file.contentType || mimeOf(filePath)]);
    }
    const { doc, versions } = versionsOf(id);
    const removed = new Set(remove.map(String));
    const previousFiles = (versions[versions.length - 1]?.files || []).filter((entry) => !removed.has(String(entry[0])));
    const merged = new Map(previousFiles.map((entry) => [entry[0], entry]));
    for (const entry of entries) merged.set(entry[0], entry);
    const ver = `v${versions.length + 1}`;
    versions.push({ ver, createdAt: new Date().toISOString(), entry: "publish", files: [...merged.values()] });
    doc.versions = versions;
    writeJson(path.join(dir, "artifact.json"), doc);
    log(`artifact publish ${id} ${ver} files=${entries.length}`);
    return { id, ver, url: `${origin}/code/artifact/${id}`, files: entries.length };
  }

  /** 异步发布：worker 模式下通过官方 self 发布接口写入（自动生成原生 blob / 版本 / 类型 overlay）。 */
  async function publishVersionAsync(id, files = [], { title, remove = [], sessionId = "local_chat" } = {}) {
    const host = await ensureWorker();
    if (!host) return publishVersion(id, files, { title, remove });
    const meta = metaOf(id);
    if (!meta || !meta.type) throw new Error(`artifact not found: ${id}`);
    const typeName = normalizedTypeName(meta);

    // 解析输入（支持 content 内联、base64、或磁盘绝对路径 path 指向本地文件 —— 但注意避免把 served path 当成本地磁盘路径）
    const diskEntries = [];
    for (const f of Array.isArray(files) ? files : []) {
      if (!f || typeof f !== "object") continue;
      const fromRef = f.from_slug || f.artifact || "";
      const fromPathRaw = f.from_path || "";
      let servedPath = sanitizeRelPath(f.as || f.path || f.name || "");
      let bytes = null;
      let contentType = f.content_type || f.contentType || "";
      if (fromRef && fromPathRaw) {
        const srcId = resolveId(names(), normalizeIdCandidate(fromRef));
        const cleanFrom = sanitizeRelPath(fromPathRaw);
        if (!srcId || !cleanFrom) throw new Error(`cannot copy from ${fromRef}:${fromPathRaw}`);
        const copied = (await readContentFile(id, srcId, cleanFrom)) || readFileOf(srcId, cleanFrom);
        if (!copied) throw new Error(`source file not found: ${fromPathRaw}`);
        bytes = copied;
        if (!servedPath) servedPath = sanitizeRelPath(path.basename(cleanFrom));
      } else if (typeof f.content === "string" || typeof f.text === "string") {
        bytes = f.encoding === "base64" ? Buffer.from(String(f.content ?? f.text), "base64") : Buffer.from(String(f.content ?? f.text), "utf8");
      } else if (typeof f.path === "string" && path.isAbsolute(f.path) && fs.existsSync(f.path) && fs.statSync(f.path).isFile()) {
        // publish_files 风格：{ as: "project/x.html", path: "/abs/on/disk/x.html" }
        servedPath = sanitizeRelPath(f.as || path.basename(f.path));
        bytes = fs.readFileSync(f.path);
      } else if (typeof f.file_path === "string" && path.isAbsolute(f.file_path) && fs.existsSync(f.file_path)) {
        servedPath = sanitizeRelPath(f.as || path.basename(f.file_path));
        bytes = fs.readFileSync(f.file_path);
      }
      // 非磁盘绝对路径模式（相对 path 或 content）下，对提供的原始路径做严格 sanitize 校验，拒绝穿越。
      const rawProvidedPath = f.as || f.path || f.name;
      if (rawProvidedPath && !(typeof f.path === "string" && path.isAbsolute(f.path) && typeof f.content !== "string") && !f.file_path) {
        if (!sanitizeRelPath(String(rawProvidedPath))) throw new Error(`invalid artifact file path: ${rawProvidedPath}`);
      }
      if (!servedPath || !bytes) throw new Error(`invalid publish file entry: ${JSON.stringify({ path: f.path, as: f.as })}`);
      if (!contentType) contentType = mimeOf(servedPath);
      diskEntries.push({ servedPath, bytes, contentType });
    }

    // 只有官方 worker 支持的类型（design / slides）才走 worker 发布管线；普通 HTML / Docs 走本地版本存储 + 直出 HTML。
    if (!isWorkerType(typeName)) {
      const r = publishVersion(id, files, { title, remove });
      syncLiveArtifactMirror(id).catch(() => {});
      return r;
    }

    // 走官方 tool("publish_files")（模型语义，带 base_version 并发保护、类型文件保护、标题派生、通知事件）
    const resolvedFiles = [];
    for (const item of diskEntries) {
      // 官方 worker 的 publish_files 要求 files 参数中每项对应外部字节表 `{ as, bytes }`（Uint8Array）。
      resolvedFiles.push({ as: item.servedPath, bytes: new Uint8Array(item.bytes) });
    }
    const args = {
      slug: id,
      mode: "patch",
      files: diskEntries.map((d) => ({ as: d.servedPath, path: d.servedPath })),
    };
    if (Array.isArray(remove) && remove.length) args.remove = remove.map(String);
    if (title) args.title = String(title);
    const { latest } = latestOf(id);
    const baseVer = latest?.ver || "v1";
    // base_version 末尾加 "!" 表示强制以当前版本为基础合并（模型语义），非强制则传原 baseVer 享受 patch 合并。
    args.base_version = baseVer;
    const r = await host.toolWithFiles("publish_files", args, resolvedFiles, { sessionId, reach: "all" });
    if (r?.error) throw new Error(r.error.message || "publish_files failed");
    syncLiveArtifactMirror(id).catch(() => {});
    const { latest: after } = latestOf(id);
    return { id, slug: id, ver: after?.ver || baseVer, version: after?.ver || baseVer, url: `${origin}/code/artifact/${id}`, files: diskEntries.length };
  }

  /** 读取某个路径的文件内容：worker 模式下内容在最新版本或类型自带文件中。 */
  async function readContentFile(id, srcId, cleanPath) {
    const targetId = srcId || id;
    const host = await ensureWorker();
    if (host) {
      const meta = metaOf(targetId);
      if (meta && isWorkerType(normalizedTypeName(meta))) {
        try {
          const bootR = await host.api({ uuid: targetId, method: "GET", url: `/api/frame/${targetId}` });
          const boot = bootR.status === 200 ? JSON.parse(responseBodyText(bootR)) : null;
          const ver = boot?.ver;
          if (ver) {
            const r = await host.page({
              uuid: targetId, method: "GET",
              url: `https://${targetId}.claudeusercontent.com/_f/${encodeURIComponent(ver)}/${cleanPath}`,
              headers: [["Sec-Fetch-Dest", "script"], ["Sec-Fetch-Site", "same-origin"]], dest: "script",
            });
            if (r.status === 200 && r.body) return Buffer.from(r.body);
          }
        } catch {}
      }
    }
    return readFileOf(targetId, cleanPath);
  }

  function deleteArtifact(id) {
    const dir = dirOf(id);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    pruneDefaultsForArtifact(id);
    return true;
  }

  function readFileOf(id, filePath) {
    const { latest } = latestOf(id);
    const entry = (latest?.files || []).find((item) => item[0] === filePath);
    return entry ? readBlob(id, entry) : null;
  }

  // ── 类型默认项与置顶（Design System 等）────────────────────
  function typeDefaultsPath() {
    return path.join(artifactRoot, TYPE_DEFAULTS_FILE);
  }

  function readTypeDefaultsState() {
    const raw = readJson(typeDefaultsPath(), null);
    const orgDefaults = raw && typeof raw.orgDefaults === "object" && raw.orgDefaults ? { ...raw.orgDefaults } : {};
    const userDefaults = raw && typeof raw.userDefaults === "object" && raw.userDefaults ? { ...raw.userDefaults } : {};
    const pins = raw && typeof raw.pins === "object" && raw.pins ? { ...raw.pins } : {};
    return { orgDefaults, userDefaults, pins };
  }

  function writeTypeDefaultsState(state) {
    writeJson(typeDefaultsPath(), state);
  }

  function pruneDefaultsForArtifact(artifactId) {
    const target = String(artifactId || "").toLowerCase();
    if (!target) return;
    const state = readTypeDefaultsState();
    let dirty = false;
    for (const [slug, rec] of Object.entries(state.orgDefaults)) {
      if (String(rec?.artifactSlug || "").toLowerCase() === target) {
        delete state.orgDefaults[slug];
        dirty = true;
      }
    }
    for (const [slug, rec] of Object.entries(state.userDefaults)) {
      if (String(rec?.artifactSlug || "").toLowerCase() === target) {
        delete state.userDefaults[slug];
        dirty = true;
      }
    }
    for (const [slug, list] of Object.entries(state.pins)) {
      if (!Array.isArray(list)) continue;
      const next = list.filter((rec) => String(rec?.artifactSlug || "").toLowerCase() !== target);
      if (next.length !== list.length) {
        if (next.length) state.pins[slug] = next;
        else delete state.pins[slug];
        dirty = true;
      }
    }
    if (dirty) writeTypeDefaultsState(state);
  }

  function typeDefaultRecord(typeName, artifactId, updatedAt, { stale = false } = {}) {
    const type = typeOf(typeName);
    const row = rowOf(artifactId);
    if (!row) return null;
    return {
      type: { slug: type.slug, title: type.title },
      artifact: {
        slug: row.id,
        tagged_id: `cart_${row.id}`,
        title: row.title,
        read_mode: "org",
        owner: { kind: "account", account_uuid: LOCAL_ACCOUNT.uuid },
      },
      updated_at: updatedAt || row.updated_at || new Date().toISOString(),
      ...(stale ? { stale: true } : {}),
    };
  }

  /** GET /api/frame/types/defaults 的响应形状（见前端 c81a56751 解析器）。 */
  function getTypeDefaults() {
    const state = readTypeDefaultsState();
    const existing = names();
    const defaults = [];
    const pins = [];
    for (const [typeSlug, rec] of Object.entries(state.orgDefaults)) {
      const typeName = typeBySlug(typeSlug, null);
      const id = typeName ? resolveId(existing, normalizeIdCandidate(rec?.artifactSlug)) : null;
      if (!typeName || !id) continue;
      const item = typeDefaultRecord(typeName, id, rec?.updatedAt);
      if (item) defaults.push(item);
    }
    for (const [typeSlug, list] of Object.entries(state.pins)) {
      const typeName = typeBySlug(typeSlug, null);
      if (!typeName || !Array.isArray(list)) continue;
      for (const rec of list) {
        const id = resolveId(existing, normalizeIdCandidate(rec?.artifactSlug));
        if (!id) continue;
        const item = typeDefaultRecord(typeName, id, rec?.updatedAt, { stale: false });
        if (item) pins.push(item);
      }
    }
    return {
      defaults,
      pins,
      can_set: true,
      types: Object.values(TYPES).map((type) => ({ slug: type.slug, title: type.title })),
    };
  }

  function setOrgDefault(typeSlugOrName, artifactSlug) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) return { ok: false, status: 404, reason: "type_not_found" };
    const id = resolveId(names(), normalizeIdCandidate(artifactSlug));
    if (!id) return { ok: false, status: 404, reason: "artifact_not_found" };
    const meta = metaOf(id);
    if (normalizedTypeName(meta) !== typeName) return { ok: false, status: 422, reason: "type_mismatch" };
    const typeSlug = typeOf(typeName).slug;
    const nowIso = new Date().toISOString();
    const state = readTypeDefaultsState();
    state.orgDefaults[typeSlug] = { artifactSlug: id, updatedAt: nowIso };
    const existingPins = Array.isArray(state.pins[typeSlug]) ? state.pins[typeSlug] : [];
    if (!existingPins.some((entry) => entry.artifactSlug === id)) {
      state.pins[typeSlug] = [...existingPins, { artifactSlug: id, updatedAt: nowIso }];
    }
    writeTypeDefaultsState(state);
    return { ok: true, default: id };
  }

  function clearOrgDefault(typeSlugOrName, artifactSlug = "") {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) return { ok: false, status: 404, default_cleared: false };
    const typeSlug = typeOf(typeName).slug;
    const state = readTypeDefaultsState();
    const current = state.orgDefaults[typeSlug];
    if (!current) return { ok: true, default_cleared: false };
    if (artifactSlug) {
      const targetId = resolveId(names(), normalizeIdCandidate(artifactSlug)) || normalizeIdCandidate(artifactSlug);
      if (String(current.artifactSlug).toLowerCase() !== String(targetId).toLowerCase()) {
        return { ok: true, default_cleared: false };
      }
    }
    delete state.orgDefaults[typeSlug];
    writeTypeDefaultsState(state);
    return { ok: true, default_cleared: true };
  }

  function setUserDefault(typeSlugOrName, artifactSlugOrNone) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) return { ok: false, status: 404, reason: "type_not_found" };
    const typeSlug = typeOf(typeName).slug;
    const state = readTypeDefaultsState();
    if (artifactSlugOrNone === null || artifactSlugOrNone === undefined || artifactSlugOrNone === "") {
      delete state.userDefaults[typeSlug];
      writeTypeDefaultsState(state);
      return { ok: true, default: null };
    }
    if (String(artifactSlugOrNone).trim().toLowerCase() === "none") {
      state.userDefaults[typeSlug] = { artifactSlug: "none", updatedAt: new Date().toISOString() };
      writeTypeDefaultsState(state);
      return { ok: true, default: "none" };
    }
    const id = resolveId(names(), normalizeIdCandidate(artifactSlugOrNone));
    if (!id) return { ok: false, status: 404, reason: "artifact_not_found" };
    const meta = metaOf(id);
    if (normalizedTypeName(meta) !== typeName) return { ok: false, status: 422, reason: "type_mismatch" };
    state.userDefaults[typeSlug] = { artifactSlug: id, updatedAt: new Date().toISOString() };
    writeTypeDefaultsState(state);
    return { ok: true, default: id };
  }

  function setPin(typeSlugOrName, artifactSlug) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) return { ok: false, status: 404, reason: "type_not_found" };
    const id = resolveId(names(), normalizeIdCandidate(artifactSlug));
    if (!id) return { ok: false, status: 404, reason: "artifact_not_found" };
    const typeSlug = typeOf(typeName).slug;
    const state = readTypeDefaultsState();
    const list = Array.isArray(state.pins[typeSlug]) ? state.pins[typeSlug] : [];
    if (!list.some((entry) => entry.artifactSlug === id)) {
      state.pins[typeSlug] = [...list, { artifactSlug: id, updatedAt: new Date().toISOString() }];
      writeTypeDefaultsState(state);
    }
    return { ok: true };
  }

  function removePin(typeSlugOrName, artifactSlug) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) return { ok: false, status: 404, pin_removed: false, default_cleared: false };
    const typeSlug = typeOf(typeName).slug;
    const targetId = resolveId(names(), normalizeIdCandidate(artifactSlug)) || normalizeIdCandidate(artifactSlug);
    const state = readTypeDefaultsState();
    const list = Array.isArray(state.pins[typeSlug]) ? state.pins[typeSlug] : [];
    const next = list.filter((entry) => String(entry.artifactSlug).toLowerCase() !== String(targetId).toLowerCase());
    const pinRemoved = next.length !== list.length;
    if (next.length) state.pins[typeSlug] = next;
    else delete state.pins[typeSlug];
    let defaultCleared = false;
    if (state.orgDefaults[typeSlug] && String(state.orgDefaults[typeSlug].artifactSlug).toLowerCase() === String(targetId).toLowerCase()) {
      delete state.orgDefaults[typeSlug];
      defaultCleared = true;
    }
    if (pinRemoved || defaultCleared) writeTypeDefaultsState(state);
    return { ok: true, pin_removed: pinRemoved, default_cleared: defaultCleared };
  }

  /** 某类型的全部实例及默认项/置顶状态（用于底部设计系统选择器与 list_design_systems）。 */
  function listTypeInstances(typeSlugOrName, { limit = 200, search = "" } = {}) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) {
      return { instances: [], default: null, org_default: null, user_default: null, defaults: null, pins: [], user_declined_default: false };
    }
    const type = typeOf(typeName);
    const state = readTypeDefaultsState();
    const existing = names();
    const orgDefaultRaw = state.orgDefaults[type.slug]?.artifactSlug || null;
    const orgDefaultId = orgDefaultRaw ? resolveId(existing, normalizeIdCandidate(orgDefaultRaw)) : null;
    const userDefaultRaw = state.userDefaults[type.slug]?.artifactSlug || null;
    const userDeclined = userDefaultRaw === "none";
    const userDefaultId = userDefaultRaw && !userDeclined ? resolveId(existing, normalizeIdCandidate(userDefaultRaw)) : null;
    const pinSet = new Set(
      (Array.isArray(state.pins[type.slug]) ? state.pins[type.slug] : [])
        .map((entry) => resolveId(existing, normalizeIdCandidate(entry?.artifactSlug)))
        .filter(Boolean),
    );
    const effectiveDefaultId = userDefaultId || (!userDeclined ? orgDefaultId : null);
    const needle = String(search || "").trim().toLowerCase();
    let rows = listArtifacts().filter((row) => row.type_slug.toLowerCase() === type.slug.toLowerCase());
    if (needle) rows = rows.filter((row) => String(row.title || "").toLowerCase().includes(needle));
    const instances = rows.map((row) => ({
      ...row,
      slug: row.id,
      name: row.title,
      url: row.open_url,
      owner: { kind: "account", account_uuid: LOCAL_ACCOUNT.uuid, email_address: LOCAL_ACCOUNT.email },
      read_mode: "org",
      is_default: row.id === effectiveDefaultId,
      is_org_default: row.id === orgDefaultId,
      is_user_default: row.id === userDefaultId,
      is_org_default_off: row.id === orgDefaultId && userDeclined,
      pinned: pinSet.has(row.id),
    }));
    instances.sort(
      (a, b) =>
        Number(b.is_default) - Number(a.is_default) ||
        Number(b.is_org_default) - Number(a.is_org_default) ||
        Number(b.pinned) - Number(a.pinned) ||
        String(b.sort_time || "").localeCompare(String(a.sort_time || "")),
    );
    const capped = instances.slice(0, Math.min(Math.max(Number(limit) || 200, 1), 500));
    return {
      instances: capped,
      default: effectiveDefaultId,
      org_default: orgDefaultId,
      user_default: userDefaultId,
      defaults: { org: orgDefaultId, user: userDefaultId },
      pins: [...pinSet],
      user_declined_default: userDeclined,
    };
  }

  // ── 文档 / 模板 / 内置 frame 运行时 ─────────────────────────
  function normalizedTypeName(meta) {
    return typeBySlug(meta?.type, DEFAULT_TYPE);
  }

  /** 本机 app.asar 不含 design_system 前端应用时，提供自包含的设计系统预览页。 */
  function designSystemViewerHtml(id) {
    const meta = metaOf(id);
    const { latest } = latestOf(id);
    const title = escapeHtml(meta.title || "Design System");
    const files = (latest?.files || []).filter((entry) => String(entry[0]).startsWith("project/"));
    const swatches = [];
    const tokensBuf = readFileOf(id, "project/tokens.json");
    if (tokensBuf) {
      try {
        const parsed = JSON.parse(tokensBuf.toString("utf8"));
        const walk = (obj, prefix = "") => {
          if (!obj || typeof obj !== "object") return;
          for (const [k, v] of Object.entries(obj)) {
            const label = prefix ? `${prefix}.${k}` : k;
            if (typeof v === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v.trim())) {
              swatches.push({ name: label, color: v.trim() });
            } else if (v && typeof v === "object") {
              walk(v, label);
            }
          }
        };
        walk(parsed);
      } catch {}
    }
    const tokensCssBuf = readFileOf(id, "project/tokens.css");
    if (!swatches.length && tokensCssBuf) {
      const css = tokensCssBuf.toString("utf8");
      for (const m of css.matchAll(/(--[a-z0-9_-]+)\s*:\s*(#[0-9a-f]{3,8})\b/gi)) {
        swatches.push({ name: m[1], color: m[2] });
        if (swatches.length >= 24) break;
      }
    }
    const swatchHtml = swatches.length
      ? `<section class="block"><h2>Colors &amp; Tokens</h2><div class="grid">${swatches
          .slice(0, 24)
          .map(
            (s) =>
              `<div class="swatch"><span class="chip" style="background:${escapeHtml(s.color)}"></span><div class="meta"><strong>${escapeHtml(s.name)}</strong><code>${escapeHtml(s.color)}</code></div></div>`,
          )
          .join("")}</div></section>`
      : "";
    const fileListHtml = files.length
      ? `<section class="block"><h2>Files (${files.length})</h2><ul>${files
          .map((entry) => `<li><code>${escapeHtml(entry[0])}</code></li>`)
          .join("")}</ul></section>`
      : `<section class="block"><p class="muted">暂无文件。可通过对话或 Artifacts MCP 发布 <code>project/tokens.json</code>、<code>project/tokens.css</code> 或组件文件。</p></section>`;
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
:root{color-scheme:light dark}body{margin:0;padding:32px 24px;background:#faf9f5;color:#1f1e1d;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}@media(prefers-color-scheme:dark){body{background:#1c1b19;color:#f0ece4}}
main{max-width:780px;margin:0 auto}h1{font-size:22px;margin:0 0 6px}.sub{opacity:.7;margin:0 0 24px;font-size:13px}.block{margin-top:20px;padding:18px;border:1px solid rgba(128,128,128,.22);border-radius:14px;background:color-mix(in srgb,currentColor 3%,transparent)}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;opacity:.7;margin:0 0 12px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px}.swatch{display:flex;align-items:center;gap:10px;padding:8px;border-radius:10px;border:1px solid rgba(128,128,128,.18)}
.chip{width:28px;height:28px;border-radius:8px;flex:none;border:1px solid rgba(128,128,128,.25)}.meta{min-width:0;display:flex;flex-direction:column}strong{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}code{font-size:11px;opacity:.78}ul{margin:0;padding-left:18px}.muted{opacity:.72;margin:0}
</style></head><body><main><h1>${title}</h1><p class="sub">Local Design System · <code>${escapeHtml(id)}</code></p>${swatchHtml}${fileListHtml}</main></body></html>`;
  }

  function templateFor(typeName) {
    const file = safeDiskPath(frameRoot, `templates/${typeName}.json`);
    return file ? readJson(file, null) : null;
  }

  function runtimeVersion(typeName) {
    const doc = templateFor(typeName);
    if (doc?.ver) return doc.ver;
    if (frameAssets?.readTypeManifest?.(typeName)) return `local-${typeName}`;
    if (typeName === "design_system") return "local-design_system";
    return "v1";
  }

  function latestContract() {
    const fromAsar = frameAssets?.readLatestContract?.();
    if (fromAsar) return fromAsar;
    return { contract: null, version: null };
  }

  function frameManifest(ver, id) {
    const diskFile = safeDiskPath(frameRoot, `runtime/${ver}/_files.json`);
    let manifest = diskFile ? readJson(diskFile, null) : null;
    const meta = metaOf(id);
    const typeName = normalizedTypeName(meta);
    if (!manifest || typeof manifest !== "object") {
      const asarFiles = frameAssets?.listTypeFiles?.(typeName) || [];
      if (asarFiles.length) {
        manifest = { files: {} };
        for (const f of asarFiles) {
          manifest.files[f.path] = {
            size: f.size,
            contentType: f.contentType,
          };
        }
      } else if (typeName === "design_system") {
        const viewerBuf = Buffer.from(designSystemViewerHtml(id), "utf8");
        manifest = {
          files: {
            "index.html": { sha256: sha256(viewerBuf), size: viewerBuf.length, contentType: "text/html; charset=utf-8" },
          },
        };
      } else {
        return null;
      }
    }
    if (!manifest.files || typeof manifest.files !== "object") manifest.files = {};
    for (const key of Object.keys(manifest.files)) {
      if (key.startsWith("project/")) delete manifest.files[key];
    }
    const { latest } = latestOf(id);
    const project = ((latest?.files) || []).filter((entry) => String(entry[0]).startsWith("project/"));
    for (const entry of project) {
      const buffer = readBlob(id, entry);
      const size = buffer ? buffer.length : 0;
      manifest.files[entry[0]] = {
        sha256: buffer ? sha256(buffer) : "",
        size,
        contentType: entry[2] || mimeOf(entry[0]),
      };
    }
    // 空白 design：提供最小画布，避免查看器白屏。
    if (!project.length && (!meta.type || meta.type === "design")) {
      for (const [name, buffer] of [
        ["project/canvas.json", Buffer.from(JSON.stringify(blankCanvas(meta.title)), "utf8")],
        ["project/Artboard-1.dc.html", Buffer.from(blankBoardHtml(), "utf8")],
      ]) {
        manifest.files[name] = {
          sha256: sha256(buffer),
          size: buffer.length,
          contentType: name.endsWith(".json") ? "application/json" : "text/html",
        };
      }
    }
    // 空白 design_system：提供最小 tokens/metadata 文件。
    if (!project.length && typeName === "design_system") {
      for (const [name, buffer] of [
        ["project/design-system.json", Buffer.from(JSON.stringify(blankDesignSystemJson(meta.title)), "utf8")],
        ["project/tokens.json", Buffer.from(JSON.stringify(blankDesignSystemTokens(meta.title)), "utf8")],
      ]) {
        manifest.files[name] = {
          sha256: sha256(buffer),
          size: buffer.length,
          contentType: "application/json",
        };
      }
    }
    return manifest;
  }

  /** 作品文档：优先模板覆写，缺省从本机 app.asar 类型清单装配，保证无录制文件也可直接运行。 */
  function frameDocument(id) {
    const meta = metaOf(id);
    const typeName = normalizedTypeName(meta);
    const type = typeOf(typeName);
    const template = templateFor(typeName);
    const asarManifest = frameAssets?.readTypeManifest?.(typeName) || null;
    const asarBaseFiles = (frameAssets?.listTypeFiles?.(typeName) || []).map((f) => ({
      path: f.path,
      size: f.size,
      contentType: f.contentType,
    }));
    const fallbackFiles =
      !template && !asarBaseFiles.length && typeName === "design_system"
        ? [{ path: "index.html", size: Buffer.byteLength(designSystemViewerHtml(id), "utf8"), contentType: "text/html; charset=utf-8" }]
        : asarBaseFiles;
    const baseFiles = template?.files ? [...template.files] : fallbackFiles;
    const doc = template
      ? { ...template }
      : {
          kind: "authed",
          ver: runtimeVersion(typeName),
          typeInstance: true,
          contract: asarManifest?.contract || latestContract().version || "0.2.47",
          capabilities: asarManifest?.capabilities || {},
          perm: { role: "owner" },
          files: baseFiles,
        };
    const { latest, first } = latestOf(id);
    const projectFiles = ((latest?.files) || []).map((entry) => {
      const buffer = readBlob(id, entry);
      return {
        path: entry[0],
        size: buffer ? buffer.length : 0,
        contentType: entry[2] || mimeOf(entry[0]),
        sha256: buffer ? sha256(buffer) : "",
      };
    });
    if (!doc.kind) doc.kind = "authed";
    // ver 必须是当前作品的真实最新版本（shell 用它拼 /_f/<ver>/），仅在作品无版本时回退类型 runtimeVersion。
    doc.ver = meta.engine === "frame-worker" ? (latest?.ver || runtimeVersion(typeName)) : runtimeVersion(typeName);
    doc.title = meta.title || type.title;
    doc.favicon = type.favicon;
    doc.icon = type.icon;
    doc.tint = type.tint;
    doc.typeTitle = type.title;
    doc.typeSlug = type.slug;
    doc.type = { ...(doc.type || {}), slug: type.slug };
    doc.viewerPath = `/artifact/${frameShortId(id)}`;
    doc.id = id;
    doc.files = (doc.files || []).filter((file) => !String(file.path).startsWith("project/")).concat(projectFiles);
    doc.created_at = first?.createdAt || doc.created_at || null;
    doc.updated_at = latest?.createdAt || doc.updated_at || null;
    return doc;
  }

  // ── HTTP 小工具 ─────────────────────────────────────────────
  function send(res, status, type, body, extra = {}) {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
    res.writeHead(status, {
      "content-type": type,
      "content-length": buffer.length,
      "cache-control": "no-store",
      ...extra,
    });
    res.end(buffer);
  }

  function json(res, value, status = 200) {
    send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
  }

  function sendSafeDiskFile(res, baseDir, relPath) {
    const file = safeDiskPath(baseDir, relPath);
    if (!file) return false;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return false;
      const body = fs.readFileSync(file);
      send(res, 200, mimeOf(file), body);
      return true;
    } catch {
      return false;
    }
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      };
      req.on("data", (chunk) => {
        if (size < MAX_BODY_BYTES) {
          chunks.push(chunk);
          size += chunk.length;
        }
      });
      req.on("end", finish);
      req.on("error", finish);
    });
  }

  // ── /api/frame/*：列表、类型、文档、新建、管理面 ─────────────
  const RELS = new Set(["all", "favorited", "mine", "shared", "template"]);

  function metaAccount() {
    return { uuid: LOCAL_ACCOUNT.uuid, ...LOCAL_ACCOUNT };
  }

  /** 把单个作品相关的请求转交官方 worker 的 api（返回 false 表示该路径不由 worker 处理）。 */
  async function tryWorkerApi(method, url, req, res, rawBody) {
    const host = await ensureWorker();
    if (!host) return false;
    const p = url.pathname;
    const candidates = [];
    // /api/frame/<uuid>/... 或 /api/frame/(comments|db|self|versions|...)/<uuid>...
    const directMatch = p.match(/^\/api\/frame\/(?:([a-z-]+)\/)?([0-9a-f-]{36})(?:\/(.*))?$/i);
    if (directMatch) {
      const [, group, rawUuid] = directMatch;
      if (["retitle", "favorite", "duplicate"].includes(group || "") && !rawUuid) return false;
      const id = resolveId(names(), rawUuid);
      if (id && metaOf(id).engine === "frame-worker") candidates.push(id);
    }
    const artDb = p.match(/^\/api\/frame\/(?:comments|db)\/([0-9a-f-]{36})(?:\/|$)/i);
    if (artDb) {
      const id = resolveId(names(), artDb[1]);
      if (id && metaOf(id).engine === "frame-worker") candidates.push(id);
    }
    // 管理面专用路径仍由本地 Node 路由负责，避免官方模拟器返回简化形状。
    const skipPrefixes = ["/api/frame/retitle/", "/api/frame/favorite/", "/api/frame/duplicate/", "/api/frame/versions/", "/api/frame/activity/"];
    if (skipPrefixes.some((pre) => p.startsWith(pre))) return false;
    const targetId = candidates[0];
    if (!targetId) return false;

    const headers = [];
    for (const [k, v] of Object.entries(req.headers || {})) {
      const kl = String(k).toLowerCase();
      if (["host", "connection", "content-length", "accept-encoding", "origin", "referer", "cookie"].includes(kl)) continue;
      if (Array.isArray(v)) for (const item of v) headers.push([kl, String(item)]);
      else if (v !== undefined) headers.push([kl, String(v)]);
    }
    // 让 worker 模拟器认为请求来自宿主同源 shell（asShell 也会覆写 Origin）
    const target = `${p}${url.search || ""}`;
    const r = await host.api({ uuid: targetId, method, url: target, headers, body: rawBody?.length ? rawBody.toString("utf8") : undefined });
    writeWorkerResponse(res, method, r);
    return true;
  }

  function fallbackBootOrApi(method, url, req, res, raw, { isBoot, isSelf }) {
    const p = url.pathname;
    const m = p.match(/^\/api\/frame\/(?:self\/)?([0-9a-f-]{36})$/i);
    const id = m ? resolveId(names(), m[1]) : null;
    if (isBoot && id) { touchViewed(id); json(res, frameDocument(id)); return; }
    if (isSelf) {
      try {
        const parsed = JSON.parse(raw.toString("utf8"));
        if (parsed && typeof parsed === "object") {
          delete parsed.baseVersion;
          delete parsed.token;
          writeJson(path.join(dirOf(id || "_"), "state.json"), parsed);
        }
        json(res, { ok: true });
      } catch { json(res, { error: "invalid_request" }, 400); }
      return;
    }
    json(res, { comments: [], ok: true });
  }

  /** 返回 true 表示已处理（worker 透传路径异步完成，函数本身始终同步返回 true）。 */
  function handleFrameApi(method, url, req, res) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    if (!p.startsWith("/api/frame/")) return false;
    const q = url.searchParams;

    // 单作品 boot / 数据库 / 评论 / 自发布：交给官方 worker 内核回答。
    const isBoot = method === "GET" && /^\/api\/frame\/[0-9a-f-]{36}$/i.test(p);
    const isDbOrComment = /^\/api\/frame\/(db|comments)\//i.test(p) && !/\/to-claude\b/.test(p);
    const isSelf = method === "POST" && /^\/api\/frame\/self\//i.test(p);
    if ((isBoot || isDbOrComment || isSelf) && useOfficialWorker) {
      readBody(req).then(async (raw) => {
        const ok = await tryWorkerApi(method, url, req, res, raw).catch(() => false);
        if (!ok) fallbackBootOrApi(method, url, req, res, raw, { isBoot, isSelf });
      });
      return true;
    }

    if (p === "/api/frame/contract/latest") {
      json(res, latestContract());
      return true;
    }
    if (p === "/api/frame/telemetry" && method === "POST") {
      readBody(req).then(() => {
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
      });
      return true;
    }
    if (p === "/api/frame/member-org" && method === "POST") {
      readBody(req).then(() => json(res, { ok: true }));
      return true;
    }
    if (method === "GET" && p === "/api/frame/types") {
      json(res, {
        types: Object.entries(TYPES).map(([name, type]) => ({
          slug: type.slug,
          title: type.title,
          favicon: type.favicon,
          icon: type.icon,
          tint: type.tint,
          icon_key: type.icon_key,
          description: type.description,
          show_in_create_menus: true,
          name,
        })),
      });
      return true;
    }
    if (method === "GET" && p === "/api/frame/types/defaults") {
      json(res, getTypeDefaults());
      return true;
    }
    if (method === "GET" && /^\/api\/frame\/types\/[^/]+\/instances$/.test(p)) {
      const slug = decodeURIComponent(p.split("/")[4]);
      const limit = Math.min(Math.max(Number(q.get("limit")) || 200, 1), 500);
      const search = q.get("q") || "";
      json(res, listTypeInstances(slug, { limit, search }));
      return true;
    }
    if (method === "POST" && /^\/api\/frame\/types\/[^/]+\/create$/.test(p)) {
      const slug = decodeURIComponent(p.split("/")[4]);
      readBody(req).then(async (raw) => {
        let title = "";
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed.title === "string") title = parsed.title;
        } catch {}
        const typeName = typeBySlug(slug);
        const { id } = await createArtifactAsync(typeName, title, `local_blank_${crypto.randomUUID()}`);
        json(res, { slug: id, id, url: `${origin}/code/artifact/${id}`, type_slug: typeOf(typeName).slug });
      });
      return true;
    }
    if (/^\/api\/frame\/types\/[^/]+\/default\/org$/.test(p)) {
      const typeSlug = decodeURIComponent(p.split("/")[4]);
      if (method === "DELETE") {
        const result = clearOrgDefault(typeSlug, q.get("artifact") || "");
        json(res, result, result.ok ? 200 : result.status || 404);
        return true;
      }
      if (method === "PUT" || method === "POST") {
        readBody(req).then((raw) => {
          let artifactSlug = "";
          try {
            const parsed = JSON.parse(raw);
            artifactSlug = parsed?.artifact_slug || parsed?.slug || parsed?.id || "";
          } catch {}
          if (!artifactSlug) return json(res, clearOrgDefault(typeSlug));
          const result = setOrgDefault(typeSlug, artifactSlug);
          json(res, result, result.ok ? 200 : result.status || 400);
        });
        return true;
      }
      json(res, { ok: true });
      return true;
    }
    if (/^\/api\/frame\/types\/[^/]+\/default\/user$/.test(p)) {
      const typeSlug = decodeURIComponent(p.split("/")[4]);
      if (method === "DELETE") {
        const result = setUserDefault(typeSlug, null);
        json(res, { ok: result.ok, default_cleared: result.ok }, result.ok ? 200 : result.status || 404);
        return true;
      }
      if (method === "PUT" || method === "POST") {
        readBody(req).then((raw) => {
          let artifactSlug = null;
          try {
            const parsed = JSON.parse(raw);
            artifactSlug = parsed?.artifact_slug ?? parsed?.slug ?? parsed?.id ?? null;
          } catch {}
          const result = setUserDefault(typeSlug, artifactSlug);
          json(res, result, result.ok ? 200 : result.status || 400);
        });
        return true;
      }
      json(res, { ok: true });
      return true;
    }
    if (/^\/api\/frame\/types\/[^/]+\/pins\/[^/]+$/.test(p)) {
      const parts = p.split("/");
      const typeSlug = decodeURIComponent(parts[4]);
      const artifactSlug = decodeURIComponent(parts[6]);
      if (method === "DELETE") {
        const result = removePin(typeSlug, artifactSlug);
        json(res, result, result.ok ? 200 : result.status || 404);
      } else {
        const result = setPin(typeSlug, artifactSlug);
        json(res, result, result.ok ? 200 : result.status || 404);
      }
      return true;
    }
    if (method === "GET" && p === "/api/frame/invites/org/enabled") {
      json(res, { enabled: true, stop_leaves_folder: false });
      return true;
    }
    if (method === "GET" && p === "/api/frame/folders") {
      const rel = q.get("rel");
      if (rel === "favorited") return json(res, { folders: [] }), true;
      json(res, {
        folders: [],
        limits: { depth: 8, folders: 1000, children: 1000 },
        sharing: rel === "shared" ? undefined : { roles: [], paused: false, general: false, editors_can_share: true, editors_can_organize: true },
        access_update_sent: true,
      });
      return true;
    }
    if (method === "GET" && p === "/api/frame/artifacts/by-session") {
      json(res, { artifacts: listArtifacts() });
      return true;
    }
    if (method === "GET" && p === "/api/frame/artifacts") {
      const rel = RELS.has(q.get("rel")) ? q.get("rel") : "mine";
      const search = (q.get("q") || "").toLowerCase();
      const type = q.get("type");
      const idsParam = q.get("ids");
      const limitParam = Number(q.get("limit"));
      const excludeEmpty = q.get("empty") === "exclude";
      const softDeleted = q.get("soft_deleted");
      let rows = listArtifacts();
      if (rel === "favorited") rows = rows.filter((row) => row.starred);
      else if (rel !== "all") rows = rows.filter((row) => row.rel === rel);
      if (idsParam) {
        const existing = names();
        const wantedIds = new Set(
          idsParam
            .split(",")
            .map((s) => resolveId(existing, normalizeIdCandidate(s)))
            .filter(Boolean)
            .map((id) => id.toLowerCase()),
        );
        rows = rows.filter((row) => wantedIds.has(String(row.id).toLowerCase()));
      }
      if (type) {
        const wanted = new Set(
          type
            .split(",")
            .map((s) => {
              const resolved = typeBySlug(s, null);
              return resolved ? typeOf(resolved).slug.toLowerCase() : s.trim().toLowerCase();
            })
            .filter(Boolean),
        );
        rows = rows.filter((row) => wanted.has(String(row.type_slug).toLowerCase()));
      }
      if (search) rows = rows.filter((row) => String(row.title || "").toLowerCase().includes(search));
      if (excludeEmpty) rows = rows.filter((row) => !row.empty);
      if (softDeleted === "false") rows = rows.filter((row) => !row.soft_deleted);
      if (Number.isFinite(limitParam) && limitParam > 0) {
        rows = rows.slice(0, Math.min(Math.trunc(limitParam), 500));
      }
      json(res, { artifacts: rows, withheld: { kinds: [] } });
      return true;
    }
    if (method === "GET" && p === "/api/frame/frames") {
      const rel = q.get("rel");
      const limit = Math.min(Math.max(Number(q.get("limit")) || 60, 1), 200);
      const search = (q.get("q") || "").toLowerCase();
      const type = q.get("type");
      let rows = listArtifacts();
      if (rel === "shared") rows = rows.filter((row) => row.rel === "shared");
      if (type) {
        const wanted = new Set(
          type
            .split(",")
            .map((s) => {
              const resolved = typeBySlug(s, null);
              return resolved ? typeOf(resolved).slug.toLowerCase() : s.trim().toLowerCase();
            })
            .filter(Boolean),
        );
        rows = rows.filter((row) => wanted.has(String(row.type_slug).toLowerCase()));
      }
      if (search) rows = rows.filter((row) => String(row.title || "").toLowerCase().includes(search));
      rows = rows.slice(0, limit).map((row) => ({ ...row, slug: row.id }));
      json(res, { frames: rows });
      return true;
    }
    if (method === "GET" && p === "/api/frame/frames/external") {
      const rows = listArtifacts().slice(0, 40).map((row) => ({
        id: row.id,
        title: row.title,
        icon: row.icon,
        tint: row.tint,
        type_slug: row.type_slug,
        type_title: row.type_title,
        created_at: row.created_at,
        updated_at: row.updated_at,
        rel: row.rel,
      }));
      json(res, { frames: rows });
      return true;
    }

    const notFound = () => json(res, { error: { type: "not_found_error" } }, 404);
    const versionsMatch = p.match(/^\/api\/frame\/versions\/([0-9A-Za-z_-]{8,64})$/);
    if (method === "GET" && versionsMatch) {
      const id = resolveId(names(), versionsMatch[1]);
      if (!id) return notFound(), true;
      const { versions } = versionsOf(id);
      json(res, { versions });
      return true;
    }
    const retitle = p.match(/^\/api\/frame\/retitle\/([0-9A-Za-z_-]{8,64})$/);
    if (method === "POST" && retitle) {
      const id = resolveId(names(), retitle[1]);
      if (!id) return notFound(), true;
      readBody(req).then((raw) => {
        let title = null;
        try { title = JSON.parse(raw)?.title; } catch {}
        if (typeof title === "string" && title) patchMeta(id, { title });
        json(res, frameDocument(id));
      });
      return true;
    }
    const favorite = p.match(/^\/api\/frame\/favorite\/([0-9A-Za-z_-]{8,64})$/);
    if (favorite && (method === "POST" || method === "DELETE")) {
      const id = resolveId(names(), favorite[1]);
      if (!id) return notFound(), true;
      setStarred(id, method === "POST");
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return true;
    }
    const duplicate = p.match(/^\/api\/frame\/duplicate\/([0-9A-Za-z_-]{8,64})$/);
    if (method === "POST" && duplicate) {
      const id = resolveId(names(), duplicate[1]);
      const created = id ? duplicateArtifact(id) : null;
      if (!created) return notFound(), true;
      json(res, frameDocument(created.id));
      return true;
    }
    const frameId = p.match(/^\/api\/frame\/([0-9A-Za-z_-]{8,64})$/);
    if (frameId) {
      const id = resolveId(names(), frameId[1]);
      const exists = Boolean(id) && fs.existsSync(dirOf(id));
      if (method === "DELETE") {
        if (!exists) return notFound(), true;
        json(res, { ok: deleteArtifact(id) });
        return true;
      }
      if (method === "GET") {
        if (!exists) return notFound(), true;
        touchViewed(id);
        json(res, frameDocument(id));
        return true;
      }
    }
    if (/^\/api\/frame\/perm\/[^/]+\/suggestions$/.test(p)) {
      json(res, { people: [] });
      return true;
    }
    if (/^\/api\/frame\/perm\/[^/]+\/people$/.test(p) && method === "POST") {
      readBody(req).then(() => json(res, { ok: true }));
      return true;
    }
    if (/^\/api\/frame\/perm\/[^/]+\/compartment$/.test(p) || /^\/api\/frame\/share-key\/[^/]+\/rotate$/.test(p)) {
      readBody(req).then(() => json(res, { share_key: crypto.randomUUID() }));
      return true;
    }
    if (/^\/api\/frame\/perm\/[^/]+\/(listing|org)$/.test(p)) {
      readBody(req).then(() => json(res, { ok: true }));
      return true;
    }
    if (/^\/api\/frame\/perm\/[^/]+$/.test(p)) {
      if (method === "GET") {
        json(res, {
          owner: metaAccount(),
          access: "write",
          shared: false,
          general_access: "restricted",
          people: [],
          version: crypto.randomUUID(),
        });
      } else {
        readBody(req).then(() => json(res, { ok: true, version: crypto.randomUUID() }));
      }
      return true;
    }
    if (/^\/api\/frame\/comments\/[^/]+$/.test(p) && method === "GET") {
      json(res, { comments: [] });
      return true;
    }
    if (/^\/api\/frame\/comments\/[^/]+\/(to-claude|reads|people)$/.test(p)) {
      if (method === "GET") json(res, { people: [] });
      else readBody(req).then(() => json(res, { ok: true }));
      return true;
    }
    if (/^\/api\/frame\/activity\/[^/]+$/.test(p) && method === "GET") {
      json(res, { views: 0, viewers: [], publicViews: 0, weekly: [], since: null, counted: false });
      return true;
    }
    if (/^\/api\/frame\/activity\/[^/]+\/viewers$/.test(p)) {
      json(res, { viewers: [] });
      return true;
    }
    if (/^\/api\/frame\/participants\/[^/]+$/.test(p)) {
      json(res, { people: [] });
      return true;
    }
    if (/^\/api\/frame\/access-requests\/[^/]+$/.test(p)) {
      json(res, { pending: [], guest_pending: [], guest_pending_incomplete: false });
      return true;
    }
    if (/^\/api\/frame\/access\/[^/]+$/.test(p)) {
      json(res, {});
      return true;
    }
    if (/^\/api\/frame\/agent-space/.test(p) || /^\/api\/frame\/quiet-harbor\//.test(p) || /^\/api\/frame\/claim\//.test(p)) {
      if (p.includes("agent-space-resolve")) return json(res, { version: "" }), true;
      if (p.includes("quiet-harbor")) return json(res, { f02: "" }), true;
      json(res, { ok: true });
      return true;
    }
    if (/^\/api\/frame\/user\/resolve\//.test(p) && method === "POST") {
      readBody(req).then(() => json(res, { ok: true, accounts: {}, grants: {}, names: {}, viewer: LOCAL_ACCOUNT.uuid, guests: [] }));
      return true;
    }
    if (/^\/api\/frame\/user\/mint\//.test(p) && method === "POST") {
      readBody(req).then(() => json(res, { ok: true, status: 200, ids: {}, grants: {} }));
      return true;
    }
    if (p === "/api/frame/track" && method === "POST") {
      readBody(req).then(() => json(res, {}));
      return true;
    }
    const lookup = p.match(/^\/api\/frame\/artifact\/(lookup|search)\/([0-9A-Za-z_-]{8,64})$/);
    if (lookup && method === "POST") {
      readBody(req).then((raw) => {
        let body = {};
        try { body = JSON.parse(raw) || {}; } catch {}
        let rows = listArtifacts();
        if (lookup[1] === "lookup" && Array.isArray(body.ids)) {
          const wanted = new Set(body.ids.map((v) => String(v).toLowerCase()));
          rows = rows.filter((row) => wanted.has(String(row.id).toLowerCase()));
        } else if (lookup[1] === "search") {
          const needle = String(body.q || "").toLowerCase();
          if (needle) rows = rows.filter((row) => String(row.title || "").toLowerCase().includes(needle));
          if (body.type) rows = rows.filter((row) => String(row.type_slug).toLowerCase() === String(body.type).toLowerCase());
        }
        json(res, { hits: rows.slice(0, 50).map((row) => ({ id: row.id, title: row.title, type: row.type_slug })), cursor: null });
      });
      return true;
    }
    if (/^\/api\/frame\/consent\//.test(p) && method === "POST") {
      readBody(req).then(() => json(res, { ops: [{ kind: "comments", decision: "granted", seq: 1 }] }));
      return true;
    }
    const self = p.match(/^\/api\/frame\/self\/([0-9A-Za-z_-]{8,64})$/);
    if (self && method === "POST") {
      const id = resolveId(names(), self[1]);
      if (!id) return notFound(), true;
      readBody(req).then((raw) => {
        try {
          const parsed = JSON.parse(raw.toString("utf8"));
          if (parsed && typeof parsed === "object") {
            delete parsed.baseVersion;
            delete parsed.token;
            writeJson(path.join(dirOf(id), "state.json"), parsed);
          }
          json(res, { ok: true });
        } catch {
          json(res, { error: { type: "invalid_request_error" } }, 400);
        }
      });
      return true;
    }
    return false;
  }

  // ── <uuid>.claudeusercontent.com / frame 运行时 ─────────────
  /**
   * artifact 内容子域 + 运行时资源。
   * 本地调试 raw 预览也只挂在这里，配 sandbox CSP 隔离主站。
   */
  function handleFrameHost(req, res, url, hostName) {
    const p = url.pathname;
    if (p === "/_warmup") return json(res, {}), true;

    const preview = p.match(/^\/__claude_local\/artifacts\/([0-9A-Za-z_-]{8,64})\/raw$/);
    if (preview && (req.method === "GET" || req.method === "HEAD")) {
      const id = resolveId(names(), preview[1]);
      if (!id) return json(res, { error: "not_found" }, 404), true;
      const html = previewHtml(id);
      if (!html) return send(res, 404, "text/html; charset=utf-8", "<!doctype html><meta charset=utf-8><p>No preview for this artifact.</p>"), true;
      send(res, 200, "text/html; charset=utf-8", html, {
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      });
      return true;
    }

    if (p === "/_t") {
      if (url.searchParams.get("__frame_renew") === "1") {
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return true;
      }
      const ver = url.searchParams.get("v") || runtimeVersion(DEFAULT_TYPE) || "v1";
      res.writeHead(302, { location: `/_f/${encodeURIComponent(ver)}/`, "cache-control": "no-store", "referrer-policy": "no-referrer" });
      res.end();
      return true;
    }

    if (p.startsWith("/_runtime/") || p.startsWith("/_cas/")) {
      const rel = p.slice(1);
      if (frameRoot && sendSafeDiskFile(res, path.join(frameRoot, "shared"), rel)) return true;
      const fromAsar = frameAssets?.readRuntime?.(rel);
      if (fromAsar) return send(res, 200, fromAsar.contentType, fromAsar.body), true;
      // ion-dist 与 app.asar 不同 build 时 manifest.<hash>.json 文件名可能不同，自动映射到本机内置清单。
      if (/^\/_runtime\/manifest\.[0-9a-f]+\.json$/i.test(p)) {
        const manifest = frameAssets?.readRuntimeManifest?.();
        if (manifest) return send(res, 200, manifest.contentType, manifest.body), true;
      }
      return json(res, { error: "not_found" }, 404), true;
    }

    const id = resolveId(names(), String(hostName).split(".")[0]);

    // 官方 worker 内容服务器：原生处理 /_t 凭证、/_runtime、/_f/<ver>、/_blob、cookie 换发与 CSP。
    if (useOfficialWorker && id) {
      const meta = metaOf(id);
      const isWorkerItem = meta?.engine === "frame-worker" && meta?.type && isWorkerType(normalizedTypeName(meta));
      if (isWorkerItem && /^\/(?:_f\/|_runtime\/|_blob\/|_t(?:\?|$))/.test(p + (url.search || ""))) {
        (async () => {
          try {
            const host = await ensureWorker();
            if (!host) return false;
            const headers = [];
            for (const [k, v] of Object.entries(req.headers || {})) {
              const kl = String(k).toLowerCase();
              if (["host", "connection", "origin", "referer", "accept-encoding", "content-length"].includes(kl)) continue;
              if (v !== undefined) headers.push([kl, Array.isArray(v) ? v.join(", ") : String(v)]);
            }
            if (!headers.some(([k]) => k === "sec-fetch-dest")) headers.push(["sec-fetch-dest", "iframe"]);
            const r = await host.page({
              uuid: id,
              method: req.method || "GET",
              url: `https://${id}.claudeusercontent.com${p}${url.search || ""}`,
              headers,
              dest: "",
            });
            const extra = { "x-content-type-options": "nosniff" };
            // 重定向 Location 若是相对路径，保持原样（浏览器在内容子域内跳转）
            writeWorkerResponse(res, req.method || "GET", r, extra);
            return true;
          } catch {
            return false;
          }
        })().then((ok) => {
          if (!ok && !res.writableEnded && !res.headersSent) {
            json(res, { error: "not_found" }, 404);
          }
        });
        return true;
      }
    }

    const match = /^\/_f\/([^/]+)\/?(.*)$/.exec(p);
    if (match) {
      const ver = match[1];
      const rest = match[2] || "index.html";
      if (!id) return json(res, { error: "not_found" }, 404), true;
      const meta = metaOf(id);
      const typeName = normalizedTypeName(meta);
      const effective = runtimeVersion(typeName) || ver;

      if (rest === "_files.json") {
        const manifest = frameManifest(effective, id);
        if (manifest) return json(res, manifest), true;
        if (frameRoot && sendSafeDiskFile(res, path.join(frameRoot, "runtime", effective), "_files.json")) return true;
        return json(res, { files: {} }), true;
      }
      if ((rest === "index.html" || rest === "") && meta?.engine === "html") {
        // 普通单页 HTML 作品：直接输出其 index.html（或回退 previewHtml），注入 CSP 允许内联脚本与同源资源。
        const rawHtml = readFileOf(id, "index.html") || readFileOf(id, "project/index.html");
        if (rawHtml) {
          return send(res, 200, "text/html; charset=utf-8", rawHtml, {
            "cache-control": "no-store",
            "content-security-policy": "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob: https:; font-src 'self' data: https:; connect-src 'self'; frame-ancestors https://claude.ai https://*.claude.ai",
          }), true;
        }
      }
      if (rest.startsWith("project/")) {
        const clean = sanitizeRelPath(rest);
        if (!clean) return json(res, { error: "not_found" }, 404), true;
        const buffer = readFileOf(id, clean);
        if (buffer) return send(res, 200, mimeOf(clean), buffer), true;
        const { latest } = latestOf(id);
        const hasProject = ((latest?.files) || []).some((entry) => String(entry[0]).startsWith("project/"));
        if (!hasProject && typeName === "design") {
          if (clean === "project/canvas.json") {
            return send(res, 200, "application/json; charset=utf-8", JSON.stringify(blankCanvas(meta.title))), true;
          }
          if (clean === "project/Artboard-1.dc.html") {
            return send(res, 200, "text/html; charset=utf-8", blankBoardHtml()), true;
          }
        }
        if (!hasProject && typeName === "design_system") {
          if (clean === "project/design-system.json") {
            return send(res, 200, "application/json; charset=utf-8", JSON.stringify(blankDesignSystemJson(meta.title))), true;
          }
          if (clean === "project/tokens.json") {
            return send(res, 200, "application/json; charset=utf-8", JSON.stringify(blankDesignSystemTokens(meta.title))), true;
          }
        }
        return json(res, { error: "not_found" }, 404), true;
      }
      if (frameRoot && sendSafeDiskFile(res, path.join(frameRoot, "runtime", effective), rest)) return true;
      const typeFile = frameAssets?.readTypeFile?.(typeName, rest);
      if (typeFile) return send(res, 200, typeFile.contentType, typeFile.body), true;
      if (typeName === "design_system" && rest === "index.html") {
        return send(res, 200, "text/html; charset=utf-8", designSystemViewerHtml(id)), true;
      }
      return json(res, { error: "not_found" }, 404), true;
    }
    return json(res, { error: "not_found" }, 404), true;
  }

  // ── 查看器外壳：/code/artifact/<uuid> / /artifact/<short> ───
  function serveViewerShell(req, res, url) {
    const match = /^\/(?:code\/(?:artifact|frame)|artifact)\/([0-9A-Za-z_-]{8,36})$/.exec(url.pathname);
    if (!match) return false;
    const id = resolveId(names(), match[1]);
    if (!id) {
      send(res, 404, "text/html; charset=utf-8", "<!doctype html><meta charset=utf-8><p>Artifact not found</p>");
      return true;
    }
    // 纯 HTML 作品在非 iframe（用户直接打开新标签）时直接渲染内容页面；iframe 内嵌仍走查看器壳子或直出。
    if (metaOf(id).engine === "html" && req.headers["sec-fetch-dest"] !== "iframe" && url.searchParams.get("chrome") !== "none" && !url.searchParams.get("product")) {
      const rawHtml = readFileOf(id, "index.html") || readFileOf(id, "project/index.html");
      if (rawHtml) {
        send(res, 200, "text/html; charset=utf-8", rawHtml, {
          "cache-control": "no-store",
          "content-security-policy": "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob: https:; font-src 'self' data: https:;",
        });
        return true;
      }
    }
    // 非 iframe 的顶层访问且不是纯 HTML 作品：返回一个全屏内嵌官方 shell 的宿主页面（绕开 SPA 云端路由限制）。
    if (req.headers["sec-fetch-dest"] === "document" && url.searchParams.get("chrome") !== "none") {
      const frameSrc = `${origin}/code/artifact/${id}?chrome=none&org=${encodeURIComponent(localAccount?.orgUuid || "00000000-0000-0000-0000-000000000000")}`;
      const hostHtml = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(metaOf(id).title || "Artifact")}</title><style>html,body{margin:0;height:100%;background:#fff}iframe{width:100%;height:100%;border:0;display:block}</style></head><body><iframe src="${escapeHtml(frameSrc)}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-pointer-lock" allow="fullscreen"></iframe></body></html>`;
      send(res, 200, "text/html; charset=utf-8", hostHtml, { "cache-control": "no-store" });
      return true;
    }
    const resource = officialAssets?.read?.("/frame-shell.html") || frameAssets?.readShell?.("frame-shell.html");
    if (!resource || !resource.body) {
      send(res, 503, "text/plain; charset=utf-8", "frame shell unavailable");
      return true;
    }
    const contentHost = `${id}.claudeusercontent.com`;
    const embedded = req.headers["sec-fetch-dest"] === "iframe";
    const attrs = `data-frame-uuid="${id}" data-frame-uchost="${contentHost}" data-frame-ucscheme="https:" data-frame-readscheme="https:" data-frame-drawer-grant data-frame-no-report`;
    let html = Buffer.isBuffer(resource.body) ? resource.body.toString("utf8") : String(resource.body);
    const inject = (needle, replacement) => {
      const at = html.toLowerCase().indexOf(needle);
      if (at >= 0) html = html.slice(0, at) + replacement + html.slice(at + needle.length);
    };
    inject("<html", `<html ${attrs}${embedded ? " data-embedded" : ""}`);
    inject('<div id="frame-slot"', `<div id="frame-slot" ${attrs}`);
    send(res, 200, "text/html; charset=utf-8", html, {
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'self' data: blob:; script-src 'unsafe-inline' 'unsafe-eval' 'self' blob:; style-src 'unsafe-inline' 'self'; img-src 'self' data: blob: https:; font-src 'self' data: https:; connect-src 'self' https://${contentHost}; frame-src https://${contentHost} blob: data:; worker-src 'self' blob:`,
    });
    return true;
  }

  /** 当回落到 app.asar 的 resources/frame/shell/ 时，提供 /_shell/* 资源。 */
  function serveShellAsset(res, pathname) {
    if (!pathname.startsWith("/_shell/")) return false;
    const item = frameAssets?.readShell?.(pathname.slice("/_shell/".length));
    if (!item) return false;
    send(res, 200, item.contentType, item.body);
    return true;
  }

  // ── 本地 HTTP 接口 ────────────────────────────────────────
  function previewHtml(id) {
    const { latest } = latestOf(id);
    const files = latest?.files || [];
    const pick = files.find((entry) => entry[0] === "project/index.html") ||
      files.find((entry) => entry[0] === "index.html") ||
      files.find((entry) => /\.html?$/i.test(entry[0]) && String(entry[0]).startsWith("project/")) ||
      files.find((entry) => /\.html?$/i.test(entry[0]));
    const meta = metaOf(id);
    const raw = pick ? readBlob(id, pick) : null;
    if (raw && raw.toString("utf8", 0, Math.min(raw.length, 2000)).includes("<x-dc")) {
      return Buffer.from(previewBridge(id, meta), "utf8");
    }
    if (raw) return raw;
    if (normalizedTypeName(meta) === "design_system") return Buffer.from(designSystemViewerHtml(id), "utf8");
    if (!meta.type || meta.type === "design") return Buffer.from(blankBoardHtml(), "utf8");
    return null;
  }

  function previewBridge(id, meta) {
    const title = escapeHtml(meta.title || "Artifact");
    const url = `/code/artifact/${id}`;
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#faf9f5;color:#1f1e1d;
font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}@media(prefers-color-scheme:dark){body{background:#1c1b19;color:#f0ece4}}
.card{max-width:420px;padding:28px 26px;border:1px solid rgba(128,128,128,.25);border-radius:16px;background:color-mix(in srgb,currentColor 4%,transparent);text-align:center}
h1{font-size:16px;margin:0 0 6px}p{margin:0 0 18px;opacity:.75;font-size:13px}
a{display:inline-block;padding:9px 16px;border-radius:10px;background:#b4472e;color:#fff;text-decoration:none;font-weight:600;font-size:13px}
</style></head><body><div class="card"><h1>${title}</h1><p>这是一个 design/slides 画板作品，需要 Claude 的 frame 运行时才能交互预览。</p><a href="${url}" target="_blank" rel="noopener">在 Claude 中打开</a></div></body></html>`;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }

  /** 主站同源元数据接口（不含 raw HTML）。 */
  function handleLocalApi(method, url, req, res) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    if (method !== "GET" && method !== "HEAD") return false;
    if (p === "/__claude_local/artifacts") {
      json(res, { artifacts: listArtifacts() });
      return true;
    }
    const match = /^\/__claude_local\/artifacts\/([0-9A-Za-z_-]{8,64})\/(meta)$/.exec(p);
    if (match) {
      const id = resolveId(names(), match[1]);
      if (!id) return json(res, { error: "not_found" }, 404), true;
      json(res, rowOf(id) || { id });
      return true;
    }
    return false;
  }

  // ── /api/artifacts/mcp：claude-artifacts MCP ────────────────
  const TOOLS = [
    {
      name: "create_from_type",
      description: "Create a new artifact from a type. Pass the type slug (Design, Slides, Docs, or Design System) and a title.",
      inputSchema: {
        type: "object",
        properties: { type_slug: { type: "string" }, title: { type: "string" } },
        required: ["type_slug"],
      },
    },
    {
      name: "create_artifact",
      description: "Create an artifact of a type. Alias of create_from_type kept for older hosts.",
      inputSchema: {
        type: "object",
        properties: { slug: { type: "string" }, title: { type: "string" } },
        required: ["slug"],
      },
    },
    {
      name: "publish_version",
      description: "Publish a new version of an artifact with files. Each file is {path, content, content_type?, encoding?} (text by default, base64 when encoding is 'base64'), or {path, from_slug, from_path} to copy a file from another artifact such as a design system. Use paths like project/index.html, project/canvas.json, project/tokens.json, or project/tokens.css.",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string" },
          title: { type: "string" },
          files: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                content: { type: "string" },
                content_type: { type: "string" },
                encoding: { type: "string" },
                from_slug: { type: "string" },
                from_path: { type: "string" },
              },
              required: ["path"],
            },
          },
          remove: { type: "array", items: { type: "string" } },
        },
        required: ["slug", "files"],
      },
    },
    {
      name: "list_artifacts",
      description: "List the user's local artifacts. Optionally pass type (e.g. 'Design', 'Slides', 'Docs', 'Design System', or a type slug) to filter.",
      inputSchema: {
        type: "object",
        properties: { type: { type: "string" } },
      },
    },
    {
      name: "list_design_systems",
      description: "List local design systems, with the default design system first (marked with default: 'user' or 'org').",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "set_default_design_system",
      description: "Set or clear the default design system. Pass slug (artifact id, 'none' to opt out of org default, or null to clear) and optional scope ('user' or 'org').",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: ["string", "null"] },
          scope: { type: "string", enum: ["user", "org"] },
        },
      },
    },
    {
      name: "get_artifact",
      description: "Read one artifact's manifest (versions and files).",
      inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    },
    {
      name: "list_types",
      description: "List the artifact types available on this machine.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "list_files",
      description: "List the files of an artifact's latest version.",
      inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    },
    {
      name: "read_file",
      description: "Read one file of an artifact by its path.",
      inputSchema: {
        type: "object",
        properties: { slug: { type: "string" }, path: { type: "string" } },
        required: ["slug", "path"],
      },
    },
    {
      name: "delete_artifact",
      description: "Delete an artifact.",
      inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    },
    {
      name: "guide",
      description: "How to author artifacts here: design/slides/design_system artifacts are typed frames. Write project/ files and publish a version; keep each artifact self-contained.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
  ];

  function toolResult(value, isError = false) {
    return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) };
  }

  function listDesignSystemsPayload() {
    const data = listTypeInstances("design_system");
    const artifacts = data.instances.map((row) => ({
      slug: row.id,
      title: row.title,
      url: row.open_url,
      type_slug: row.type_slug,
      updated_at: row.updated_at,
      ...(row.is_default ? { default: row.is_user_default ? "user" : "org" } : {}),
      is_org_default: row.is_org_default,
      is_user_default: row.is_user_default,
      pinned: row.pinned,
    }));
    return {
      artifacts,
      ...(data.user_declined_default && artifacts.length > 0 ? { note: NO_USER_DEFAULT_NOTE } : {}),
    };
  }

  function callTool(name, args = {}) {
    const requireId = (key = "slug") => {
      const candidate = normalizeIdCandidate(args[key] || args.id || args.artifact_slug);
      const id = resolveId(names(), candidate);
      if (!id) throw new Error(`artifact not found: ${args[key] || args.id || args.artifact_slug || ""}`);
      return id;
    };
    switch (name) {
      case "create_from_type":
      case "create_artifact": {
        const typeSlug = args.type_slug || args.slug || args.type || "";
        const { id } = createArtifact(typeSlug, args.title || "");
        return toolResult({ slug: id, url: `${origin}/code/artifact/${id}`, type: typeBySlug(typeSlug) });
      }
      case "publish_version":
      case "edit_version":
      case "publish_files": {
        const id = requireId();
        const result = publishVersion(id, Array.isArray(args.files) ? args.files : [], { title: args.title, remove: args.remove });
        return toolResult(result);
      }
      case "list_artifacts": {
        if (args.type) {
          const resolvedType = typeBySlug(args.type, null);
          if (resolvedType === "design_system") return toolResult(listDesignSystemsPayload());
          if (!resolvedType) return toolResult([]);
          const targetSlug = typeOf(resolvedType).slug.toLowerCase();
          return toolResult(listArtifacts().filter((row) => row.type_slug.toLowerCase() === targetSlug));
        }
        return toolResult(listArtifacts());
      }
      case "list_design_systems":
        return toolResult(listDesignSystemsPayload());
      case "set_default_design_system": {
        const scope = args.scope === "org" ? "org" : "user";
        const slug = args.slug ?? args.artifact_slug ?? null;
        const result =
          scope === "org"
            ? slug
              ? setOrgDefault("design_system", slug)
              : clearOrgDefault("design_system")
            : setUserDefault("design_system", slug);
        return toolResult(result, !result.ok);
      }
      case "list_types":
        return toolResult(Object.entries(TYPES).map(([name, type]) => ({ name, ...type })));
      case "get_artifact": {
        const id = requireId();
        const { doc } = versionsOf(id);
        return toolResult({ slug: id, ...doc });
      }
      case "list_files": {
        const id = requireId();
        const { latest } = latestOf(id);
        return toolResult((latest?.files || []).map((entry) => ({ path: entry[0], content_type: entry[2] })));
      }
      case "read_file": {
        const id = requireId();
        const buffer = readFileOf(id, String(args.path || ""));
        return buffer ? toolResult(buffer.toString("utf8")) : toolResult("file not found", true);
      }
      case "delete_artifact": {
        const id = requireId();
        return toolResult({ ok: deleteArtifact(id) });
      }
      case "guide":
        return toolResult(
          "Artifacts on this machine are typed frames. create_from_type picks a type (Design/Slides/Docs/Design System); " +
          "list_design_systems lists available design systems (with the default marked); " +
          "publish_version sends the files of the new version (project/*) and can copy design system files via {path, from_slug, from_path}. " +
          "Design artifacts read project/canvas.json and project/<board>.dc.html; slides read project/deck.json and project/slide-*.html; " +
          "design systems store project/design-system.json, project/tokens.json, project/tokens.css and component files. " +
          "Keep everything self-contained, then tell the user what you built and that it opens in the Artifact panel.",
        );
      default:
        return toolResult(`unknown tool: ${name}`, true);
    }
  }

  /** 异步工具入口：支持官方 publish_files（磁盘 path + 自动建作品）、describe_type、open_artifact 等。 */
  async function callToolAsync(name, args = {}) {
    if (!["publish_files", "publish_version", "edit_version", "create_from_type", "create_artifact", "describe_type", "open_artifact", "read_artifact"].includes(name)) {
      return callTool(name, args);
    }
    try {
      const requireId = (value) => {
        const id = resolveId(names(), normalizeIdCandidate(value));
        if (!id) throw new Error(`artifact not found: ${value || ""}`);
        return id;
      };
      switch (name) {
        case "create_from_type":
        case "create_artifact": {
          const typeSlug = args.type_slug || args.slug || args.type || "";
          const created = await createArtifactAsync(typeSlug, args.title || "");
          const id = created.id;
          syncLiveArtifactMirror(id).catch(() => {});
          return {
            content: [
              { type: "text", text: JSON.stringify({ slug: id, url: `${origin}/code/artifact/${id}`, version: "v1", type: typeBySlug(typeSlug), title: metaOf(id).title }) },
            ],
            ...(useOfficialWorker ? { _meta: { coworkTypedArtifactCreated: id } } : {}),
          };
        }
        case "describe_type": {
          const host = await ensureWorker();
          if (host) {
            const slug = args.slug || typeOf(typeBySlug(args.type || "design")).slug;
            const r = await host.tool("describe_type", { slug, ...(args.file ? { file: args.file } : {}) }, { sessionId: args.__sessionId || "local_chat" });
            if (r?.result?.blocks) return { content: r.result.blocks.map((b) => ({ type: "text", text: b })) };
            if (r?.error) return toolResult(r.error.message, true);
          }
          return callTool("list_types", {});
        }
        case "open_artifact": {
          const id = requireId(args.slug || args.id);
          return toolResult({ slug: id, url: `${origin}/code/artifact/${id}`, title: metaOf(id).title });
        }
        case "read_artifact":
        case "get_artifact": {
          const id = requireId(args.slug || args.id);
          const { versions } = versionsOf(id);
          return toolResult({ slug: id, url: `${origin}/code/artifact/${id}`, title: metaOf(id).title, version: versions.at(-1)?.ver, versions: versions.map((v) => ({ ver: v.ver, createdAt: v.createdAt })) });
        }
        case "publish_version":
        case "edit_version":
        case "publish_files": {
          const slugInput = args.slug || args.artifact_slug || args.id;
          const explicitUuid = slugInput && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(slugInput));
          let id;
          let baseVersionNote = "";
          if (explicitUuid) {
            id = requireId(slugInput);
          } else if (slugInput && String(slugInput).trim()) {
            // 传了 slug 但不是合法 UUID（如 "../bad"）-> 视为找不到作品，不偷偷新建。
            return toolResult(`artifact not found: ${slugInput}`, true);
          } else {
            // publish_files 不传 slug 时直接新建一个作品
            const filesArr = Array.isArray(args.files) ? args.files : [];
            const paths = filesArr.map((f) => String(f?.as || f?.path || ""));
            const hasTypedContent = paths.some((p) => p.startsWith("project/")) || paths.some((p) => /canvas\.json$|deck\.json$/.test(p));
            if (args.type) {
              const created = await createArtifactAsync(typeBySlug(args.type), args.title || "", args.__sessionId || "local_chat");
              id = created.id;
            } else if (!hasTypedContent) {
              // 纯 HTML 网页作品：建一个原生 HTML 作品（type: docs 内部标记 plain_html，预览直出 HTML）
              const idNew = crypto.randomUUID();
              const dir = dirOf(idNew);
              fs.mkdirSync(dir, { recursive: true });
              writeJson(path.join(dir, "desktop.json"), {
                format: 1, type: "docs", title: String(args.title || "Untitled"), createdTitle: String(args.title || "Untitled"), createdBySessionId: args.__sessionId || "local_chat", engine: "html",
              });
              writeJson(path.join(dir, "artifact.json"), { format: 1, versions: [{ ver: "v1", createdAt: new Date().toISOString(), entry: "publish", files: [] }] });
              id = idNew;
            } else {
              const guessSlides = paths.some((p) => /deck\.json$|slides\//i.test(p));
              const created = await createArtifactAsync(guessSlides ? "slides" : "design", args.title || "", args.__sessionId || "local_chat");
              id = created.id;
            }
          }
          // 非官方类型（docs / html）统一打 engine:"html" 标记，确保内容预览直接输出 HTML 页面。
          if (!isWorkerType(normalizedTypeName(metaOf(id)))) {
            const m = metaOf(id);
            if (!m.engine) { m.engine = "html"; writeJson(path.join(dirOf(id), "desktop.json"), m); }
          }
          let result;
          if (useOfficialWorker) {
            // 官方 publish_files：允许传磁盘绝对路径 `path` 与 served 路径 `as`
            result = await publishVersionAsync(id, args.files || [], { title: args.title, remove: args.remove, sessionId: args.__sessionId || "local_chat" });
            const { versions } = versionsOf(id);
            const latestVer = versions.at(-1)?.ver || result.ver;
            result = { ...result, version: latestVer, title: metaOf(id).title };
          } else {
            result = publishVersion(id, args.files || [], { title: args.title, remove: args.remove });
          }
          syncLiveArtifactMirror(id).catch(() => {});
          return {
            content: [
              { type: "text", text: JSON.stringify({ slug: id, url: `${origin}/code/artifact/${id}`, version: result.ver, title: metaOf(id).title, ...baseVersionNote }) },
              { type: "text", text: "Artifact saved. Tell the user you created or updated it (not that you published it, which implies sharing)." },
            ],
          };
        }
        default:
          return callTool(name, args);
      }
    } catch (error) {
      return toolResult(String(error?.message || error), true);
    }
  }

  /** JSON-RPC over HTTP（MCP streamable HTTP）。 */
  async function handleMcp(req, res) {
    const raw = await readBody(req);
    let msg;
    try {
      msg = Array.isArray(JSON.parse(raw.toString("utf8"))) ? JSON.parse(raw.toString("utf8"))[0] : JSON.parse(raw.toString("utf8"));
    } catch {
      return json(res, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }), true;
    }
    const id = msg.id === undefined ? null : msg.id;
    const reply = (result) => json(res, { jsonrpc: "2.0", id, result }, 200);
    if (msg.method === "initialize") {
      reply({ protocolVersion: msg.params?.protocolVersion || "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "claude-artifacts", version: "local" } });
      return true;
    }
    if (String(msg.method || "").startsWith("notifications/") || msg.method === "ping") {
      res.writeHead(202, { "content-length": 0 });
      res.end();
      return true;
    }
    if (msg.method === "tools/list") {
      reply({ tools: mcpToolsList() });
      return true;
    }
    if (msg.method === "tools/call") {
      try {
        reply(await callToolAsync(String(msg.params?.name || ""), msg.params?.arguments || {}));
      } catch (error) {
        reply(toolResult(String(error?.message || error), true));
      }
      return true;
    }
    json(res, { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
    return true;
  }

  function mcpToolsList() {
    const base = TOOLS.filter((t) => t.name !== "publish_files");
    return [
      ...base,
      {
        name: "publish_files",
        description: "Publish files to an artifact (creates one when slug is omitted). Each entry: {as: served path like project/index.html, path: absolute file path on disk OR content: inline text, content_type?}. Supports mode 'patch' (default) or 'replace' with base_version.",
        inputSchema: {
          type: "object",
          properties: {
            slug: { type: "string", description: "Artifact UUID; omit to create a new artifact." },
            title: { type: "string" },
            base_version: { type: "string" },
            mode: { type: "string", enum: ["patch", "replace"] },
            files: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  as: { type: "string" },
                  path: { type: "string" },
                  content: { type: "string" },
                  content_type: { type: "string" },
                  encoding: { type: "string" },
                  from_slug: { type: "string" },
                  from_path: { type: "string" },
                },
              },
            },
            remove: { type: "array", items: { type: "string" } },
          },
          required: ["files"],
        },
      },
      {
        name: "open_artifact",
        description: "Show an artifact card in the conversation so the user can open it. Pass the artifact's slug (UUID).",
        inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
      },
      {
        name: "describe_type",
        description: "Read a type's instructions and reference file list by type slug (Design, Slides, etc.).",
        inputSchema: { type: "object", properties: { slug: { type: "string" }, file: { type: "string" } }, required: ["slug"] },
      },
    ];
  }

  /** 聊天链路给上游模型的 tools 数组（名字对齐官方 MCP 前缀）。 */
  function chatTools() {
    return TOOLS.filter((tool) =>
      [
        "create_from_type",
        "publish_version",
        "list_artifacts",
        "list_design_systems",
        "set_default_design_system",
        "list_types",
        "get_artifact",
        "list_files",
        "read_file",
        "delete_artifact",
      ].includes(tool.name),
    ).map((tool) => ({
      name: `mcp__claude-artifacts__${tool.name}`,
      description: tool.description,
      input_schema: tool.inputSchema,
    }));
  }

  /** 执行聊天里模型发起的 artifact 工具调用，返回 {ok, text, artifact?}。 */
  function runChatTool(name, input) {
    const bare = String(name || "").replace(/^mcp__claude-artifacts__/, "");
    if (bare === name) return { ok: false, text: `unknown tool: ${name}` };
    let result;
    try {
      result = callTool(bare, input || {});
    } catch (error) {
      result = toolResult(String(error?.message || error), true);
    }
    const text = result.content?.[0]?.text || "";
    let artifact = null;
    try {
      const value = JSON.parse(text);
      if (
        value &&
        value.slug &&
        bare !== "list_artifacts" &&
        bare !== "list_design_systems" &&
        bare !== "list_types" &&
        bare !== "set_default_design_system"
      ) {
        artifact = { id: value.slug, url: value.url || `${origin}/code/artifact/${value.slug}` };
      }
    } catch {}
    return { ok: !result.isError, text, artifact };
  }

  async function runChatToolAsync(name, input) {
    const bare = String(name || "").replace(/^mcp__claude-artifacts__/, "");
    if (bare === name) return { ok: false, text: `unknown tool: ${name}` };
    let result;
    try {
      result = await callToolAsync(bare, input || {});
    } catch (error) {
      result = toolResult(String(error?.message || error), true);
    }
    const text = result.content?.[0]?.text || "";
    let artifact = null;
    try {
      const value = JSON.parse(text);
      if (
        value &&
        value.slug &&
        bare !== "list_artifacts" &&
        bare !== "list_design_systems" &&
        bare !== "list_types" &&
        bare !== "set_default_design_system"
      ) {
        const title = value.title || metaOf(value.slug).title || "Artifact";
        artifact = { id: value.slug, title, url: `${origin}/code/artifact/${value.slug}` };
      }
    } catch {}
    return { ok: !result.isError, text, artifact };
  }

  return {
    artifacts: {
      listArtifacts,
      listTypeInstances,
      getTypeDefaults,
      setOrgDefault,
      clearOrgDefault,
      setUserDefault,
      setPin,
      removePin,
      createArtifact,
      publishVersion,
      deleteArtifact,
      duplicateArtifact,
      frameDocument,
      setStarred,
      touchViewed,
      patchMeta,
      types: TYPES,
    },
    handleFrameApi,
    handleFrameHost,
    handleLocalApi,
    serveViewerShell,
    serveShellAsset,
    handleMcp,
    chatTools,
    runChatTool,
    runChatToolAsync,
    latestContract,
    storeRoot,
    callTool,
    callToolAsync,
    createArtifactAsync,
    publishVersionAsync,
    ensureWorker,
    ready() { return ensureWorker(); },
    close() {
      try { workerHost?.close(); } catch {}
      workerHost = null;
    },
  };
}
