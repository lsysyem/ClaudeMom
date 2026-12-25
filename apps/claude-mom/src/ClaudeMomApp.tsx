import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask, open } from "@tauri-apps/plugin-dialog";
import {
  AppWindow,
  Check,
  ChevronDown,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  GitBranch,
  Globe,
  Languages,
  LayoutGrid,
  Loader2,
  Mic,
  MousePointerClick,
  PackagePlus,
  Play,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Square,
  Star,
  Trash2,
  Wand2,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  API_FORMAT_LABELS,
  IMPORT_SOURCES,
  LINUX_MODE_LABEL,
  SOURCE_LABELS,
  WINDOW_PRESETS,
  claudeState,
  compareVersions,
  configInputText,
  configValues,
  countUnlockedCapabilities,
  desktopLaunchReady,
  emptyProfile,
  extensionRuntimeNote,
  extensionsPage,
  formatWindow,
  hostOf,
  isOk,
  localizedText,
  modelLabel,
  normalizeModels,
  platformForStatus,
  profileProblem,
  settingsVisibility,
  setupSteps,
  showStatusWarning,
  sideModeLabel,
  supportsOneP,
  templateLabel,
  type ApiFormat,
  type AutostartStatus,
  type ClaudeConfig,
  type ClaudeStatus,
  type CommandResult,
  type ExtensionConfigField,
  type ExtensionInfo,
  type MarketEntry,
  type RemoteControlInfo,
  type UpstreamBook,
  type UpstreamModel,
  type UpstreamProfile,
} from "./model";
import { qrSvgData } from "./qr";
import { checkForUpdate, currentVersion, installUpdate, supportsUpdates, type UpdateState } from "./updates";

