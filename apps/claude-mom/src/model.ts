/**
 * ClaudeMom 界面的纯逻辑：后端数据类型、状态文案、表单校验。不依赖 React / Tauri，便于单测。
 */

export type CommandStatus = "ok" | "failed" | string;
export type CommandResult<T> = T & { status: CommandStatus; message: string };

export type UpstreamSource = "manual" | "ccswitch" | "magpie" | "codexpp";
export type ApiFormat = "anthropic" | "openai_responses";

export const API_FORMAT_LABELS: Record<ApiFormat, string> = {
  anthropic: "Anthropic Messages",
  openai_responses: "OpenAI Responses",
};

/** 一组上游（与 core `claude_mom::UpstreamProfile` 字段一致）。 */
export type UpstreamProfile = {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  apiFormat: ApiFormat;
  model: string;
  smallModel: string;
  models: string[];
  contextWindow: number | null;
  /** 模型显示名（上游 `/v1/models` 的 display_name）。 */
  modelNames: Record<string, string>;
  source: UpstreamSource | string;
  sourceId: string;
};

export type UpstreamBook = { profiles: UpstreamProfile[]; activeId: string | null };

export type UpstreamModel = { id: string; displayName: string | null; contextWindow: number | null };

/** 界面上显示的模型名：有显示名用显示名，否则用 id。 */
export function modelLabel(profile: Pick<UpstreamProfile, "modelNames">, id: string): string {
  return profile.modelNames?.[id] || id;
}

/** Claude 本地服务的设置（与 core `ClaudeLocalSettings` 一致，只列界面用到的）。 */
export type ClaudeConfig = {
  enabled: boolean;
  model: string;
  localization: boolean;
  voiceInput: boolean;
  computerUse: boolean;
  backgroundMode: boolean;
  /** 无视 Claude 对后台模式的 macOS 版本上限。 */
  forceBackgroundMode?: boolean;
  /** 打开 Cowork 的总开关（默认开）。 */
  cowork?: boolean;
  /** 用 Claude 的合并式主页：对话和 Cowork 合在一起，没有「对话 | Cowork」切换（默认开）。 */
  hubHome?: boolean;
  /** 录制版用哪个录制版本（前端 build id）；空 = 最新。 */
  template?: string;
  /** 界面选「本机版」：用 Claude 自己的第三方模式启动（安装包自带的新界面，推理走本地服务；默认录制版）。 */
  threePMode?: boolean;
  displayName?: string;
  email?: string;
  plan?: string;
  sessionSync?: boolean;
  listAllModels?: boolean;
  hideUnroutedModels?: boolean;
  /** Code 页签是否和命令行共用 ~/.claude。 */
  codeShareHome?: boolean;
  /** 启动前把命令行建的会话加进 Desktop 的会话列表。 */
  importCliSessions?: boolean;
  /** 开启手机遥控（本地 Desktop Bridge + 手机 Web/PWA 遥控页）。 */
  remoteControl?: boolean;
  /** 手机遥控监听 0.0.0.0（允许同 Wi-Fi / Tailscale 手机直连）。 */
  remoteControlLan?: boolean;
  /** 手机遥控固定端口（0 表示自动分配）。 */
  remoteControlPort?: number;
  /** 后台自动接管直接双击启动的官方 Claude Desktop。 */
  autoTakeover?: boolean;
  /** Quick Write（sableOtter）：全局任意应用光标语音听写 / AI 改写 HUD。 */
  quickWrite?: boolean;
  /** Watch & Record（录屏示教）：录制操作轨迹与口述喂给电脑控制。 */
  watchRecord?: boolean;
  /** iOS 模拟器 & Android 模拟器内置控制 MCP。 */
  simulator?: boolean;
  /** ArtifactApps：把 Artifact / Frame 安装为独立 macOS 桌面应用。 */
  artifactApps?: boolean;
  /** 使用官方 3p 本地引擎渲染 Artifact（Design / Slides 原生内核），默认开。 */
  artifactsNative?: boolean;
  /** 内置 Chromium 浏览器面板与 Chrome 扩展。 */
  builtinBrowser?: boolean;
  /** 并行子会话（sideSessions）。 */
  sideSessions?: boolean;
};

export type AutostartStatus = {
  supported: boolean;
  enabled: boolean;
};

export type RemoteControlInfo = {
  enabled: boolean;
  running?: boolean;
  host?: string;
  port?: number;
  url?: string;
  pairCode?: string;
  environments?: Array<{ id: string; machineName?: string; directory?: string; online?: boolean }>;
  sessions?: Array<{ id: string; title?: string; status?: string; pendingPermissions?: number }>;
};

/** 多语言文本：字符串，或 `{ en, zh, ... }`。 */
export type LocalizedText = string | Record<string, string>;

/** 拓展包声明的一个配置项（与 core `extensions::config::ExtensionConfigField` 一致）。 */
export type ExtensionConfigField = {
  key: string;
  type: "string" | "text" | "number" | "boolean" | "select" | "array" | "object";
  title: LocalizedText;
  description: LocalizedText;
  default: unknown;
  options: Array<{ value: unknown; label: string }>;
  /** 按密码框显示；读回来的值是打码的。 */
  secret: boolean;
  min?: number;
  max?: number;
};

/** 页面上次加载一个拓展包的结果（页面运行时回报的）。 */
export type ExtensionRuntime = {
  status: "pending" | "loading" | "loaded" | "failed";
  error: string;
  /** 它用了、但在 Claude 里还没有的接口。 */
  unsupported: string[];
  loadedAt: string;
};

/** 页面扩展 / 拓展包（与 core `extensions::ExtensionInfo` 一致）。 */
export type ExtensionInfo = {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  builtin: boolean;
  enabled: boolean;
  /** 清单有问题时的原因：这样的扩展不会生效，也不能启用。 */
  error: string | null;
  /** manifest：页面扩展（js / css）；codexpp：Codex++ 拓展包（带页面接口、配置、后台）。 */
  format: "manifest" | "codexpp";
  /** page / styles / backend / mods / codexOnly */
  capabilities: string[];
  notes: string[];
  configSchema: ExtensionConfigField[];
  /** 生效配置，密钥项已打码；没有配置项时为 null。 */
  config: Record<string, unknown> | null;
  runtime: ExtensionRuntime | null;
};

/** 密钥项读回来的打码值；原样传回去表示不改。 */
export const SECRET_MASK = "******";

/** 取多语言文本：先中文，再英文，再随便一个。 */
export function localizedText(text: LocalizedText | null | undefined): string {
  if (text == null) return "";
  if (typeof text === "string") return text;
  const pick = Object.keys(text).find((key) => /^zh/i.test(key)) ?? Object.keys(text).find((key) => /^en/i.test(key)) ?? Object.keys(text)[0];
  return pick ? String(text[pick]) : "";
}

/** 一个拓展包在 Claude 页面里的运行情况，给列表里那一行用；页面扩展、没启用的不显示。 */
export function extensionRuntimeNote(item: ExtensionInfo): { tone: "ok" | "error" | "muted"; text: string } | null {
  if (item.format !== "codexpp" || !item.enabled || item.error) return null;
  const runtime = item.runtime;
  if (!runtime || runtime.status === "pending" || runtime.status === "loading") {
    return { tone: "muted", text: "还没在 Claude 页面里运行过：刷新 Claude 页面后生效" };
  }
  const firstLine = (text: string) => text.split("\n")[0].slice(0, 300);
  if (runtime.status === "failed") return { tone: "error", text: `加载失败：${firstLine(runtime.error) || "脚本没有执行"}` };
  if (runtime.error) return { tone: "error", text: `已加载，运行中出错：${firstLine(runtime.error)}` };
  if (runtime.unsupported.length) return { tone: "muted", text: `已加载；这些接口在 Claude 里还不可用：${runtime.unsupported.join("、")}` };
  return { tone: "ok", text: "已加载" };
}

/** 配置项在输入框里的文字。 */
export function configInputText(field: ExtensionConfigField, value: unknown): string {
  if (field.type === "array" || field.type === "object") return JSON.stringify(value ?? (field.type === "array" ? [] : {}), null, 2);
  return value == null ? "" : String(value);
}