type Tab = "upstream" | "capabilities" | "extensions" | "settings";
type Notice = { text: string; tone: "ok" | "error" } | null;
type ClaudeAction = "launch" | "stop" | "trust" | "untrust" | "trust_machine" | "prepare" | "sync_sessions";

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export function ClaudeMomApp() {
  const [book, setBook] = useState<UpstreamBook>({ profiles: [], activeId: null });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<UpstreamProfile | null>(null);
  const [status, setStatus] = useState<ClaudeStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [tab, setTab] = useState<Tab>("upstream");
  const pending = useRef(false);

  const say = (text: string, tone: "ok" | "error" = "ok") => setNotice(text ? { text, tone } : null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), notice.tone === "error" ? 12000 : 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  const [version, setVersion] = useState("");
  const [hostPlatform, setHostPlatform] = useState<string | undefined>(undefined);
  const [update, setUpdate] = useState<UpdateState>({ phase: "idle" });
  const platform = platformForStatus(hostPlatform, status);
  const fullMode = supportsOneP(platform, status);
  const modeLabel = sideModeLabel(platform, status);
  const updatesEnabled = supportsUpdates(platform);

  useEffect(() => {
    void currentVersion().then(setVersion);
    void invoke<string>("claude_mom_platform").then(setHostPlatform).catch(() => {});
  }, []);

  useEffect(() => {
    if (!updatesEnabled) return;
    const timer = setTimeout(() => {
      void checkForUpdate().then((result) => {
        if (result.phase === "available") setUpdate(result);
      });
    }, 5000);
    return () => clearTimeout(timer);
  }, [updatesEnabled]);

  useEffect(() => {
    if (!fullMode && tab === "capabilities") setTab("upstream");
  }, [fullMode, tab]);

  const runUpdateCheck = async () => {
    if (!updatesEnabled) return;
    setUpdate({ phase: "checking" });
    const result = await checkForUpdate();
    setUpdate(result);
    if (result.phase === "failed") say(`检查更新失败：${result.message}`, "error");
  };

  const runInstall = async () => {
    if (!updatesEnabled || update.phase !== "available") return;
    const { update: pendingUpdate, version: target } = update;
    setUpdate({ phase: "downloading", version: target, percent: null });
    try {
      await installUpdate(pendingUpdate, (percent) => setUpdate({ phase: "downloading", version: target, percent }));
    } catch (cause) {
      setUpdate({ phase: "failed", message: errorText(cause) });
      say(`更新失败：${errorText(cause)}`, "error");
    }
  };

  const acceptBook = useCallback((result: CommandResult<UpstreamBook>, keepSelection?: string | null) => {
    const next = {
      profiles: (result.profiles ?? []).map((profile) => ({ ...profile, apiFormat: profile.apiFormat ?? ("anthropic" as const) })),
      activeId: result.activeId ?? null,
    };
    setBook(next);
    const wanted = keepSelection ?? null;
    const target =
      next.profiles.find((profile) => profile.id === wanted) ??
      next.profiles.find((profile) => profile.id === next.activeId) ??
      next.profiles[0] ??
      null;
    setSelectedId(target?.id ?? null);
    setDraft(target ? { ...target } : null);
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const result = await invoke<CommandResult<ClaudeStatus>>("claude_local_status");
      if (isOk(result)) setStatus(result);
      else say(result.message, "error");
    } catch (cause) {
      say(errorText(cause), "error");
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const result = await invoke<CommandResult<UpstreamBook>>("claude_mom_load");
        acceptBook(result);
        if (!isOk(result)) say(result.message, "error");
      } catch (cause) {
        say(errorText(cause), "error");
      }
      await refreshStatus();
    })();
  }, [acceptBook, refreshStatus]);

  useEffect(() => {
    if (!platform || platform === "linux" || !fullMode) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen("claude-local-changed", () => {
      if (disposed) return;
      void refreshStatus();
      say("已自动接管 Claude Desktop。");
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [fullMode, platform, refreshStatus]);

  useEffect(() => {
    if ((!status?.running && !status?.claudeRunning && !status?.localProcess && !status?.pendingProfileRestore) || busy) return;
    const timer = setInterval(() => void refreshStatus(), 3000);
    return () => clearInterval(timer);
  }, [status?.running, status?.claudeRunning, status?.localProcess, status?.pendingProfileRestore, busy, refreshStatus]);

  const run = async <T,>(label: string, task: () => Promise<T>): Promise<T | undefined> => {
    if (pending.current) return undefined;
    pending.current = true;
    setBusy(label);
    try {
      return await task();
    } catch (cause) {
      say(errorText(cause), "error");
      return undefined;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  };

  const claudeAction = (action: ClaudeAction) =>
    run(action, async () => {
      const result = await invoke<CommandResult<ClaudeStatus>>("claude_local_action", { action });
      if (typeof result.supported === "boolean") setStatus(result);
      say(result.message, isOk(result) ? "ok" : "error");
    });

  const configure = (patch: Partial<ClaudeConfig>) =>
    run("configure", async () => {
      if (!status) return;
      const result = await invoke<CommandResult<ClaudeStatus>>("claude_local_configure_patch", { patch });
      if (isOk(result)) setStatus(result);
      else say(result.message, "error");
    });

  const setVoice = (enabled: boolean) =>
    run("voice", async () => {
      const result = await invoke<CommandResult<ClaudeStatus>>("claude_mom_set_voice", { enabled });
      if (isOk(result)) setStatus(result);
      say(result.message, isOk(result) ? "ok" : "error");
    });

  const bookCall = (label: string, command: string, args: Record<string, unknown>, keep?: string | null) =>
    run(label, async () => {
      const result = await invoke<CommandResult<UpstreamBook>>(command, args);
      acceptBook(result, keep);
      say(result.message, isOk(result) ? "ok" : "error");
      await refreshStatus();
      return result;
    });

  const active = book.profiles.find((profile) => profile.id === book.activeId) ?? null;
  const dirty = useMemo(() => {
    if (!draft) return false;
    const saved = book.profiles.find((profile) => profile.id === draft.id);
    return !saved || JSON.stringify(saved) !== JSON.stringify(draft);
  }, [book, draft]);

  const select = (id: string) => {
    const profile = book.profiles.find((item) => item.id === id);
    if (!profile) return;
    setSelectedId(id);
    setDraft({ ...profile });
    setTab("upstream");
  };

  const addProfile = () => {
    setSelectedId(null);
    setDraft(emptyProfile());
    setTab("upstream");
  };

  const saveDraft = async (activate: boolean) => {
    if (!draft) return;
    const problem = profileProblem(draft);
    if (problem) return say(problem, "error");
    const profile = { ...draft, models: normalizeModels(draft.models, draft.model) };
    const result = await bookCall("save", "claude_mom_save_profile", { profile, activate }, draft.id || undefined);
    if (result && isOk(result) && !draft.id) {
      const created = [...(result.profiles ?? [])].reverse().find((item) => item.baseUrl === profile.baseUrl.trim().replace(/\/+$/, ""));
      if (created) {
        setSelectedId(created.id);
        setDraft({ ...created });
      }
    }
  };

  const fetchModels = () =>
    run("models", async () => {
      if (!draft) return;
      const result = await invoke<CommandResult<{ models: UpstreamModel[] }>>("claude_mom_fetch_models", {
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey,
        apiFormat: draft.apiFormat,
      });
      if (!isOk(result)) return say(result.message, "error");
      const ids = result.models.map((model) => model.id);
      setDraft((current) => {
        if (!current) return current;
        const model = current.model || ids[0] || "";
        const window = result.models.find((item) => item.id === model)?.contextWindow ?? current.contextWindow;
        const names = Object.fromEntries(result.models.filter((item) => item.displayName).map((item) => [item.id, item.displayName as string]));
        return { ...current, models: normalizeModels(ids, model), model, contextWindow: window ?? null, modelNames: { ...current.modelNames, ...names } };
      });
      say(result.message);
    });

  const extensions = extensionsPage(platform, status?.capabilities?.supportsExtensions);
  const nativeTitlebar = platform === "linux";
  const dragRegion = nativeTitlebar ? undefined : true;
  const state = claudeState(status, busy === "launch" || busy === "stop" ? busy : null);
  const steps = setupSteps(status, active);
  const showWarning = Boolean(status && showStatusWarning(status, steps));
  const canLaunch = Boolean(desktopLaunchReady(status) && active && !profileProblem(active));
  const showStop = Boolean(status?.running || status?.localProcess || status?.pendingProfileRestore) && !status?.capabilities?.profileBlocked;
  const unlockedCount = countUnlockedCapabilities(status?.config, fullMode);

  const upstreamList = (
    <div className="cm-sublist">
      <div className="cm-sublist-head">
        <span>上游列表</span>
        <span className="cm-field-hint">双击切换</span>
      </div>
      <nav aria-label="上游" className="cm-list">
        {book.profiles.map((profile) => (
          <button
            aria-current={profile.id === selectedId ? "true" : undefined}
            className="cm-item"
            key={profile.id}
            onClick={() => select(profile.id)}
            onDoubleClick={() => void bookCall("activate", "claude_mom_set_active", { id: profile.id }, profile.id)}
            title="双击设为当前使用"
            type="button"
          >
            <span className="cm-item-top">
              <span className="cm-radio" data-on={profile.id === book.activeId || undefined} />
              <span className="cm-item-name">{profile.name || hostOf(profile.baseUrl)}</span>
            </span>
            <span className="cm-item-bottom">
              <span className="cm-item-sub">{profile.model ? modelLabel(profile, profile.model) : hostOf(profile.baseUrl)}</span>
              {profile.apiFormat === "openai_responses" ? (
                <span className="cm-tag">Responses</span>
              ) : profile.source !== "manual" ? (
                <span className="cm-tag">{SOURCE_LABELS[profile.source] ?? profile.source}</span>
              ) : null}
            </span>
          </button>
        ))}
        {draft && !draft.id ? (
          <div aria-current="true" className="cm-item">
            <span className="cm-item-top">
              <span className="cm-radio" />
              <span className="cm-item-name">新上游</span>
            </span>
            <span className="cm-item-bottom">
              <span className="cm-item-sub">未保存</span>
            </span>
          </div>
        ) : null}
        {!book.profiles.length && !draft ? (
          <p className="cm-empty">还没有上游。点下方添加，或从 cc-switch / Magpie / Codex++ 一键导入。</p>
        ) : null}
      </nav>
      <div className="cm-sublist-foot">
        <button className="cm-btn cm-btn-quiet cm-btn-small" onClick={addProfile} type="button"><Plus />添加</button>
        <ImportMenu disabled={busy !== null} onPick={(source) => void bookCall("import", "claude_mom_import", { source }, selectedId)} />
      </div>
    </div>
  );

  const nav: { id: Tab; label: string; icon: ReactNode; badge?: string }[] = [
    { id: "upstream", label: "上游", icon: <Server />, badge: book.profiles.length ? String(book.profiles.length) : undefined },
    ...(fullMode ? [{ id: "capabilities" as const, label: "能力解锁", icon: <Sparkles />, badge: status ? String(unlockedCount) : undefined }] : []),
    { id: "extensions", label: "扩展", icon: <Puzzle /> },
    { id: "settings", label: "设置", icon: <SlidersHorizontal /> },
  ];

  return (
    <div className={nativeTitlebar ? "cm-shell cm-linux" : "cm-shell"}>
      <aside className="cm-side">
        <div className="cm-side-head" data-tauri-drag-region={dragRegion}>
          <span aria-hidden="true" className="cm-brand-mark"><Zap /></span>
          <span className="cm-brand">ClaudeMom</span>
        </div>
        <nav aria-label="页面" className="cm-nav">
          {nav.map((item) => (
            <button
              aria-current={tab === item.id ? "page" : undefined}
              className="cm-nav-item"
              key={item.id}
              onClick={() => setTab(item.id)}
              type="button"
            >
              {item.icon}
              <span className="cm-nav-label">{item.label}</span>
              {item.badge ? <span className="cm-nav-badge">{item.badge}</span> : null}
            </button>
          ))}
        </nav>
        <div className="cm-side-foot">
          <div className="cm-side-foot-row">
            <span>ClaudeMom</span>
            <span>{version ? `v${version}` : "—"}</span>
          </div>
          {status?.version ? (
            <div className="cm-side-foot-row">
              <span>Claude</span>
              <span>{status.version}</span>
            </div>
          ) : null}
          {modeLabel === LINUX_MODE_LABEL ? <span>{modeLabel}</span> : null}
          {updatesEnabled ? (
            update.phase === "available" ? (
              <button className="cm-update-chip" onClick={() => void runInstall()} type="button">更新到 {update.version}</button>
            ) : update.phase === "downloading" ? (
              <span className="cm-update-chip">正在更新{update.percent != null ? ` · ${update.percent}%` : "…"}</span>
            ) : (
              <button className="cm-link" disabled={update.phase === "checking"} onClick={() => void runUpdateCheck()} type="button">
                {update.phase === "checking" ? "检查更新中…" : update.phase === "latest" ? "已是最新版本" : "检查更新"}
              </button>
            )
          ) : null}
        </div>
      </aside>

      <main className="cm-main">
        <header className="cm-toolbar" data-tauri-drag-region={dragRegion}>
          <span className="cm-status-pill" data-tone={state.tone}>
            <span className="cm-dot" data-tone={state.tone} />
            {state.text}
          </span>
          <div className="cm-toolbar-meta" data-tauri-drag-region={dragRegion}>
            {!status?.supported && status ? (
              <span>需要先安装官方 Claude Desktop</span>
            ) : active ? (
              <>
                <strong>{active.name || hostOf(active.baseUrl)}</strong>
                <span className="cm-toolbar-meta-sep">·</span>
                <span className="cm-toolbar-meta-model" title={active.model ? modelLabel(active, active.model) : "未选模型"}>
                  {active.model ? modelLabel(active, active.model) : "未选模型"}
                </span>
              </>
            ) : (
              <span>还没有配置上游</span>
            )}
          </div>
          <div className="cm-toolbar-actions">
            <button
              aria-label="重新检测"
              className="cm-icon"
              disabled={busy !== null}
              onClick={() => void run("detect", refreshStatus)}
              title="重新检测状态"
              type="button"
            >
              <RefreshCw className={busy === "detect" ? "cm-spin" : undefined} />
            </button>
            {showStop ? (
              <button className="cm-btn" disabled={busy !== null} onClick={() => void claudeAction("stop")} type="button">
                <Square />停止
              </button>
            ) : null}
            <button
              className="cm-btn cm-btn-primary"
              disabled={busy !== null || !canLaunch || Boolean(status?.claudeRunning)}
              onClick={() => void claudeAction("launch")}
              title={
                status?.capabilities?.profileBlocked
                  ? "Claude 配置正被占用或暂不可用"
                  : status?.claudeRunning
                    ? "先完全退出 Claude 再启动"
                    : undefined
              }
              type="button"
            >
              {busy === "launch" ? <Loader2 className="cm-spin" /> : <Play />}启动 Claude
            </button>
          </div>
        </header>

        {steps.length || status?.needsRestart || showWarning ? (
          <div className="cm-banners">
            {steps.map((step) => (
              <div className="cm-banner" key={step.id}>
                <span>{step.text}</span>
                {step.id === "trust" ? (
                  <button className="cm-btn cm-btn-small" disabled={busy !== null} onClick={() => void claudeAction("trust")} type="button">
                    <ShieldCheck />信任证书
                  </button>
                ) : step.id === "upstream" && !draft ? (
                  <button className="cm-btn cm-btn-small" onClick={addProfile} type="button">
                    <Plus />添加上游
                  </button>
                ) : null}
              </div>
            ))}
            {status?.needsRestart ? (
              <div className="cm-banner" data-tone="info">
                <span>配置已更新：完全退出 Claude 后重新启动即可生效。</span>
              </div>
            ) : null}
            {showWarning ? (
              <div className="cm-banner">
                <span>{status?.warning}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        {tab === "upstream" ? (
          <div className="cm-split">
            {upstreamList}
            <section className="cm-body" key={tab}>
              {draft ? (
                <UpstreamEditor
                  active={draft.id !== "" && draft.id === book.activeId}
                  busy={busy}
                  dirty={dirty}
                  draft={draft}
                  onActivate={() => void bookCall("activate", "claude_mom_set_active", { id: draft.id }, draft.id)}
                  onChange={setDraft}
                  onDelete={() => void bookCall("delete", "claude_mom_delete_profile", { id: draft.id })}
                  onDiscard={() => {
                    const saved = book.profiles.find((profile) => profile.id === draft.id);
                    if (saved) setDraft({ ...saved });
                    else acceptBook({ ...book, status: "ok", message: "" });
                  }}
                  onFetchModels={() => void fetchModels()}
                  onSave={(activate) => void saveDraft(activate)}
                />
              ) : (
                <div className="cm-placeholder">
                  <p>选一组上游查看详情，或者新建一组。</p>
                  <button className="cm-btn cm-btn-primary" onClick={addProfile} type="button"><Plus />添加上游</button>
                </div>
              )}
            </section>
          </div>
        ) : (
          <section className="cm-body" key={tab}>
            {tab === "capabilities" ? (
              <CapabilitiesPage
                busy={busy}
                onAction={(action) => void claudeAction(action)}
                onConfigure={(patch) => void configure(patch)}
                onSwitchToRecorded={() => void configure({ threePMode: false })}
                onVoice={(enabled) => void setVoice(enabled)}
                status={status}
                unlockedCount={unlockedCount}
              />
            ) : tab === "extensions" ? (
              extensions.kind === "loading" ? (
                <div className="cm-placeholder"><Loader2 className="cm-spin" /></div>
              ) : extensions.kind === "notice" ? (
                <div className="cm-settings"><PageHead hint={extensions.hint} title="扩展" /></div>
              ) : (
                <Extensions onNotice={say} threePMode={Boolean(status?.config.threePMode)} />
              )
            ) : (
              <SystemSettings
                busy={busy}
                onAction={(action) => void claudeAction(action)}
                onConfigure={(patch) => void configure(patch)}
                onNotice={say}
                status={status}
              />
            )}
          </section>
        )}

        <footer className="cm-status">
          <span className="cm-status-port">
            <span className="cm-status-port-dot" data-on={Boolean(status?.port)} />
            {status?.port ? `本地服务 · 127.0.0.1:${status.port}` : "本地服务未运行"}
          </span>
          {modeLabel ? <span>{modeLabel}</span> : null}
          {notice ? (
            <span className="cm-notice" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>
              <span>{notice.text}</span>
              <button aria-label="关闭提示" onClick={() => setNotice(null)} type="button"><X /></button>
            </span>
          ) : null}
        </footer>
      </main>
    </div>
  );
}

function ImportMenu({ disabled, onPick }: { disabled: boolean; onPick: (source: string) => void }) {
  const [openMenu, setOpenMenu] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!openMenu) return;
    const close = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpenMenu(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenu(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [openMenu]);
  return (
    <div className="cm-menu-anchor" ref={ref}>
      <button
        aria-expanded={openMenu}
        className="cm-btn cm-btn-quiet cm-btn-small"
        disabled={disabled}
        onClick={() => setOpenMenu((value) => !value)}
        type="button"
      >
        <Download />导入<ChevronDown className="cm-chevron" />
      </button>
      {openMenu ? (
        <div className="cm-menu" role="menu">
          {IMPORT_SOURCES.map((source) => (
            <button key={source.id} onClick={() => { setOpenMenu(false); onPick(source.id); }} role="menuitem" type="button">
              <strong>{source.label}</strong>
              <span>{source.detail}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="cm-field">
      <span className="cm-field-label">{label}</span>
      <span className="cm-field-control">{children}</span>
      {hint ? <span className="cm-field-hint">{hint}</span> : null}
    </label>
  );
}

function PageHead({ title, hint, badge, children }: { title: string; hint: string; badge?: string; children?: ReactNode }) {
  return (
    <header className="cm-page-head">
      <div className="cm-grow">
        <h2>
          {title}
          {badge ? <span className="cm-tag">{badge}</span> : null}
        </h2>
        <p className="cm-field-hint">{hint}</p>
      </div>
      {children ? <div className="cm-page-actions">{children}</div> : null}
    </header>
  );
}

function UpstreamEditor({ draft, active, dirty, busy, onChange, onSave, onActivate, onDelete, onDiscard, onFetchModels }: {
  draft: UpstreamProfile;
  active: boolean;
  dirty: boolean;
  busy: string | null;
  onChange: (next: UpstreamProfile) => void;
  onSave: (activate: boolean) => void;
  onActivate: () => void;
  onDelete: () => void;
  onDiscard: () => void;
  onFetchModels: () => void;
}) {
  const [showKey, setShowKey] = useState(false);
  const [newModel, setNewModel] = useState("");
  const [editConnection, setEditConnection] = useState(!draft.id || !draft.baseUrl);
  useEffect(() => setEditConnection(!draft.id || !draft.baseUrl), [draft.id]);
  const set = (patch: Partial<UpstreamProfile>) => onChange({ ...draft, ...patch });
  const preset = WINDOW_PRESETS.find((item) => item.value === draft.contextWindow);
  const options = draft.model && !draft.models.includes(draft.model) ? [draft.model, ...draft.models] : draft.models;
  const addModel = () => {
    const model = newModel.trim();
    if (!model) return;
    set({ models: normalizeModels([...draft.models, model]), model: draft.model || model });
    setNewModel("");
  };
  return (
    <div className="cm-editor">
      <div className="cm-editor-head">
        <input
          aria-label="名称"
          className="cm-title-input"
          onChange={(event) => set({ name: event.currentTarget.value })}
          placeholder={hostOf(draft.baseUrl) || "新上游"}
          value={draft.name}
        />
        {active ? (
          <span className="cm-tag" data-tone="ok"><Check />使用中</span>
        ) : draft.id ? (
          <span className="cm-tag">未启用</span>
        ) : (
          <span className="cm-tag" data-tone="accent">新建</span>
        )}
      </div>

      <section className="cm-card">
        <div className="cm-card-head">
          <span className="cm-card-label">连接</span>
          {!editConnection ? (
            <button className="cm-link" onClick={() => setEditConnection(true)} type="button">修改连接</button>
          ) : null}
        </div>
        {editConnection ? (
          <div className="cm-form">
            <Field label="接口协议">
              <select onChange={(event) => set({ apiFormat: event.currentTarget.value as ApiFormat })} value={draft.apiFormat ?? "anthropic"}>
                {Object.entries(API_FORMAT_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </Field>
            <Field label="Base URL">
              <input
                autoComplete="off"
                onChange={(event) => set({ baseUrl: event.currentTarget.value })}
                placeholder="https://api.example.com"
                spellCheck={false}
                value={draft.baseUrl}
              />
            </Field>
            <Field label="API Key">
              <input
                autoComplete="off"
                onChange={(event) => set({ apiKey: event.currentTarget.value })}
                placeholder="sk-…"
                spellCheck={false}
                type={showKey ? "text" : "password"}
                value={draft.apiKey}
              />
              <button
                aria-label={showKey ? "隐藏 Key" : "显示 Key"}
                className="cm-icon"
                onClick={() => setShowKey((value) => !value)}
                type="button"
              >
                {showKey ? <EyeOff /> : <Eye />}
              </button>
            </Field>
          </div>
        ) : (
          <div className="cm-card-line">
            <span className="cm-mono cm-ellipsis" title={draft.baseUrl}>{draft.baseUrl}</span>
            <span className="cm-tag">{API_FORMAT_LABELS[draft.apiFormat ?? "anthropic"]}</span>
            {draft.source !== "manual" ? <span className="cm-tag">来自 {SOURCE_LABELS[draft.source] ?? draft.source}</span> : null}
          </div>
        )}
      </section>

      <section className="cm-card">
        <div className="cm-card-head">
          <span className="cm-card-label">默认模型</span>
          <span className="cm-tag">{formatWindow(draft.contextWindow)} 上下文</span>
        </div>
        <div className="cm-card-line">
          {options.length ? (
            <select aria-label="默认模型" className="cm-grow" onChange={(event) => set({ model: event.currentTarget.value })} value={draft.model}>
              {!draft.model ? <option value="">选一个默认模型</option> : null}
              {options.map((model) => <option key={model} value={model}>{modelLabel(draft, model)}</option>)}
            </select>
          ) : (
            <input
              aria-label="默认模型"
              className="cm-grow"
              onChange={(event) => set({ model: event.currentTarget.value })}
              placeholder="先拉取模型，或直接填模型名"
              spellCheck={false}
              value={draft.model}
            />
          )}
          <button
            aria-label="拉取模型"
            className="cm-btn cm-btn-small"
            disabled={busy !== null || !draft.baseUrl.trim()}
            onClick={onFetchModels}
            title="从上游拉取模型列表"
            type="button"
          >
            {busy === "models" ? <Loader2 className="cm-spin" /> : <RefreshCw />}拉取模型
          </button>
        </div>
        {draft.models.length > 1 ? (
          <span className="cm-toggle-desc">在 Claude 桌面版模型选择器里还能切换另外 {draft.models.length - 1} 个模型。</span>
        ) : null}
      </section>

      <details className="cm-more">
        <summary>模型池与高级选项</summary>
        <div className="cm-form">
          <Field hint="标题生成等小任务用，留空同默认模型" label="快速模型">
            <select onChange={(event) => set({ smallModel: event.currentTarget.value })} value={draft.smallModel}>
              <option value="">同默认模型</option>
              {options.map((model) => <option key={model} value={model}>{modelLabel(draft, model)}</option>)}
            </select>
          </Field>
          <Field label="上下文窗口">
            <select
              onChange={(event) => set({ contextWindow: event.currentTarget.value === "" ? null : Number(event.currentTarget.value) })}
              value={draft.contextWindow == null ? "" : String(draft.contextWindow)}
            >
              {WINDOW_PRESETS.map((item) => <option key={item.label} value={item.value == null ? "" : String(item.value)}>{item.label}</option>)}
              {!preset && draft.contextWindow ? <option value={String(draft.contextWindow)}>{formatWindow(draft.contextWindow)}</option> : null}
            </select>
          </Field>
          <div className="cm-field">
            <span className="cm-field-label">可选模型</span>
            <div className="cm-chips">
              {draft.models.map((model) => (
                <span className="cm-chip" data-primary={model === draft.model || undefined} key={model}>
                  <button onClick={() => set({ model })} title={`${model}（点一下设为默认）`} type="button">{modelLabel(draft, model)}</button>
                  <button
                    aria-label={`移除 ${model}`}
                    onClick={() => set({ models: draft.models.filter((item) => item !== model), model: draft.model === model ? "" : draft.model })}
                    type="button"
                  >
                    <X />
                  </button>
                </span>
              ))}
              <input
                aria-label="添加模型"
                className="cm-chip-input"
                onChange={(event) => setNewModel(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addModel();
                  }
                }}
                placeholder="输入模型 ID 回车添加"
                spellCheck={false}
                value={newModel}
              />
            </div>
          </div>
          {draft.id ? (
            <div className="cm-row-actions">
              <button className="cm-btn cm-btn-small cm-btn-danger" disabled={busy !== null} onClick={onDelete} type="button">
                <Trash2 />删除这组上游
              </button>
            </div>
          ) : null}
        </div>
      </details>

      {dirty || (draft.id && !active) ? (
        <div className="cm-editor-foot">
          <span className="cm-spacer" />
          {dirty ? <button className="cm-btn cm-btn-quiet" disabled={busy !== null} onClick={onDiscard} type="button">放弃修改</button> : null}
          {!dirty && draft.id && !active ? (
            <button className="cm-btn cm-btn-primary" disabled={busy !== null} onClick={onActivate} type="button">设为当前上游</button>
          ) : null}
          {dirty ? <button className="cm-btn" disabled={busy !== null} onClick={() => onSave(false)} type="button">仅保存</button> : null}
          {dirty ? <button className="cm-btn cm-btn-primary" disabled={busy !== null} onClick={() => onSave(true)} type="button">保存并使用</button> : null}
        </div>
      ) : null}
    </div>
  );
}

function Toggle({ label, detail, hint, badge, checked, disabled, onChange }: {
  label: string;
  detail?: string;
  hint?: string;
  badge?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  const desc = hint ?? detail;
  return (
    <div className="cm-toggle-row">
      <span className="cm-toggle-text">
        <span className="cm-toggle-title">
          {label}
          {badge ? <span className="cm-tag">{badge}</span> : null}
        </span>
        {desc ? <span className="cm-toggle-desc">{desc}</span> : null}
      </span>
      <label aria-label={label} className="cm-switch-wrap">
        <input checked={checked} disabled={disabled} onChange={(event) => onChange(event.currentTarget.checked)} type="checkbox" />
        <span aria-hidden="true" className="cm-switch" />
      </label>
    </div>
  );
}

function FeatureCard({ icon, title, desc, badge, badgeTone, checked, disabled, span, onChange, children }: {
  icon: ReactNode;
  title: string;
  desc: string;
  badge?: string;
  badgeTone?: "ok" | "accent" | "warn";
  checked: boolean;
  disabled?: boolean;
  span?: 2;
  onChange: (next: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <div className="cm-feat-card" data-active={checked || undefined} data-span={span}>
      <div className="cm-feat-top">
        <span className="cm-feat-icon">{icon}</span>
        <span className="cm-feat-body">
          <span className="cm-feat-title">
            {title}
            {badge ? <span className="cm-tag" data-tone={badgeTone}>{badge}</span> : null}
          </span>
          <span className="cm-feat-desc">{desc}</span>
        </span>
        <label aria-label={title} className="cm-switch-wrap">
          <input checked={checked} disabled={disabled} onChange={(event) => onChange(event.currentTarget.checked)} type="checkbox" />
          <span aria-hidden="true" className="cm-switch" />
        </label>
      </div>
      {children ? <div className="cm-feat-sub">{children}</div> : null}
    </div>
  );
}

function MiniToggle({ title, desc, checked, disabled, onChange }: {
  title: string;
  desc: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="cm-mini-toggle" data-active={checked || undefined}>
      <span className="cm-toggle-text">
        <strong>{title}</strong>
        <span>{desc}</span>
      </span>
      <label aria-label={title} className="cm-switch-wrap">
        <input checked={checked} disabled={disabled} onChange={(event) => onChange(event.currentTarget.checked)} type="checkbox" />
        <span aria-hidden="true" className="cm-switch" />
      </label>
    </div>
  );
}

function CapabilitiesPage({ status, busy, unlockedCount, onConfigure, onAction, onVoice, onSwitchToRecorded }: {
  status: ClaudeStatus | null;
  busy: string | null;
  unlockedCount: number;
  onConfigure: (patch: Partial<ClaudeConfig>) => void;
  onAction: (action: ClaudeAction) => void;
  onVoice: (enabled: boolean) => void;
  onSwitchToRecorded: () => void;
}) {
  if (!status) return <div className="cm-placeholder"><Loader2 className="cm-spin" /></div>;
  const vis = settingsVisibility(status);
  if (!vis.capabilitiesTab) {
    return (
      <div className="cm-settings">
        <PageHead hint="Linux 的 3p 模式使用 Claude 自带的界面，不支持登录态与桌面能力解锁。" title="能力解锁" />
      </div>
    );
  }
  const config = status.config;
  const disabled = busy !== null || !status.supported;
  const threeP = Boolean(config.threePMode);

  return (
    <div className="cm-settings">
      <PageHead badge="所有上游通用" hint="用自己的 API Key 解锁 Claude 桌面版登录态与 18.x 内置能力，改完重启 Claude 生效。" title="能力解锁" />

      <div className="cm-summary-strip">
        <div className="cm-summary-main">
          <span className="cm-summary-icon"><Sparkles /></span>
          <div className="cm-summary-text">
            <strong>已开启 {unlockedCount} 项桌面能力</strong>
            <span>{threeP ? "当前处于本机版（3P）模式，大部分登录态能力已暂停" : "录制版登录模式就绪，所有开关对当前上游生效"}</span>
          </div>
        </div>
        {threeP ? (
          <button className="cm-btn cm-btn-small cm-btn-primary" disabled={disabled} onClick={onSwitchToRecorded} type="button">
            切回录制版
          </button>
        ) : (
          <>
            <span className="cm-tag" data-tone={status.caTrusted ? "ok" : "warn"}>
              {status.caTrusted ? "证书已信任" : "证书未信任"}
            </span>
            {vis.voice ? (
              <span className="cm-tag" data-tone={status.dictationReady ? "ok" : undefined}>
                {status.dictationReady ? "SenseVoice 就绪" : "语音模型未下载"}
              </span>
            ) : null}
          </>
        )}
      </div>

      <div className="cm-section-title"><span>核心体验</span></div>
      <div className="cm-feat-grid">
        <FeatureCard
          badge="中文"
          checked={config.localization}
          desc={threeP ? "本机版不支持：安装包语言包不含中文。" : "完整中文界面词表，覆盖 Chat / Code / Cowork 与设置页。"}
          disabled={disabled || threeP}
          icon={<Languages />}
          onChange={(next) => onConfigure({ localization: next })}
          title="界面汉化"
        />
        {vis.voice ? (
          <FeatureCard
            badge="离线 SenseVoice"
            badgeTone={status.dictationReady ? "ok" : undefined}
            checked={config.voiceInput}
            desc={threeP ? "本机版暂不支持听写。" : "输入框麦克风使用本机 SenseVoice 离线转写，音频不出本机。"}
            disabled={disabled || threeP}
            icon={<Mic />}
            onChange={onVoice}
            title="本地语音输入"
          >
            {config.voiceInput && !threeP && !status.dictationReady ? <VoiceModel onReady={() => onAction("prepare")} /> : null}
          </FeatureCard>
        ) : null}
        <FeatureCard
          checked={config.cowork ?? true}
          desc="解锁 Cowork 本地协作任务面板与桌面虚拟机（平台条件仍由 Claude 检查）。"
          disabled={disabled || threeP}
          icon={<Sparkles />}
          onChange={(next) => onConfigure({ cowork: next })}
          title="Cowork 协作"
        >
          {(config.cowork ?? true) && status.caMachineSupported && !status.caMachineTrusted ? (
            <div className="cm-row-actions">
              <span className="cm-field-hint cm-grow">Cowork 虚拟机需安装系统级根证书（需管理员授权）。</span>
              <button className="cm-btn cm-btn-small" disabled={busy !== null} onClick={() => onAction("trust_machine")} type="button">
                <ShieldCheck />安装系统证书
              </button>
            </div>
          ) : null}
        </FeatureCard>
        <FeatureCard
          badge="默认开"
          checked={config.hubHome ?? true}
          desc="对话与 Cowork 合并在同一个主页输入框；关掉后恢复经典切换标签。"
          disabled={disabled || threeP}
          icon={<LayoutGrid />}
          onChange={(next) => onConfigure({ hubHome: next })}
          title="合并式主页"
        />
      </div>

      <div className="cm-section-title"><span>桌面增强（Claude Desktop 18.x 实验能力）</span></div>
      <div className="cm-feat-grid">
        <FeatureCard
          badge="电脑控制套件"
          badgeTone={config.computerUse ? "accent" : undefined}
          checked={config.computerUse}
          desc="允许 Claude 截屏并操控桌面应用（需要 Spotlight 与系统辅助功能/录屏权限）。"
          disabled={disabled || threeP}
          icon={<MousePointerClick />}
          onChange={(next) =>
            onConfigure(next ? { computerUse: true } : { computerUse: false, backgroundMode: false, forceBackgroundMode: false, watchRecord: false })
          }
          span={2}
          title="电脑控制"
        >
          <div className="cm-feat-sub-grid">
            <MiniToggle
              checked={config.backgroundMode}
              desc="应用级后台操作，不抢占前台焦点。"
              disabled={disabled || threeP}
              onChange={(next) => onConfigure(next ? { backgroundMode: true } : { backgroundMode: false, forceBackgroundMode: false })}
              title="后台模式"
            />
            <MiniToggle
              checked={config.forceBackgroundMode ?? false}
              desc="解除新 macOS 版本上限提示。"
              disabled={disabled || threeP}
              onChange={(next) => onConfigure({ forceBackgroundMode: next })}
              title="新系统也开后台"
            />
            <MiniToggle
              checked={config.watchRecord ?? false}
              desc="录屏 + 键鼠轨迹 + 口述教 Claude 做流程。"
              disabled={disabled || threeP}
              onChange={(next) => onConfigure({ watchRecord: next })}
              title="录屏示教"
            />
          </div>
        </FeatureCard>

        <FeatureCard
          badge="Quick Write"
          badgeTone="accent"
          checked={config.quickWrite ?? false}
          desc="任意 macOS 应用光标处：按住右 Cmd 听写、右 Opt 呼出改写卡片、右 Cmd+Opt 语音下指令（启动时自动同步配置，需给 Claude 授辅助功能权限）。"
          disabled={disabled || threeP}
          icon={<Wand2 />}
          onChange={(next) => onConfigure({ quickWrite: next })}
          title="全局快捷写作 HUD"
        />
        <FeatureCard
          badge="iOS / Android"
          checked={config.simulator ?? false}
          desc="解锁内置 iOS 模拟器（需完整 Xcode）与 Android 模拟器 MCP：截图、点按、滑动、构建与日志。"
          disabled={disabled || threeP}
          icon={<Smartphone />}
          onChange={(next) => onConfigure({ simulator: next })}
          title="移动模拟器控制"
        />
        <FeatureCard
          badge="官方内核"
          checked={config.artifactsNative ?? true}
          desc="Artifact 复用本机 Claude 3p 自带的官方渲染内核（frame-local-worker），完整支持 Design / Slides 的交互、评论与本地数据库。"
          disabled={disabled}
          icon={<AppWindow />}
          onChange={(next) => onConfigure({ artifactsNative: next })}
          title="Artifact 原生引擎"
        />
        <FeatureCard
          badge="macOS .app"
          checked={config.artifactApps ?? false}
          desc="允许将任意 Artifact / Frame 安装为独立桌面应用，拥有独立 Dock 图标与原生通知。"
          disabled={disabled || threeP}
          icon={<AppWindow />}
          onChange={(next) => onConfigure({ artifactApps: next })}
          title="Artifact 独立 App"
        />
        <FeatureCard
          badge="Chromium"
          checked={config.builtinBrowser ?? false}
          desc="解锁应用内嵌浏览器面板、Cowork 浏览器与 Chrome Web Store 扩展安装能力。"
          disabled={disabled || threeP}
          icon={<Globe />}
          onChange={(next) => onConfigure({ builtinBrowser: next })}
          title="内置浏览器与扩展"
        />
        <FeatureCard
          badge="Side Sessions"
          checked={config.sideSessions ?? false}
          desc="主任务进行中可随时旁开多个并行子会话或临时追问会话，互不打断上下文。"
          disabled={disabled || threeP}
          icon={<GitBranch />}
          onChange={(next) => onConfigure({ sideSessions: next })}
          span={2}
          title="并行子会话"
        />
      </div>

      <div className="cm-section-title"><span>跨设备协同</span></div>
      <RemoteControlSection config={config} disabled={disabled} onConfigure={onConfigure} running={status.running} />
    </div>
  );
}

type ExtensionsResult = CommandResult<{ extensions: ExtensionInfo[] }>;
type MarketResult = CommandResult<{ entries: MarketEntry[] }>;
const MARKET_REPO_URL = "https://github.com/BigPizzaV3/claude-mom-extensions";

function ExtensionConfig({ item, busy, onSave, onNotice }: {
  item: ExtensionInfo;
  busy: boolean;
  onSave: (values: Record<string, unknown>) => void;
  onNotice: (text: string, tone?: "ok" | "error") => void;
}) {
  const saved = JSON.stringify(item.config ?? {});
  const fromSaved = () => Object.fromEntries(item.configSchema.map((field) => [field.key, configInputText(field, item.config?.[field.key])]));
  const [draft, setDraft] = useState<Record<string, string>>(fromSaved);
  useEffect(() => setDraft(fromSaved()), [saved]);
  const set = (key: string, text: string) => setDraft((current) => ({ ...current, [key]: text }));
  const save = () => {
    const result = configValues(item.configSchema, draft);
    if ("error" in result) onNotice(result.error, "error");
    else onSave(result.values);
  };
  const control = (field: ExtensionConfigField) => {
    const value = draft[field.key] ?? "";
    const label = localizedText(field.title) || field.key;
    switch (field.type) {
      case "boolean":
        return <input aria-label={label} checked={value === "true"} onChange={(event) => set(field.key, String(event.currentTarget.checked))} type="checkbox" />;
      case "select":
        return (
          <select aria-label={label} onChange={(event) => set(field.key, event.currentTarget.value)} value={value}>
            {field.options.map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}
          </select>
        );
      case "text":
      case "array":
      case "object":
        return <textarea aria-label={label} onChange={(event) => set(field.key, event.currentTarget.value)} rows={field.type === "text" ? 3 : 4} spellCheck={false} value={value} />;
      case "number":
        return <input aria-label={label} inputMode="decimal" onChange={(event) => set(field.key, event.currentTarget.value)} spellCheck={false} value={value} />;
      default:
        return <input aria-label={label} onChange={(event) => set(field.key, event.currentTarget.value)} spellCheck={false} type={field.secret ? "password" : "text"} value={value} />;
    }
  };
  return (
    <div className="cm-form cm-ext-config">
      {item.configSchema.map((field) => {
        const hint = [
          localizedText(field.description),
          field.secret ? "只交给这个拓展的后台，不会出现在 Claude 页面里。" : "",
          field.type === "array" ? "按 JSON 数组填写。" : field.type === "object" ? "按 JSON 对象填写。" : "",
        ].filter(Boolean).join(" ");
        return <Field hint={hint || undefined} key={field.key} label={localizedText(field.title) || field.key}>{control(field)}</Field>;
      })}
      <div className="cm-row-actions">
        <button className="cm-btn cm-btn-small cm-btn-primary" disabled={busy} onClick={save} type="button">保存设置</button>
      </div>
    </div>
  );
}

function Extensions({ threePMode, onNotice }: { threePMode: boolean; onNotice: (text: string, tone?: "ok" | "error") => void }) {
  const [items, setItems] = useState<ExtensionInfo[] | null>(null);
  const [market, setMarket] = useState<MarketEntry[] | null>(null);
  const [marketError, setMarketError] = useState<string | null>(null);
  const [view, setView] = useState<"installed" | "market">("installed");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [configOpen, setConfigOpen] = useState<string | null>(null);

  const call = async (label: string, command: string, args: Record<string, unknown> = {}) => {
    setBusy(label);
    try {
      const result = await invoke<ExtensionsResult>(command, args);
      setItems(result.extensions ?? []);
      if (result.message) onNotice(result.message, isOk(result) ? "ok" : "error");
    } catch (cause) {
      onNotice(errorText(cause), "error");
    } finally {
      setBusy(null);
    }
  };

  const loadMarket = useCallback(async () => {
    setMarketError(null);
    try {
      const result = await invoke<MarketResult>("claude_local_extension_market");
      if (isOk(result)) setMarket(result.entries);
      else setMarketError(result.message);
    } catch (cause) {
      setMarketError(errorText(cause));
    }
  }, []);

  useEffect(() => {
    void invoke<ExtensionsResult>("claude_local_extensions")
      .then((result) => setItems(result.extensions ?? []))
      .catch((cause) => onNotice(errorText(cause), "error"));
    void loadMarket();
  }, []);

  const importPackage = async () => {
    const path = await open({
      directory: false,
      multiple: false,
      title: "选择扩展包的 .zip，或扩展文件夹里的 manifest.json / codexpp.json",
      filters: [{ name: "扩展包", extensions: ["zip", "json"] }],
    });
    if (typeof path === "string") await call("import", "claude_local_extension_import", { path });
  };

  const toggle = async (item: ExtensionInfo, enabled: boolean) => {
    if (enabled && item.capabilities.includes("backend")) {
      const yes = await ask(
        `「${item.name}」带后台进程：启用后，Claude 页面用到它时会以你的身份在本机运行包里的 Node 脚本，它能读写文件、联网。\n\n只启用自己写的或信得过的拓展。确定启用？`,
        { title: "启用带后台的拓展", kind: "warning", okLabel: "启用", cancelLabel: "取消" },
      );
      if (!yes) return;
    }
    await call(`enable:${item.id}`, "claude_local_extension_enable", { id: item.id, enabled });
  };

  const remove = async (item: ExtensionInfo) => {
    const yes = await ask(`删除「${item.name}」？扩展文件夹会一起删掉。`, { title: "删除扩展", kind: "warning", okLabel: "删除", cancelLabel: "取消" });
    if (yes) await call(`remove:${item.id}`, "claude_local_extension_remove", { id: item.id });
  };

  const install = async (entry: MarketEntry, update: boolean) => {
    if (entry.source === "community" && !update) {
      const yes = await ask(
        `「${entry.name}」来自 ${entry.repo}，没有经过官方审核。\n\n扩展运行在 Claude 页面里，能读到页面上的一切，包括对话内容。确定安装？`,
        { title: "安装社区扩展", kind: "warning", okLabel: "安装", cancelLabel: "取消" },
      );
      if (!yes) return;
    }
    await call(`install:${entry.id}`, "claude_local_extension_install", { entry });
  };

  const openPage = (url: string) =>
    void invoke<CommandResult<object>>("claude_local_extension_open_page", { url }).then((result) => {
      if (!isOk(result)) onNotice(result.message, "error");
    });

  if (!items) return <div className="cm-placeholder"><Loader2 className="cm-spin" /></div>;
  const installed = new Map(items.map((item) => [item.id, item]));
  const updates = new Map(
    (market ?? [])
      .filter((entry) => {
        const local = installed.get(entry.id);
        return local && !local.builtin && local.format === "manifest" && compareVersions(entry.version, local.version) > 0;
      })
      .map((entry) => [entry.id, entry]),
  );
  const needle = query.trim().toLowerCase();
  const shown = (market ?? []).filter(
    (entry) => !needle || [entry.name, entry.id, entry.author, entry.description, entry.repo].some((text) => text.toLowerCase().includes(needle)),
  );

  return (
    <div className="cm-settings">
      <PageHead badge="所有上游通用" hint="注入 Claude 页面的脚本、样式和 Codex++ 拓展包。改动后刷新 Claude 页面（Cmd/Ctrl+R）生效。" title="扩展">
        <button className="cm-btn cm-btn-small" disabled={busy !== null} onClick={() => void call("open", "claude_local_extension_open_folder")} type="button">
          <FolderOpen />打开目录
        </button>
        <button className="cm-btn cm-btn-small cm-btn-primary" disabled={busy !== null} onClick={() => void importPackage()} type="button">
          {busy === "import" ? <Loader2 className="cm-spin" /> : <PackagePlus />}导入扩展
        </button>
      </PageHead>

      {threePMode ? <p className="cm-warn-text">当前是本机版界面：它不经本地服务，扩展不会生效。换回录制版后可用。</p> : null}

      <div className="cm-card-line">
        <div className="cm-seg" role="tablist">
          <button aria-selected={view === "installed"} onClick={() => setView("installed")} role="tab" type="button">
            已安装<span className="cm-seg-count">{items.length}</span>
          </button>
          <button aria-selected={view === "market"} onClick={() => setView("market")} role="tab" type="button">
            扩展市场{updates.size ? <span className="cm-seg-count" data-tone="accent">{updates.size} 个更新</span> : null}
          </button>
        </div>
        <span className="cm-spacer" />
        {view === "market" ? (
          <>
            <span className="cm-search-wrap">
              <Search />
              <input
                aria-label="搜索扩展"
                className="cm-search"
                onChange={(event) => setQuery(event.currentTarget.value)}
                placeholder="搜索名称、作者、说明"
                value={query}
              />
            </span>
            <button
              aria-label="刷新市场"
              className="cm-icon"
              disabled={busy !== null}
              onClick={() => {
                setMarket(null);
                void loadMarket();
              }}
              title="刷新市场"
              type="button"
            >
              <RefreshCw className={market === null && !marketError ? "cm-spin" : undefined} />
            </button>
          </>
        ) : null}
      </div>

      {view === "installed" ? (
        <>
          <p className="cm-toggle-desc">扩展在官方脚本之前运行，能读到页面里的全部内容。只装自己写的或信得过的包。</p>
          {items.map((item) => {
            const update = updates.get(item.id);
            const running = extensionRuntimeNote(item);
            return (
              <section className="cm-card" key={item.id}>
                <div className="cm-toggle-row">
                  <span className="cm-toggle-text">
                    <span className="cm-card-line">
                      <strong className="cm-ext-name">{item.name}</strong>
                      {item.version ? <span className="cm-tag cm-mono">v{item.version}</span> : null}
                      {item.builtin ? <span className="cm-tag">内置</span> : null}
                      {item.format === "codexpp" ? <span className="cm-tag" data-tone="accent">拓展包</span> : null}
                      {item.capabilities.includes("backend") ? <span className="cm-tag">带后台</span> : null}
                    </span>
                    {item.error ? (
                      <span className="cm-warn-text cm-ext-desc">清单有问题：{item.error}</span>
                    ) : (
                      <span className="cm-toggle-desc cm-ext-desc">{item.description || "没有说明"}</span>
                    )}
                    {running ? <span className="cm-ext-note" data-tone={running.tone}>{running.text}</span> : null}
                    {item.notes.map((note) => <span className="cm-ext-note" data-tone="muted" key={note}>{note}</span>)}
                  </span>
                  <label aria-label={item.name} className="cm-switch-wrap">
                    <input
                      checked={item.enabled}
                      disabled={busy !== null || (Boolean(item.error) && !item.enabled)}
                      onChange={(event) => void toggle(item, event.currentTarget.checked)}
                      type="checkbox"
                    />
                    <span aria-hidden="true" className="cm-switch" />
                  </label>
                </div>
                <div className="cm-card-line cm-toggle-desc">
                  <span className="cm-mono">{item.id}</span>
                  {item.author ? <span>· {item.author}</span> : null}
                  <span className="cm-spacer" />
                  {item.configSchema.length ? (
                    <button
                      aria-expanded={configOpen === item.id}
                      className="cm-btn cm-btn-small"
                      onClick={() => setConfigOpen(configOpen === item.id ? null : item.id)}
                      type="button"
                    >
                      <SlidersHorizontal />配置
                    </button>
                  ) : null}
                  {update ? (
                    <button className="cm-btn cm-btn-small cm-btn-primary" disabled={busy !== null} onClick={() => void install(update, true)} type="button">
                      {busy === `install:${item.id}` ? <Loader2 className="cm-spin" /> : <Download />}更新到 {update.version}
                    </button>
                  ) : null}
                  {item.builtin ? null : (
                    <button className="cm-btn cm-btn-small cm-btn-danger" disabled={busy !== null} onClick={() => void remove(item)} type="button">
                      <Trash2 />删除
                    </button>
                  )}
                </div>
                {configOpen === item.id && item.configSchema.length ? (
                  <ExtensionConfig
                    busy={busy !== null}
                    item={item}
                    onNotice={onNotice}
                    onSave={(values) => void call(`config:${item.id}`, "claude_local_extension_config", { id: item.id, values })}
                  />
                ) : null}
              </section>
            );
          })}
          <p className="cm-toggle-desc">
            支持页面扩展（<code className="cm-mono">manifest.json</code> 或 <code className="cm-mono">.zip</code>）以及 Codex++ 拓展包（<code className="cm-mono">codexpp.json</code>）。
          </p>
        </>
      ) : (
        <>
          {marketError ? (
            <div className="cm-card">
              <span className="cm-warn-text">{marketError}</span>
              <div className="cm-row-actions">
                <button className="cm-btn cm-btn-small" onClick={() => void loadMarket()} type="button"><RefreshCw />重试</button>
              </div>
            </div>
          ) : market === null ? (
            <div className="cm-placeholder cm-market-loading"><Loader2 className="cm-spin" /></div>
          ) : !shown.length ? (
            <p className="cm-toggle-desc">{needle ? "没有找到匹配的扩展。" : "市场里还没有扩展。"}</p>
          ) : (
            shown.map((entry) => {
              const local = installed.get(entry.id);
              const label = `install:${entry.id}`;
              return (
                <section className="cm-card" key={`${entry.repo}/${entry.id}`}>
                  <div className="cm-card-line">
                    <strong className="cm-ext-name">{entry.name}</strong>
                    <span className="cm-tag cm-mono">v{entry.version}</span>
                    {entry.source === "official" ? (
                      <span className="cm-tag" data-tone="ok"><ShieldCheck />官方审核</span>
                    ) : (
                      <span className="cm-tag">社区</span>
                    )}
                    {entry.source === "community" && entry.stars ? (
                      <span className="cm-toggle-desc"><Star className="cm-star" />{entry.stars}</span>
                    ) : null}
                    <span className="cm-spacer" />
                    {local?.builtin ? (
                      <span className="cm-tag">已内置</span>
                    ) : updates.has(entry.id) ? (
                      <button className="cm-btn cm-btn-small cm-btn-primary" disabled={busy !== null} onClick={() => void install(entry, true)} type="button">
                        {busy === label ? <Loader2 className="cm-spin" /> : <Download />}更新到 {entry.version}
                      </button>
                    ) : local ? (
                      <span className="cm-tag" data-tone="ok"><Check />已安装</span>
                    ) : (
                      <button className="cm-btn cm-btn-small cm-btn-primary" disabled={busy !== null} onClick={() => void install(entry, false)} type="button">
                        {busy === label ? <Loader2 className="cm-spin" /> : <Download />}安装
                      </button>
                    )}
                  </div>
                  <span className="cm-toggle-desc cm-ext-desc">{entry.description || "没有说明"}</span>
                  <div className="cm-card-line cm-toggle-desc">
                    <span className="cm-mono">{entry.id}</span>
                    {entry.author ? <span>· {entry.author}</span> : null}
                    <span className="cm-spacer" />
                    <button className="cm-link" onClick={() => openPage(entry.url)} title={entry.url} type="button">{entry.repo}</button>
                  </div>
                </section>
              );
            })
          )}
          <p className="cm-toggle-desc">
            「官方审核」扩展收在 claude-mom-extensions 仓库里；「社区」扩展来自作者自己的仓库，安装前请确认来源。
            <button className="cm-link" onClick={() => openPage(MARKET_REPO_URL)} style={{ marginLeft: 6 }} type="button">了解上架方式</button>
          </p>
        </>
      )}
    </div>
  );
}

type ModelState = { modelReady: boolean; phase?: string; completedBytes?: number; totalBytes?: number; message?: string };

function RemoteControlSection({ config, disabled, running, onConfigure }: {
  config: ClaudeConfig;
  disabled: boolean;
  running: boolean;
  onConfigure: (patch: Partial<ClaudeConfig>) => void;
}) {
  const [info, setInfo] = useState<RemoteControlInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const enabled = config.remoteControl === true;

  const refresh = useCallback(async () => {
    if (!enabled || !running) {
      setInfo(null);
      return;
    }
    setLoading(true);
    try {
      const result = await invoke<CommandResult<RemoteControlInfo>>("claude_local_remote_info");
      if (isOk(result)) setInfo(result);
    } catch {
      setInfo(null);
    } finally {
      setLoading(false);
    }
  }, [enabled, running]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const qr = useMemo(() => {
    if (!info?.enabled || !info.url) return null;
    try {
      return qrSvgData(info.url, 2);
    } catch {
      return null;
    }
  }, [info?.enabled, info?.url]);

  const copyUrl = async () => {
    if (!info?.url) return;
    try {
      await navigator.clipboard.writeText(info.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  const onlineEnvs = (info?.environments ?? []).filter((env) => env.online).length;
  const sessionCount = info?.sessions?.length ?? 0;

  return (
    <FeatureCard
      badge="PWA 扫码"
      badgeTone={enabled ? "accent" : undefined}
      checked={enabled}
      desc="在本地接管 Claude Remote Control / Dispatch 桥接，手机浏览器扫码即可发任务、看实时输出并审批工具权限。"
      disabled={disabled}
      icon={<Smartphone />}
      onChange={(next) => onConfigure({ remoteControl: next })}
      title="手机遥控（实验）"
    >
      {enabled ? (
        <>
          <Toggle
            checked={config.remoteControlLan ?? true}
            detail="开：监听 0.0.0.0，同 Wi-Fi 或 Tailscale 手机扫码直连；关：仅监听 127.0.0.1 配合自建隧道。"
            disabled={disabled}
            label="允许局域网扫码连接"
            onChange={(next) => onConfigure({ remoteControlLan: next })}
          />
          <Field hint="留 0 自动分配端口；配置 Tailscale 或隧道转发时可固定端口（如 8787）。" label="遥控端口">
            <input
              defaultValue={String(config.remoteControlPort ?? 0)}
              disabled={disabled}
              key={String(config.remoteControlPort ?? 0)}
              max={65535}
              min={0}
              onBlur={(event) => {
                const parsed = Number.parseInt(event.currentTarget.value, 10);
                const next = Number.isFinite(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : 0;
                if (next !== (config.remoteControlPort ?? 0)) onConfigure({ remoteControlPort: next });
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              type="number"
            />
          </Field>
          {running && info?.enabled && info.url ? (
            <div className="cm-remote-box">
              {qr ? (
                <svg
                  aria-label="手机遥控配对二维码"
                  className="cm-remote-qr"
                  shapeRendering="crispEdges"
                  viewBox={`0 0 ${qr.viewBoxSize} ${qr.viewBoxSize}`}
                >
                  <rect fill="#ffffff" height={qr.viewBoxSize} width={qr.viewBoxSize} x={0} y={0} />
                  <path d={qr.path} fill="#111111" />
                </svg>
              ) : null}
              <div className="cm-remote-meta">
                <div className="cm-row-actions">
                  <span className="cm-tag" data-tone="ok">在线环境 {onlineEnvs}</span>
                  <span className="cm-tag">远程会话 {sessionCount}</span>
                </div>
                <code className="cm-remote-link">{info.url}</code>
                <div className="cm-row-actions">
                  <button className="cm-btn cm-btn-small" onClick={() => void copyUrl()} type="button">
                    {copied ? <Check /> : <Copy />}{copied ? "已复制" : "复制配对链接"}
                  </button>
                  <button className="cm-btn cm-btn-small" disabled={loading} onClick={() => void refresh()} type="button">
                    <RefreshCw className={loading ? "cm-spin" : undefined} />刷新配对码
                  </button>
                </div>
                <span className="cm-toggle-desc">配对链接为一次性凭证；扫码后可「添加到主屏幕」作为 App 使用，所有工具权限需人工审批。</span>
              </div>
            </div>
          ) : (
            <span className="cm-toggle-desc">
              {running ? "正在读取配对信息，若刚打开开关请重新启动 Claude 使新配置生效。" : "启动 Claude 本地服务后，这里会自动生成扫码配对二维码。"}
            </span>
          )}
        </>
      ) : null}
    </FeatureCard>
  );
}

function VoiceModel({ onReady }: { onReady: () => void }) {
  const [state, setState] = useState<ModelState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      setState(await invoke<ModelState>("dictation_local_model_status"));
    } catch (cause) {
      setError(errorText(cause));
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const downloading = state?.phase === "downloading";
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(() => void refresh(), 1000);
    return () => clearInterval(timer);
  }, [downloading, refresh]);
  const download = async () => {
    setError(null);
    setState((current) => ({ ...(current ?? { modelReady: false }), phase: "downloading", completedBytes: 0 }));
    try {
      const result = await invoke<CommandResult<ModelState>>("download_dictation_local_model");
      if (!isOk(result)) setError(result.message);
      else onReady();
    } catch (cause) {
      setError(errorText(cause));
    }
    await refresh();
  };
  if (!state) return null;
  const percent = state.totalBytes ? Math.min(100, Math.round(((state.completedBytes ?? 0) / state.totalBytes) * 100)) : 0;
  return (
    <div className="cm-voice-model">
      <span className="cm-field-hint">
        {state.modelReady ? "本地语音模型（SenseVoice）已就绪。" : downloading ? `正在下载 SenseVoice 模型… ${percent}%` : "需要先下载本地 SenseVoice 语音模型（约 230MB）。"}
        {error ? ` ${error}` : ""}
      </span>
      {!state.modelReady && !downloading ? (
        <button className="cm-btn cm-btn-small cm-btn-primary" onClick={() => void download()} type="button">
          <Download />下载模型
        </button>
      ) : null}
      {downloading ? <Loader2 className="cm-spin" /> : null}
    </div>
  );
}

function DesktopBehaviorSection({ config, disabled, onConfigure, onNotice }: {
  config: ClaudeConfig;
  disabled: boolean;
  onConfigure: (patch: Partial<ClaudeConfig>) => void;
  onNotice: (text: string, tone?: "ok" | "error") => void;
}) {
  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [savingAutostart, setSavingAutostart] = useState(false);

  useEffect(() => {
    void invoke<CommandResult<AutostartStatus>>("claude_mom_autostart_status")
      .then((result) => {
        if (isOk(result)) setAutostart({ supported: result.supported, enabled: result.enabled });
      })
      .catch(() => {});
  }, []);

  const toggleAutostart = async (enabled: boolean) => {
    setSavingAutostart(true);
    try {
      const result = await invoke<CommandResult<AutostartStatus>>("claude_mom_set_autostart", { enabled });
      setAutostart({ supported: result.supported, enabled: result.enabled });
      if (result.message) onNotice(result.message, isOk(result) ? "ok" : "error");
    } catch (cause) {
      onNotice(errorText(cause), "error");
    } finally {
      setSavingAutostart(false);
    }
  };

  return (
    <section className="cm-card">
      <span className="cm-card-label">启动与接管</span>
      <Toggle
        checked={config.autoTakeover === true}
        detail="ClaudeMom 驻留托盘时，直接双击桌面 / 程序坞的 Claude 图标会自动关闭原版并用本地服务重拉；想临时用官方账号时关闭此开关即可。"
        disabled={disabled}
        label="自动接管 Claude Desktop"
        onChange={(next) => onConfigure({ autoTakeover: next })}
      />
      {autostart?.supported ? (
        <Toggle
          checked={autostart.enabled}
          detail="登录系统后静默在托盘后台启动 ClaudeMom，配合「自动接管」开机直接双击官方图标即可生效。"
          disabled={savingAutostart}
          label="开机自动启动"
          onChange={(next) => void toggleAutostart(next)}
        />
      ) : null}
      <Toggle
        checked={config.importCliSessions ?? true}
        detail="启动 Claude 前，把终端、BaoCode 等命令行里创建的会话同步进左侧列表（已存在或删过的不会重复加）。"
        disabled={disabled}
        label="显示命令行会话"
        onChange={(next) => onConfigure({ importCliSessions: next })}
      />
      <Toggle
        checked={config.hideUnroutedModels ?? true}
        detail="隐藏 Claude 自带但上游池里没有对应路由的模型条目（选中后本来也会映射为默认模型）。"
        disabled={disabled}
        label="只显示上游的模型"
        onChange={(next) => onConfigure({ hideUnroutedModels: next })}
      />
    </section>
  );
}

function SystemSettings({ status, busy, onConfigure, onAction, onNotice }: {
  status: ClaudeStatus | null;
  busy: string | null;
  onConfigure: (patch: Partial<ClaudeConfig>) => void;
  onAction: (action: ClaudeAction) => void;
  onNotice: (text: string, tone?: "ok" | "error") => void;
}) {
  if (!status) return <div className="cm-placeholder"><Loader2 className="cm-spin" /></div>;
  const vis = settingsVisibility(status);
  const config = status.config;
  const disabled = busy !== null || !status.supported;
  const displayName = (config.displayName || "").trim() || "Local User";
  const displayEmail = (config.email || "").trim() || "local@claude.local";
  const displayPlan = (config.plan || "ultra").toUpperCase();

  const textField = (key: "displayName" | "email", placeholder: string, label: string, type = "text") => (
    <Field label={label}>
      <input
        defaultValue={config[key] ?? ""}
        disabled={disabled}
        key={config[key] ?? ""}
        onBlur={(event) => {
          if (event.currentTarget.value !== (config[key] ?? "")) onConfigure({ [key]: event.currentTarget.value });
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
        placeholder={placeholder}
        type={type}
      />
    </Field>
  );

  return (
    <div className="cm-settings">
      <PageHead
        badge="所有上游通用"
        hint={vis.fullMode ? "界面模式、自动接管、命令行会话共享、本地模拟账号外观与证书管理。" : "Linux 下目前仅支持 3p 网关模式。"}
        title="设置"
      />

      <section className="cm-card">
        {vis.fullMode ? (
          <>
            <span className="cm-card-label">运行模式</span>
            <div className="cm-mode-grid">
              <button
                aria-pressed={!config.threePMode}
                className="cm-mode-option"
                disabled={disabled}
                onClick={() => onConfigure({ threePMode: false })}
                type="button"
              >
                <strong>录制版（登录模式）<span className="cm-tag" data-tone="accent">推荐</span></strong>
                <span>模拟已登录账号，支持完整中文界面、离线语音、电脑控制、页面扩展与 18.x 能力解锁。</span>
              </button>
              <button
                aria-pressed={Boolean(config.threePMode)}
                className="cm-mode-option"
                disabled={disabled}
                onClick={() => onConfigure({ threePMode: true })}
                type="button"
              >
                <strong>本机版（第三方 3P）</strong>
                <span>使用安装包自带原生界面直连本地推理代理，无需信任本地证书；目前只有英文且无账号相关能力。</span>
              </button>
            </div>
            {vis.recordedMode && (status.templates?.length ?? 0) > 1 ? (
              <Field hint="录制时的 claude.ai 版本（接口数据 + 页面外壳）；新版异常时可切回旧版。" label="录制版本">
                <select
                  disabled={disabled}
                  onChange={(event) => onConfigure({ template: event.currentTarget.value })}
                  value={status.templates?.some((template) => template.build === config.template) ? config.template : ""}
                >
                  <option value="">最新（{templateLabel(status.templates![0])}）</option>
                  {status.templates!.map((template) => <option key={template.build} value={template.build}>{templateLabel(template)}</option>)}
                </select>
              </Field>
            ) : null}
          </>
        ) : (
          <>
            <div className="cm-card-head">
              <span className="cm-card-label">运行模式</span>
              <span className="cm-tag" data-tone="ok">已启用</span>
            </div>
            <div className="cm-card-line">
              <strong>{LINUX_MODE_LABEL}</strong>
            </div>
            <span className="cm-toggle-desc">使用安装包自带原生界面直连本地推理代理，无需信任本地证书。</span>
          </>
        )}
      </section>

      {vis.desktopBehavior ? (
        <DesktopBehaviorSection config={config} disabled={disabled} onConfigure={onConfigure} onNotice={onNotice} />
      ) : null}

      {vis.sessions ? (
        <section className="cm-card">
          <span className="cm-card-label">会话与 Claude Code</span>
          <Toggle
            checked={config.codeShareHome ?? true}
            detail="开：Code 页签和命令行共用 ~/.claude（会话、MCP、插件同一份；~/.claude/settings.json 里的接口地址优先）。关：用独立目录，走这里选的上游。"
            disabled={disabled}
            label="和命令行共用 ~/.claude"
            onChange={(next) => onConfigure({ codeShareHome: next })}
          />
          <Toggle
            checked={config.sessionSync === true}
            detail="启动前自动同步 3P 本机模式与完整录制模式的 Code 会话记录。"
            disabled={disabled}
            label="同步 3p 模式的会话"
            onChange={(next) => onConfigure({ sessionSync: next })}
          />
          <div className="cm-row-actions">
            <button className="cm-btn cm-btn-small" disabled={disabled || status.claudeRunning} onClick={() => onAction("sync_sessions")} type="button">
              立即同步会话
            </button>
          </div>
        </section>
      ) : null}

      {vis.accountAppearance ? (
        <section className="cm-card">
          <span className="cm-card-label">模拟账号外观</span>
          <div className="cm-account-preview">
            <span className="cm-avatar">{displayName.slice(0, 1).toUpperCase()}</span>
            <div className="cm-account-meta">
              <strong>{displayName}</strong>
              <span>{displayEmail}</span>
            </div>
            <span className="cm-tag" data-tone="accent">{displayPlan}</span>
          </div>
          <div className="cm-form">
            {textField("displayName", "Local User", "用户名")}
            {textField("email", "local@claude.local", "邮箱", "email")}
            <Field hint="只影响 Claude 界面内显示的套餐徽章与本地档位，下次启动生效。" label="套餐档位">
              <select disabled={disabled} onChange={(event) => onConfigure({ plan: event.currentTarget.value })} value={config.plan || "ultra"}>
                {["free", "pro", "max", "ultra"].map((plan) => (
                  <option key={plan} value={plan}>{plan[0].toUpperCase() + plan.slice(1)}</option>
                ))}
              </select>
            </Field>
          </div>
        </section>
      ) : null}

      {vis.certificates ? (
        <section className="cm-card">
          <div className="cm-card-head">
            <span className="cm-card-label">本地根证书</span>
            <span className="cm-tag" data-tone={status.caTrusted ? "ok" : "warn"}>
              {status.caTrusted ? "已信任" : status.caReady ? "未信任" : "未准备"}
            </span>
          </div>
          <span className="cm-toggle-desc">本地兼容服务仅在本机环回接管 Claude Desktop 的账号与功能接口，证书随时可取消信任。</span>
          <div className="cm-row-actions">
            {!status.caReady ? (
              <button className="cm-btn cm-btn-small" disabled={busy !== null} onClick={() => onAction("prepare")} type="button">生成证书</button>
            ) : null}
            {status.caTrusted ? (
              <button className="cm-btn cm-btn-small cm-btn-danger" disabled={busy !== null} onClick={() => onAction("untrust")} type="button">取消信任</button>
            ) : (
              <button className="cm-btn cm-btn-small cm-btn-primary" disabled={busy !== null} onClick={() => onAction("trust")} type="button">
                <ShieldCheck />信任本地证书
              </button>
            )}
          </div>
        </section>
      ) : null}
    </div>
  );
}