/** 把输入框里的文字变回配置值；写得不对时返回原因。 */
export function parseConfigInput(field: ExtensionConfigField, text: string): { value: unknown } | { error: string } {
  const title = localizedText(field.title) || field.key;
  switch (field.type) {
    case "number": {
      const value = Number(text);
      if (text.trim() === "" || !Number.isFinite(value)) return { error: `「${title}」要填数字` };
      if (field.min != null && value < field.min) return { error: `「${title}」不能小于 ${field.min}` };
      if (field.max != null && value > field.max) return { error: `「${title}」不能大于 ${field.max}` };
      return { value };
    }
    case "boolean":
      return { value: text === "true" };
    case "select": {
      const option = field.options.find((item) => String(item.value) === text);
      return option ? { value: option.value } : { error: `「${title}」要从给出的选项里选` };
    }
    case "array":
    case "object":
      try {
        const value: unknown = JSON.parse(text);
        const isArray = Array.isArray(value);
        if (field.type === "array" ? !isArray : isArray || value === null || typeof value !== "object") {
          return { error: `「${title}」要填 JSON ${field.type === "array" ? "数组" : "对象"}` };
        }
        return { value };
      } catch {
        return { error: `「${title}」不是合法的 JSON` };
      }
    default:
      return { value: text };
  }
}

/** 整张配置表单要保存的值；有一项写得不对就返回那一项的原因。 */
export function configValues(schema: ExtensionConfigField[], draft: Record<string, string>): { values: Record<string, unknown> } | { error: string } {
  const values: Record<string, unknown> = {};
  for (const field of schema) {
    if (!(field.key in draft)) continue;
    const parsed = parseConfigInput(field, draft[field.key]);
    if ("error" in parsed) return parsed;
    values[field.key] = parsed.value;
  }
  return { values };
}

/** 扩展市场的条目（与 `market::MarketEntry` 一致）。 */
export type MarketEntry = {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  /** official：官方仓库里审核过的；community：作者自己的仓库，未审核。 */
  source: "official" | "community";
  repo: string;
  path: string;
  commit: string;
  url: string;
  stars?: number | null;
};

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** 按语义化版本比较：a 新返回正数，旧返回负数，一样（或看不懂）返回 0。构建后缀（+…）不参与比较。 */
export function compareVersions(a: string, b: string): number {
  const left = SEMVER.exec(a);
  const right = SEMVER.exec(b);
  if (!left || !right) return 0;
  for (let index = 1; index <= 3; index++) {
    const diff = Number(left[index]) - Number(right[index]);
    if (diff) return Math.sign(diff);
  }
  const [pa, pb] = [left[4], right[4]];
  if (!pa || !pb) return pa === pb ? 0 : pa ? -1 : 1; // 正式版比预发布新
  const xs = pa.split(".");
  const ys = pb.split(".");
  for (let index = 0; index < Math.max(xs.length, ys.length); index++) {
    const [x, y] = [xs[index], ys[index]];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny && Number(x) !== Number(y)) return Math.sign(Number(x) - Number(y));
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export type ClaudeCapabilities = {
  platform: string;
  profileBlocked: boolean;
  supportsOneP: boolean;
  supportsExtensions: boolean;
  supportsLocalization: boolean;
  supportsDictation: boolean;
  canLaunchThreeP: boolean;
};

export const LINUX_MODE_LABEL = "Linux 本机版（3p 模式）";

export type ClaudeStatus = {
  capabilities?: ClaudeCapabilities;
  supported: boolean;
  sourceApp: string;
  version: string;
  claudeRunning: boolean;
  running: boolean;
  localProcess?: boolean;
  pendingProfileRestore?: boolean;
  connected: boolean;
  port?: number | null;
  caReady: boolean;
  caTrusted: boolean;
  caMachineSupported: boolean;
  caMachineTrusted: boolean;
  /** 内嵌的录制版本，新的在前。builtAt 是该版本前端的构建时间（秒）。 */
  templates?: Array<{ build: string; builtAt: number | null }>;
  nodeAvailable: boolean;
  dictationReady: boolean;
  config: ClaudeConfig;
  models: string[];
  contextWindow?: number | null;
  warning?: string | null;
  warningIsUpstream?: boolean;
  needsRestart: boolean;
};

export const SOURCE_LABELS: Record<string, string> = {
  manual: "手动",
  ccswitch: "cc-switch",
  magpie: "Magpie",
  codexpp: "Codex++",
};

export const IMPORT_SOURCES: Array<{ id: UpstreamSource; label: string; detail: string }> = [
  { id: "ccswitch", label: "cc-switch", detail: "导入 Claude / Desktop 和 Codex 的 Anthropic、Responses 节点" },
  { id: "magpie", label: "Magpie", detail: "把 Magpie 的本机网关当上游" },
  { id: "codexpp", label: "Codex++", detail: "把 Codex++ 的本机网关当上游" },
];

export function emptyProfile(): UpstreamProfile {
  return { id: "", name: "", baseUrl: "", apiKey: "", apiFormat: "anthropic", model: "", smallModel: "", models: [], contextWindow: null, modelNames: {}, source: "manual", sourceId: "" };
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.trim();
  }
}

/** 表单校验：返回第一条问题，没有问题返回 null。 */
export function profileProblem(profile: UpstreamProfile): string | null {
  const base = profile.baseUrl.trim();
  if (!base) return "填一个 Base URL";
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return "Base URL 不是有效地址";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "Base URL 要以 http:// 或 https:// 开头";
  if (/\/v1\/messages\/?$/.test(parsed.pathname)) return "Base URL 只写到根地址，不要带 /v1/messages";
  if (/\/responses\/?$/.test(parsed.pathname)) return "Base URL 不要带 /responses，请保留它前面的地址";
  if ((profile.apiFormat ?? "anthropic") === "anthropic" && /\/v1\/?$/.test(parsed.pathname)) return "Anthropic Base URL 不要带 /v1";
  if (!profile.model.trim()) return "选一个默认模型";
  return null;
}

/** 列表去重、去空白，默认模型排第一。 */
export function normalizeModels(models: string[], primary = ""): string[] {
  const out: string[] = [];
  for (const raw of [primary, ...models]) {
    const model = raw.trim();
    if (model && !out.includes(model)) out.push(model);
  }
  return out;
}

export type Tone = "ok" | "warn" | "off" | "busy";

/** 优先使用独立的平台查询，读取配置失败时仍可检查更新。 */
export function platformForStatus(hostPlatform: string | undefined, status: ClaudeStatus | null): string | undefined {
  return hostPlatform ?? status?.capabilities?.platform;
}

/** 宿主是否支持完整 1p 登录模式：仅在状态能力或宿主平台已确认支持时返回 true，避免 Linux 首帧闪烁。 */
export function supportsOneP(platform: string | undefined, status: ClaudeStatus | null): boolean {
  if (status?.capabilities) return status.capabilities.supportsOneP;
  return platform !== undefined && platform !== "linux";
}

/** 底栏与侧栏的运行模式标签：平台与状态能力均未就绪时留空，避免首帧闪出错误模式。 */
export function sideModeLabel(platform: string | undefined, status: ClaudeStatus | null): string {
  if (platform === undefined && !status?.capabilities) return "";
  if (!supportsOneP(platform, status)) return LINUX_MODE_LABEL;
  return status?.config.threePMode ? "本机版（3P）" : "录制版（登录模式）";
}

/** 已开启的 1p/18.x 桌面能力数：Linux 3p 下恒为 0。 */
export function countUnlockedCapabilities(config: ClaudeConfig | undefined, fullMode = true): number {
  if (!config || !fullMode) return 0;
  const flags = [
    config.localization && !config.threePMode,
    config.voiceInput && !config.threePMode,
    (config.cowork ?? true) && !config.threePMode,
    (config.hubHome ?? true) && !config.threePMode,
    config.computerUse,
    config.quickWrite === true,
    config.simulator === true,
    config.artifactApps === true,
    config.builtinBrowser === true,
    config.sideSessions === true,
    config.remoteControl === true,
  ];
  return flags.filter(Boolean).length;
}

/** 状态暂不可读时仍可按宿主平台打开扩展页。 */
export function extensionsPage(platform: string | undefined, supportsExtensions?: boolean) {
  if (!platform && supportsExtensions === undefined) return { kind: "loading" } as const;
  if (supportsExtensions ?? (platform === "macos" || platform === "windows")) return { kind: "manager" } as const;
  return { kind: "notice", hint: "Linux 的 3p 模式使用 Claude 自带的界面，不加载 ClaudeMom 扩展。" } as const;
}

/** 仅在编入本地听写时显示语音设置。 */
export function showVoiceSettings(status: ClaudeStatus): boolean {
  return status.capabilities?.supportsDictation ?? true;
}

/** Claude 设置页与能力页各区块可见性：Linux 3p 不展示能力页、完整模式、录制模板、自动接管、会话同步、模拟账号与证书选项；语音设置跟随本地听写支持状态。 */
export function settingsVisibility(status: ClaudeStatus) {
  const fullMode = status.capabilities?.supportsOneP ?? true;
  const recordedMode = fullMode && !status.config.threePMode;
  return {
    fullMode,
    recordedMode,
    capabilitiesTab: fullMode,
    voice: showVoiceSettings(status),
    desktopBehavior: fullMode,
    sessions: fullMode,
    accountAppearance: fullMode,
    certificates: fullMode,
  };
}

/** 检查启动所需的环境与 Profile 归属。 */
export function desktopLaunchReady(status: ClaudeStatus | null): boolean {
  if (!status?.supported || !status.nodeAvailable) return false;
  const caps = status.capabilities;
  if (status.pendingProfileRestore || caps?.profileBlocked) return false;
  if (caps && (!caps.supportsOneP || status.config.threePMode)) return caps.canLaunchThreeP;
  return status.caTrusted || Boolean(status.config.threePMode);
}

/** 顶部状态条：一句话 + 色调。 */
export function claudeState(status: ClaudeStatus | null, busy: string | null): { text: string; tone: Tone } {
  if (busy === "launch") return { text: "正在启动…", tone: "busy" };
  if (busy === "stop") return { text: "正在停止…", tone: "busy" };
  if (!status) return { text: "正在检测 Claude…", tone: "busy" };
  if (status.pendingProfileRestore && (!status.running || !status.localProcess)) {
    return { text: "需要停止并恢复 Claude 配置", tone: "warn" };
  }
  if (status.capabilities?.profileBlocked) return { text: "Claude 配置暂不可用", tone: "warn" };
  if (!status.supported) return { text: "没有找到 Claude Desktop", tone: "warn" };
  if (status.connected) return { text: "已连接", tone: "ok" };
  if (status.claudeRunning && status.localProcess) return { text: "运行中", tone: "ok" };
  if (status.claudeRunning) return { text: "Claude 已打开，但没有经 ClaudeMom 启动", tone: "warn" };
  if (status.running) return { text: "本地服务已就绪", tone: "ok" };
  return { text: "未启动", tone: "off" };
}

/** 引导项已经提示缺少上游时，不再重复同一原因；保留独立的 Linux 诊断。 */
export function showStatusWarning(status: ClaudeStatus | null, steps: ReadonlyArray<{ id: string }>): boolean {
  if (!status?.warning) return false;
  if (!steps.length) return true;
  return status.capabilities?.supportsOneP === false &&
    !(status.warningIsUpstream && steps.some((step) => step.id === "upstream"));
}

/** 启动前还差什么：按顺序列出，界面逐条给按钮。 */
export function setupSteps(status: ClaudeStatus | null, active: UpstreamProfile | null): Array<{ id: "upstream" | "node" | "trust"; text: string }> {
  // 没认出 Claude 时其它缺项照样列出：顶栏只说「需要先安装」，Node 这类缺项不能被它盖住（#46）。
  if (!status) return [];
  const steps: Array<{ id: "upstream" | "node" | "trust"; text: string }> = [];
  if (!active || profileProblem(active)) steps.push({ id: "upstream", text: "先添加一组上游并选好默认模型" });
  if (!status.nodeAvailable) steps.push({ id: "node", text: "需要 Node.js（支持 fetch 与 WebSocket 的版本）" });
  // 第三方模式下 Claude 不经代理，不需要信任本地证书。
  if ((status.capabilities?.supportsOneP ?? true) && !status.caTrusted && !status.config.threePMode) steps.push({ id: "trust", text: "首次使用需要信任本地证书" });
  return steps;
}

export const WINDOW_PRESETS: Array<{ value: number | null; label: string }> = [
  { value: null, label: "不声明（200k）" },
  { value: 200_000, label: "200k" },
  { value: 400_000, label: "400k" },
  { value: 1_000_000, label: "1M" },
];

export function formatWindow(value: number | null | undefined): string {
  if (!value) return "200k";
  if (value >= 1_000_000) return `${+(value / 1_000_000).toFixed(1)}M`;
  return `${Math.round(value / 1000)}k`;
}

export function isOk(result: { status: CommandStatus }): boolean {
  return result.status === "ok";
}

/** 录制版本的显示：前端构建日期 + build id，例如「2026-11-14 · a4ced7f85b」。 */
export function templateLabel(template: { build: string; builtAt: number | null }): string {
  if (!template.builtAt) return template.build;
  const date = new Date(template.builtAt * 1000);
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return `${day} · ${template.build}`;
}
