//! 原版 Claude Desktop 的本地兼容服务：macOS / Windows 提供完整功能模式与 3p 网关，Linux 提供 3p 网关模式；
//! 负责运行时资源、代理进程、Profile 切换与启动 / 停止。上游、设置、听写服务由宿主提供（见 [`crate::host::Host`]）。

#[cfg(test)]
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "linux")]
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::host::{Upstream, host};
use crate::settings::ClaudeLocalSettings;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(any(not(target_os = "linux"), test))]
mod full_mode;
#[cfg(not(target_os = "linux"))]
use full_mode::desktop::{
    ca_trusted, executable, gracefully_close_desktop_pids, is_our_proxy, launch_original,
    prepare_dictation, quit_claude_with_proxy, ready_port, reap_orphan_proxies, recorded_data_dir,
    source_supported, spawn_detached, sync_model_compact_windows, terminate_pid, trust_ca,
    untrust_ca,
};
#[cfg(windows)]
use full_mode::desktop::{ca_trusted_machine, trust_ca_machine};
#[cfg(not(target_os = "linux"))]
use full_mode::remove_managed_egress_config_libraries;
#[cfg(test)]
use full_mode::{
    CONFIG_LIBRARY_BACKUP, EGRESS_CONFIG_ID, SWITCH_STATE_FILE, apply_code_dir,
    apply_egress_proxy_config, apply_real_profile, apply_real_profile_one_p, ca_thumbprint,
    claude_pids_on_proxy, desktop_config_paths, generate_ca, is_managed_egress_config_library,
    local_launch_args, merge_legacy_full_code_dir, proxy_flag, recover_orphan_config_library,
    set_node_proxy_environment, switch_state_path, sync_quick_write_preference,
    via_launch_services, write_model_compact_windows,
};
#[cfg(any(not(target_os = "linux"), test))]
use full_mode::{
    TEMPLATE_ASSETS, ca_ready, has_managed_desktop, is_managed_gateway_library, prepare_ca,
    processes_use_proxy, remove_unlisted, restore_real_profile, resume_port, template_versions,
    unmanaged_desktop_pids,
};

const HEALTH_PATH: &str = "/__codex_claude_local/health";
#[cfg(not(target_os = "linux"))]
const REMOTE_INFO_PATH: &str = "/__codex_claude_local/remote";
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const START_TIMEOUT: Duration = Duration::from_secs(12);
#[cfg(not(target_os = "linux"))]
const DICTATION_PREPARE_TIMEOUT: Duration = Duration::from_secs(90);
static OPERATION: Mutex<()> = Mutex::new(());
#[cfg(target_os = "linux")]
static PREPARING_EXIT: AtomicBool = AtomicBool::new(false);

type OperationGuard = std::sync::MutexGuard<'static, ()>;

fn lock_operation() -> OperationGuard {
    OPERATION.lock().unwrap_or_else(|error| error.into_inner())
}

fn try_lock_operation() -> Result<OperationGuard> {
    OPERATION
        .try_lock()
        .map_err(|_| anyhow::anyhow!("另一项 Claude 本地服务操作正在进行"))
}

#[cfg(any(not(target_os = "linux"), test))]
fn all_assets() -> impl Iterator<Item = &'static (&'static str, &'static [u8])> {
    GATEWAY_ASSETS
        .iter()
        .chain(FULL_MODE_ONLY_ASSETS.iter())
        .chain(TEMPLATE_ASSETS.iter())
        .chain(crate::extensions::BUILTIN.iter())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateVersion {
    pub build: String,
    pub built_at: Option<u64>,
}

// 网关只加载四个模块。原版完整模式包含这四项和下面的页面资源。
#[cfg(test)]
mod asset_tests;

pub(crate) const GATEWAY_ASSETS: &[(&str, &[u8])] = &[
    ("proxy.mjs", include_bytes!("../runtime/proxy.mjs")),
    ("runtime.mjs", include_bytes!("../runtime/runtime.mjs")),
    ("gateway.mjs", include_bytes!("../runtime/gateway.mjs")),
    ("responses.mjs", include_bytes!("../runtime/responses.mjs")),
];

#[cfg(any(not(target_os = "linux"), test))]
const FULL_MODE_ONLY_ASSETS: &[(&str, &[u8])] = &[
    (
        "page-shim.js",
        include_bytes!("../assets/localization/page-shim.js"),
    ),
    (
        "official-assets.mjs",
        include_bytes!("../runtime/official-assets.mjs"),
    ),
    (
        "extensions.mjs",
        include_bytes!("../runtime/extensions.mjs"),
    ),
    (
        "page-api.mjs",
        include_bytes!("../runtime/page-api.mjs"),
    ),
    (
        "ext-backend.mjs",
        include_bytes!("../runtime/ext-backend.mjs"),
    ),
    (
        "ext-backend-runner.mjs",
        include_bytes!("../runtime/ext-backend-runner.mjs"),
    ),
    (
        "conversation-service.mjs",
        include_bytes!("../runtime/conversation-service.mjs"),
    ),
    (
        "rpc.mjs",
        include_bytes!("../runtime/rpc.mjs"),
    ),
    (
        "plugins.mjs",
        include_bytes!("../runtime/plugins.mjs"),
    ),
    (
        "connectors.mjs",
        include_bytes!("../runtime/connectors.mjs"),
    ),
    (
        "projects.mjs",
        include_bytes!("../runtime/projects.mjs"),
    ),
    (
        "skills.mjs",
        include_bytes!("../runtime/skills.mjs"),
    ),
    (
        "artifacts.mjs",
        include_bytes!("../runtime/artifacts.mjs"),
    ),
    (
        "frame-worker-host.mjs",
        include_bytes!("../runtime/frame-worker-host.mjs"),
    ),
    (
        "artifact-page-enhance.js",
        include_bytes!("../runtime/artifact-page-enhance.js"),
    ),
    (
        "artifacts-mcp-stdio.mjs",
        include_bytes!("../runtime/artifacts-mcp-stdio.mjs"),
    ),
    (
        "remote-bridge.mjs",
        include_bytes!("../runtime/remote-bridge.mjs"),
    ),
    (
        "remote-ui.html",
        include_bytes!("../runtime/remote-ui.html"),
    ),
    (
        "demo/index.html",
        include_bytes!("../runtime/demo/index.html"),
    ),
    (
        "scripts/patch-dictation-start.mjs",
        include_bytes!("../runtime/scripts/patch-dictation-start.mjs"),
    ),
    (
        "scripts/patch-dictation-drain.mjs",
        include_bytes!("../runtime/scripts/patch-dictation-drain.mjs"),
    ),
    (
        "catalogs/zh-Hans.json",
        include_bytes!("../assets/localization/catalogs/zh-Hans.json"),
    ),
    (
        "catalogs/dynamic/zh-Hans.json",
        include_bytes!("../assets/localization/catalogs/dynamic/zh-Hans.json"),
    ),
    (
        "catalogs/zh-Hans.overrides.json",
        include_bytes!("../assets/localization/catalogs/zh-Hans.overrides.json"),
    ),
    (
        "page-state.mjs",
        include_bytes!("../runtime/page-state.mjs"),
    ),
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLocalStatus {
    pub supported: bool,
    pub source_app: String,
    pub version: String,
    pub claude_running: bool,
    pub running: bool,
    /// Claude 还挂在本机代理上（哪怕代理进程已经退了）：这种「半开」状态要能按停止收尾。
    pub local_process: bool,
    /// 本宿主仍需恢复之前切换的 Profile。
    pub pending_profile_restore: bool,
    pub connected: bool,
    pub port: Option<u16>,
    pub ca_ready: bool,
    pub ca_trusted: bool,
    pub ca_machine_supported: bool,
    pub ca_machine_trusted: bool,
    /// 内嵌的录制版本，新的在前；设置里的 `template` 为空时用第一个。
    pub templates: Vec<TemplateVersion>,
    pub node_available: bool,
    pub dictation_ready: bool,
    pub config: ClaudeLocalSettings,
    pub models: Vec<String>,
    /// 当前默认模型实际下发的窗口（供应商声明值）；`None` 表示未声明，Claude 按 200k 处理。
    pub context_window: Option<u64>,
    /// 因为窗口比默认模型小、没有列给 Claude 的模型。
    pub hidden_models: Vec<String>,
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub warning_is_upstream: bool,
    pub needs_restart: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLocalResult {
    pub status: ClaudeLocalStatus,
    pub message: String,
}

#[cfg(target_os = "linux")]
type PlatformLaunch = linux::GatewayLaunch;
#[cfg(not(target_os = "linux"))]
type PlatformLaunch = ();

#[cfg(target_os = "linux")]
type PlatformRuntime = linux::ProxyLease;
#[cfg(not(target_os = "linux"))]
type PlatformRuntime = ();

struct BackendLaunch {
    port: Option<u16>,
    start_hash: String,
    platform: PlatformLaunch,
}

struct BackendRuntime {
    child: Child,
    stdin: Option<ChildStdin>,
    port: u16,
    instance_id: String,
    config_hash: String,
    #[cfg(not(target_os = "linux"))]
    gateway_token: String,
    gateway_only: bool,
    platform: PlatformRuntime,
}

fn runtime_slot() -> &'static Mutex<Option<BackendRuntime>> {
    static SLOT: OnceLock<Mutex<Option<BackendRuntime>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

pub(crate) fn root_dir() -> PathBuf {
    host().state_dir().join("claude-local")
}

#[cfg(not(target_os = "linux"))]
fn home_dir() -> PathBuf {
    crate::user_dirs::BaseDirs::new()
        .map(|base| base.home_dir().to_path_buf())
        .unwrap_or_default()
}

/// 原版 Claude 本地模式支持的平台：macOS 与 Windows。
#[cfg(not(target_os = "linux"))]
fn platform_supported() -> bool {
    crate::capabilities::FULL_MODE_PLATFORM
}

/// Windows 上解析 Claude.exe 要走 PowerShell 查 Appx 包，冷启动很慢（status 每 3 秒
/// 轮询），结果做进程内缓存：缓存路径已不存在且不是 MSIX 路径时才重新解析。
#[cfg(target_os = "windows")]
fn source_app() -> PathBuf {
    static CACHE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let mut slot = cache.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(path) = slot.as_ref()
        && (path.is_file() || crate::desktop::is_claude_msix_path(path))
    {
        return path.clone();
    }
    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join("AppData/Local"));
    let fallback = local.join(r"Programs\Claude\Claude.exe");
    let resolved = crate::desktop::source_app(
        Instant::now() + Duration::from_secs(12),
    )
    .unwrap_or(fallback);
    *slot = Some(resolved.clone());
    resolved
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn source_app() -> PathBuf {
    let system = PathBuf::from("/Applications/Claude.app");
    if system.is_dir() {
        system
    } else {
        home_dir().join("Applications/Claude.app")
    }
}

/// 官方应用自带的页面资源目录：macOS 在应用包内，Windows 在 exe 旁边的 `resources/`。
#[cfg(not(target_os = "linux"))]
fn desktop_resources(source: &Path) -> PathBuf {
    if cfg!(windows) {
        source
            .parent()
            .map(|dir| dir.join("resources"))
            .unwrap_or_default()
    } else {
        source.join("Contents/Resources")
    }
}

pub fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// 完整功能模式里内置 Claude Code 的配置目录（`CLAUDE_CONFIG_DIR`，会话记录在它的 `projects/` 下）。
///
/// Desktop 左侧的会话列表存在真实 Claude profile 里，Codex++ 与 ClaudeMom 共用同一份；会话记录也必须共用，
/// 否则在一个程序里建的会话到另一个里打不开（一直显示「此页面加载时间比平时更长」）。
/// 所以放在两个程序的状态目录之外；拿不到家目录时退回各自状态目录里的旧位置。
#[cfg(any(not(target_os = "linux"), test))]
fn full_code_dir(root: &Path) -> PathBuf {
    shared_full_code_dir().unwrap_or_else(|| root.join("claude-code"))
}

#[cfg(any(not(target_os = "linux"), test))]
fn shared_full_code_dir() -> Option<PathBuf> {
    crate::user_dirs::BaseDirs::new()
        .map(|dirs| dirs.home_dir().join(".claude-desktop-local").join("claude-code"))
}

/// 这次启动 Code 页签是否和命令行共用 `~/.claude`。
#[cfg(not(target_os = "linux"))]
fn code_share_home(config: &ClaudeLocalSettings) -> bool {
    config
        .code_share_home
        .unwrap_or_else(|| host().default_code_share_home())
}

/// 完整功能模式的会话记录在哪些配置目录里找（会话同步用）：共用时就是 `~/.claude`。
#[cfg(not(target_os = "linux"))]
fn full_mode_code_dirs(root: &Path, config: &ClaudeLocalSettings) -> Vec<PathBuf> {
    let home = home_dir().join(".claude");
    if code_share_home(config) {
        vec![home]
    } else {
        vec![full_code_dir(root), home]
    }
}

fn private_file(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    private_file(path)?.write_all(bytes)?;
    Ok(())
}

/// 第三方模式下本程序写进 `Claude-3p/configLibrary` 的那份配置：固定 id，`_meta.json` 带标记，
/// 还原时只删带标记的（用户自己的或别的工具写的 configLibrary 一律先挪开、事后放回）。
pub(crate) const GATEWAY_CONFIG_ID: &str = "00000000-0000-4000-8000-636c6175646d";
pub(crate) const GATEWAY_CONFIG_MARKER: &str = "claudeMomGateway";

pub(crate) fn gateway_meta() -> Value {
    json!({"appliedId":GATEWAY_CONFIG_ID,"entries":[{"id":GATEWAY_CONFIG_ID,"name":"ClaudeMom"}],GATEWAY_CONFIG_MARKER:true})
}

/// Claude 第三方模式的推理配置：推理走本地服务（它按上游 Key 校验，带上两种认证头、
/// 换算模型名、去掉 diagnostics 再转给上游），模型列表照上游的来，带显示名。
fn gateway_config_entry(port: u16, upstream: &Upstream) -> Value {
    let mut names: Vec<&str> = Vec::new();
    for model in std::iter::once(&upstream.default_model).chain(upstream.models.iter()) {
        let model = model.trim();
        if !model.is_empty() && !names.contains(&model) {
            names.push(model);
        }
    }
    let models: Vec<Value> = names
        .into_iter()
        .map(|model| {
            match upstream
                .model_names
                .get(model)
                .and_then(|value| value["name"].as_str())
                .map(str::trim)
                .filter(|label| !label.is_empty() && *label != model)
            {
                Some(label) => json!({ "name": model, "labelOverride": label }),
                None => json!(model),
            }
        })
        .collect();
    json!({
        "inferenceProvider": "gateway",
        "inferenceGatewayBaseUrl": format!("http://127.0.0.1:{port}"),
        "inferenceGatewayApiKey": upstream.token,
        "inferenceGatewayAuthScheme": "bearer",
        "inferenceModels": models,
        "modelDiscoveryEnabled": false,
        "disableDeploymentModeChooser": true,
        // 3p 本地 TypedArtifact（Design / Slides）与 Chat 面板：开启后由桌面内置 frame-local-worker 提供服务。
        "chatTabEnabled": true,
        "artifactsEnabled": true,
        "artifactsDesignEnabled": true,
        "artifactsSlidesEnabled": true,
        "liveArtifactsEnabled": true,
    })
}

/// 写本程序的第三方模式配置。调用前 `apply_real_profile(.., "3p")` 已把原有的 configLibrary 挪开。
/// 先写配置、最后写带标记的 `_meta.json`：中途失败时目录里没有 meta，Claude 不会用它；
/// 这次新建的目录失败时直接删掉，不留来历不明的空目录。
#[cfg(any(not(target_os = "linux"), test))]
fn write_gateway_library(sets: &[ProfileSet], entry: &Value) -> Result<()> {
    let meta = serde_json::to_vec_pretty(&gateway_meta())?;
    let entry = serde_json::to_vec_pretty(entry)?;
    for (index, set) in sets.iter().enumerate() {
        // 主集合必写；其余集合（Windows 的 MSIX 虚拟化目录）只在 Claude 已经建过时写。
        if index > 0 && !set.three_p.is_dir() {
            continue;
        }
        let library = set.three_p.join("configLibrary");
        if library.exists() && !is_managed_gateway_library(&library) {
            bail!("{} 里还有别的配置，没能挪开，请先退出 Claude 再试", library.display());
        }
        let created = !library.exists();
        let write = || -> Result<()> {
            private_dir(&library)?;
            write_private(&library.join(format!("{GATEWAY_CONFIG_ID}.json")), &entry)?;
            write_private(&library.join("_meta.json"), &meta)?;
            Ok(())
        };
        if let Err(error) = write() {
            if created {
                let _ = fs::remove_dir_all(&library);
            }
            return Err(error.context(format!("无法写入 {}", library.display())));
        }
    }
    Ok(())
}

/// Claude Desktop 的一组 profile 目录：data 放 1p 的 userData（claude_desktop_config.json、Cache、claude-code-sessions），
/// mode 是写 deploymentMode 的 Claude 目录，three_p 是 3p 模式的 userData。macOS 和 Linux 上 data 与 mode 相同。
pub(crate) struct ProfileSet {
    pub(crate) data: PathBuf,
    pub(crate) mode: PathBuf,
    pub(crate) three_p: PathBuf,
}

#[allow(dead_code)] // 各平台只用自身的目录布局，测试覆盖全部分支。
enum ProfilePlatform<'a> {
    MacOs,
    Windows {
        roaming: Option<&'a Path>,
        local: Option<&'a Path>,
    },
    Linux {
        config: &'a Path,
    },
}

fn profile_sets() -> Vec<ProfileSet> {
    #[cfg(target_os = "windows")]
    {
        let roaming = std::env::var_os("APPDATA").map(PathBuf::from);
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        return profile_sets_for(
            ProfilePlatform::Windows {
                roaming: roaming.as_deref(),
                local: local.as_deref(),
            },
            &home_dir(),
        );
    }
    #[cfg(target_os = "linux")]
    {
        let Some(base) = crate::user_dirs::BaseDirs::new() else {
            return Vec::new();
        };
        profile_sets_for(
            ProfilePlatform::Linux {
                config: base.config_dir(),
            },
            base.home_dir(),
        )
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    profile_sets_for(ProfilePlatform::MacOs, &home_dir())
}

/// 纯计算部分：目录由调用方注入，可在 mac 上测 Windows 布局。
///
/// Windows 下第一组是 classic 安装（data 在 `%APPDATA%`，mode/3p 在 `%LOCALAPPDATA%`）；
/// 之后 `%LOCALAPPDATA%\Packages` 里每个 `Claude_*` / `AnthropicPBC.Claude_*` 包
/// （大小写不敏感、排序后）各一组 MSIX 虚拟化目录。APPDATA/LOCALAPPDATA 缺失时
/// 回退 `home\AppData\Roaming|Local`。返回的第一组是主集合。
fn profile_sets_for(platform: ProfilePlatform<'_>, home: &Path) -> Vec<ProfileSet> {
    let (roaming, local) = match platform {
        ProfilePlatform::Windows { roaming, local } => (roaming, local),
        other => {
            let support = match other {
                ProfilePlatform::Linux { config } => config.to_owned(),
                _ => home.join("Library/Application Support"),
            };
            return vec![ProfileSet {
                data: support.join("Claude"),
                mode: support.join("Claude"),
                three_p: support.join("Claude-3p"),
            }];
        }
    };
    let roaming = roaming
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join("AppData").join("Roaming"));
    let local = local
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join("AppData").join("Local"));
    let mut sets = vec![ProfileSet {
        data: roaming.join("Claude"),
        mode: local.join("Claude"),
        three_p: local.join("Claude-3p"),
    }];
    let mut packages: Vec<PathBuf> = fs::read_dir(local.join("Packages"))
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            ["Claude_", "AnthropicPBC.Claude_"].iter().any(|prefix| {
                name.get(..prefix.len())
                    .is_some_and(|value| value.eq_ignore_ascii_case(prefix))
            }) && entry.path().is_dir()
        })
        .map(|entry| entry.path())
        .collect();
    // read_dir 顺序不稳定，排序后结果可复现。
    packages.sort();
    for package in packages {
        let cache = package.join("LocalCache");
        sets.push(ProfileSet {
            data: cache.join("Roaming").join("Claude"),
            mode: cache.join("Local").join("Claude"),
            three_p: cache.join("Local").join("Claude-3p"),
        });
    }
    sets
}

fn write_assets(
    root: &Path,
    assets: impl Iterator<Item = &'static (&'static str, &'static [u8])>,
) -> Result<()> {
    private_dir(root)?;
    for (name, contents) in assets {
        let path = root.join(name);
        if fs::read(&path).is_ok_and(|existing| existing == *contents) {
            continue;
        }
        if let Some(parent) = path.parent() {
            private_dir(parent)?;
        }
        write_private(&path, contents)?;
    }
    Ok(())
}

/// Linux 3p 仅安装代理使用的 JS 模块，不展开录制模板、词表和内置扩展。
#[cfg(target_os = "linux")]
fn install_gateway_assets(root: &Path) -> Result<()> {
    write_assets(root, GATEWAY_ASSETS.iter())
}

#[cfg(any(not(target_os = "linux"), test))]
fn install_assets(root: &Path) -> Result<()> {
    write_assets(root, all_assets())?;
    // 信任标记：代理据此确认旁边的 mock/ 是我们安装的内嵌模板（而非来路不明的数据）。
    if !TEMPLATE_ASSETS.is_empty() {
        write_private(
            &root.join("mock/.codex-plus-template"),
            b"codex-plus mock template\n",
        )?;
    }
    // 清掉不再内嵌的旧东西：旧版的平铺模板（mock/bootstrap.json 等）和已经下架的录制版本。
    let embedded: std::collections::HashSet<String> = template_versions().into_iter().map(|v| v.build).collect();
    if let Ok(entries) = fs::read_dir(root.join("mock")) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || embedded.contains(&name) {
                continue;
            }
            let path = entry.path();
            let _ = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
        }
    }
    // 内置扩展目录只放随程序打包的那几个：下架的、多出来的文件一并清掉。
    let builtin_dir = root.join(crate::extensions::BUILTIN_DIR);
    let shipped: std::collections::HashSet<PathBuf> =
        crate::extensions::BUILTIN.iter().map(|(name, _)| root.join(name)).collect();
    remove_unlisted(&builtin_dir, &shipped);
    Ok(())
}

// 这些探测命令只输出短状态；所有等待均有上限，避免系统工具卡住管理器。
fn probe(command: &mut Command, timeout: Duration) -> Result<(bool, Vec<u8>)> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("无法运行 Claude 本地服务检查")?;
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            let mut bytes = Vec::new();
            if let Some(stdout) = child.stdout.take() {
                stdout.take(64 * 1024).read_to_end(&mut bytes)?;
            }
            return Ok((status.success(), bytes));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("Claude 本地服务检查超时");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(any(target_os = "macos", windows))]
fn checked(command: &mut Command, timeout: Duration, message: &str) -> Result<()> {
    ensure!(probe(command, timeout)?.0, "{message}");
    Ok(())
}

/// 统一建 Command：Windows 上不为控制台程序（node、openssl 等）弹黑色终端窗口。
fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::CREATE_NO_WINDOW);
    }
    command
}

/// 第一个能跑本地服务的 Node（要有全局 `fetch` 和 `WebSocket`，即 Node 22+）。
/// 逐个检查：系统里装的 Node 太旧时，退回下一个候选，而不是直接报「找不到 Node」。
fn node_runtime() -> Option<PathBuf> {
    crate::node::node_candidates().into_iter().find(|node| {
        probe(
            hidden_command(node).args([
                "-e",
                "process.exit(typeof fetch==='function'&&typeof WebSocket==='function'?0:1)",
            ]),
            PROBE_TIMEOUT,
        )
        .is_ok_and(|(success, _)| success)
    })
}

/// 第三方模式启动 Claude 时带的标记：那时 Claude 不经代理，靠它认出是本程序启动的。
/// Chromium 不认识的开关会忽略。
fn gateway_flag(port: u16) -> String {
    format!("--claude-mom-gateway=http://127.0.0.1:{port}")
}

/// 该进程是不是 Claude Desktop（而不是 Claude Code CLI 的 claude.exe）：
/// 路径读不到算，WindowsApps 包路径算，旁边有 `resources\app.asar` 的算；
/// 其余（`~/.local/bin/claude.exe`、`claude-code\<ver>\claude.exe` 这类 CLI）不算。
#[cfg(any(windows, test))]
fn is_desktop_claude_image(exe_file: &str, path: Option<&Path>) -> bool {
    if !exe_file.eq_ignore_ascii_case("Claude.exe") {
        return false;
    }
    let Some(path) = path else {
        return true;
    };
    let text = path.to_string_lossy().replace('/', "\\").to_lowercase();
    if text.contains(r"\windowsapps\") {
        return true;
    }
    path.parent()
        .is_some_and(|dir| dir.join("resources").join("app.asar").is_file())
}

/// 进程是不是当前用户自己的：同一台电脑上别的用户（Windows 的另一个会话、macOS 的快速切换用户）
/// 开着的 Claude 不算，否则这边会一直显示「Claude 正在运行」、启动按钮变灰（issue #2）。
/// 任一边查不到时按「是」：宁可多拦一次，也不在 Claude 其实开着时再启动一个。
#[cfg_attr(not(windows), allow(dead_code))]
fn in_own_session(own: Option<u32>, process: Option<u32>) -> bool {
    match (own, process) {
        (Some(own), Some(process)) => own == process,
        _ => true,
    }
}

#[cfg(target_os = "linux")]
fn claude_processes() -> Result<String> {
    linux::listing()
}

#[cfg(not(target_os = "linux"))]
fn claude_processes() -> Result<String> {
    #[cfg(target_os = "macos")]
    {
        // 只看当前用户的进程（pgrep 默认匹配所有用户）。
        // SAFETY: getuid 无参数、不会失败。
        let uid = unsafe { libc::getuid() }.to_string();
        let (success, bytes) = probe(
            Command::new("/usr/bin/pgrep").args(["-U", &uid, "-fl", "/Contents/MacOS/Claude( |$)"]),
            PROBE_TIMEOUT,
        )?;
        return Ok(if success {
            String::from_utf8_lossy(&bytes).into_owned()
        } else {
            String::new()
        });
    }
    #[cfg(windows)]
    {
        // 与 pgrep -fl 同一形状：`{pid} {command_line}`，pids_on_proxy/use_proxy 原样可用。
        let mut listing = String::new();
        let own_session = crate::winproc::current_session_id();
        for info in crate::winproc::enumerate_processes() {
            if !is_desktop_claude_image(&info.exe_file, info.executable_path.as_deref()) {
                continue;
            }
            if !in_own_session(own_session, info.session_id) {
                continue;
            }
            let command_line = crate::winproc::process_command_line(info.process_id)
                .unwrap_or_default();
            listing.push_str(&format!("{} {}\n", info.process_id, command_line));
        }
        return Ok(listing);
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    Ok(String::new())
}

/// 当前用户的 Claude Desktop 进程清单，每行 `{pid} {命令行}`，含 Electron 子进程（`--type=`）
/// 和补丁副本这类同名进程，按命令行自行区分。给宿主的「自动接管」用：它要认出用户自己开的
/// 官方 Claude（没有 `--proxy-server=http://127.0.0.1:<port>`），退出后再经本地服务重开。
pub fn desktop_process_listing() -> Result<String> {
    claude_processes()
}

#[cfg(target_os = "macos")]
fn version(source: &Path) -> String {
    if !source.is_dir() {
        return String::new();
    }
    probe(
        Command::new("/usr/bin/defaults")
            .arg("read")
            .arg(source.join("Contents/Info"))
            .arg("CFBundleShortVersionString"),
        PROBE_TIMEOUT,
    )
    .ok()
    .filter(|(success, _)| *success)
    .map(|(_, bytes)| String::from_utf8_lossy(&bytes).trim().to_string())
    .unwrap_or_default()
}

/// Windows 版本号走 PowerShell 读 ProductVersion（冷启动慢），
/// 按 （路径， 修改时间） 缓存，避免每 3 秒一次的状态轮询反复起 PowerShell。
#[cfg(target_os = "windows")]
fn version(source: &Path) -> String {
    static CACHE: OnceLock<Mutex<(PathBuf, Option<std::time::SystemTime>, String)>> =
        OnceLock::new();
    let modified = fs::metadata(source).and_then(|meta| meta.modified()).ok();
    let cache = CACHE.get_or_init(|| Mutex::new((PathBuf::new(), None, String::new())));
    let mut slot = cache.lock().unwrap_or_else(|error| error.into_inner());
    if slot.0 == source && slot.1 == modified {
        return slot.2.clone();
    }
    let resolved = crate::desktop::app_version(
        source,
        "",
        Instant::now() + Duration::from_secs(12),
    )
    .unwrap_or_default();
    // 读失败（超时等）不缓存空值，下次轮询再试。
    if !resolved.is_empty() {
        *slot = (source.to_path_buf(), modified, resolved.clone());
    }
    resolved
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn version(_source: &Path) -> String {
    String::new()
}

/// 内嵌的运行时代理资产指纹。
///
/// 代理进程是常驻的，`start_backend` 靠 `config_hash` 判断能不能复用。运行时
/// 资产（`runtime.mjs` / `proxy.mjs` …）换了而哈希不变时，旧进程会带着上一版
/// 环境变量契约继续跑（例如不知道 `CLAUDE_LOCAL_GATEWAY_DEFAULT_WINDOW`），
/// 界面上看起来就是"改了没生效"。把资产内容算进哈希，升级后必然重启。
fn assets_digest() -> &'static str {
    static DIGEST: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    DIGEST.get_or_init(|| {
        let mut hasher = Sha256::new();
        #[cfg(target_os = "linux")]
        let assets = GATEWAY_ASSETS.iter();
        #[cfg(not(target_os = "linux"))]
        let assets = all_assets();
        for (name, contents) in assets {
            hasher.update(name.as_bytes());
            hasher.update((contents.len() as u64).to_le_bytes());
            hasher.update(contents);
        }
        format!("{:x}", hasher.finalize())
    })
}

#[cfg(not(target_os = "linux"))]
fn config_hash(config: &ClaudeLocalSettings) -> String {
    hash_with_desktop(
        config,
        host().upstream_fingerprint(config),
        desktop_fingerprint(&desktop_resources(&source_app())),
    )
}

fn config_hash_for_resources(
    config: &ClaudeLocalSettings,
    resources: Option<&Path>,
    preview: Option<&Upstream>,
) -> String {
    hash_with_desktop(
        config,
        preview
            .map(|upstream| host().prepared_upstream_fingerprint(config, upstream))
            .unwrap_or_else(|| host().upstream_fingerprint(config)),
        resources.and_then(desktop_fingerprint),
    )
}

fn hash_with_desktop(config: &ClaudeLocalSettings, upstream: Value, desktop: Option<(u64, u128)>) -> String {
    // auto_takeover 只控制宿主后台守护线程，不影响运行中的代理与 Claude Desktop，切换后无需提示重启。
    let mut normalized = config.clone();
    normalized.auto_takeover = false;
    format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(&normalized, upstream, assets_digest(), desktop)).unwrap_or_default()
        )
    )
}

/// 安装包里 `app.asar` 的大小与修改时间。受管路径的官方页面和资源都从它读，
/// Desktop 更新后它会变：算进配置指纹，本地服务就会重启换上新页面，状态里也会提示重启。
/// 只读文件元数据，不起进程（状态每 3 秒刷新一次）。
fn desktop_fingerprint(resources: &Path) -> Option<(u64, u128)> {
    let meta = fs::metadata(resources.join("app.asar")).ok()?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some((meta.len(), modified))
}

/// 把模型 slug 拼成给人看的样子：`gpt-6.1-sol` → `GPT-6.1 Sol`、
/// `deepseek-v4-flash` → `DeepSeek V4 Flash`、`kimi-k3` → `Kimi K3`、
/// `claude-opus-4-6` → `Claude Opus 4.6`。
/// 只用于界面显示，发给上游的 model id 一个字都不改。
pub fn friendly_model_name(slug: &str) -> String {
    // Claude 系 slug 用连字符分隔版本号（`opus-4-6` 即 4.6）：相邻的 1–2 位纯数字段用点连起来；
    // 日期（`20251001`）、`4k` 这类不算版本号，照旧空格分隔。
    let version_digit = |part: &str| (1..=2).contains(&part.len()) && part.chars().all(|c| c.is_ascii_digit());
    let parts: Vec<String> = slug
        .split(['-', '_'])
        .filter(|part| !part.is_empty())
        .enumerate()
        .map(|(index, part)| friendly_model_word(part, index == 0))
        .collect();
    let mut out = String::new();
    for (index, part) in parts.iter().enumerate() {
        if index > 0 {
            // `GPT-6.1` / `GLM-5.3`：前缀后面紧跟版本号时用连字符，其余用空格。
            let previous = parts[index - 1].as_str();
            let digit = part.chars().next().is_some_and(|c| c.is_ascii_digit());
            out.push(if (previous == "GPT" || previous == "GLM") && digit {
                '-'
            } else if version_digit(previous) && version_digit(part) {
                '.'
            } else {
                ' '
            });
        }
        out.push_str(part);
    }
    if out.is_empty() { slug.to_string() } else { out }
}

fn friendly_model_word(raw: &str, first: bool) -> String {
    let lower = raw.to_ascii_lowercase();
    let capitalized = || {
        let mut chars = lower.chars();
        match chars.next() {
            Some(head) => head.to_ascii_uppercase().to_string() + chars.as_str(),
            None => String::new(),
        }
    };
    match lower.as_str() {
        "gpt" => "GPT".to_string(),
        "glm" => "GLM".to_string(),
        "llm" | "api" => lower.to_ascii_uppercase(),
        "deepseek" => "DeepSeek".to_string(),
        "kimi" => "Kimi".to_string(),
        "qwen" => "Qwen".to_string(),
        "claude" => "Claude".to_string(),
        "gemini" => "Gemini".to_string(),
        "grok" => "Grok".to_string(),
        "mimo" => "MiMo".to_string(),
        "mini" | "pro" | "flash" | "sol" | "terra" | "luna" | "astra" | "fast" | "codex"
        | "opus" | "sonnet" | "haiku" | "fable" | "turbo" | "lite" | "reasoner" | "thinking" | "image" => {
            capitalized()
        }
        // `v4` / `v2.5`：大写 V
        _ if lower
            .strip_prefix('v')
            .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit() || c == '.')) =>
        {
            format!("V{}", &lower[1..])
        }
        // 非首段的「字母+数字」短词（`k3`）：首字母大写
        _ if !first
            && lower.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && lower.chars().any(|c| c.is_ascii_digit())
            && lower.len() <= 8 =>
        {
            capitalized()
        }
        // 版本号、编号、不认识的词原样保留
        _ => raw.to_string(),
    }
}

/// 用户自己在环境里给的窗口（手动 `CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000` 那种）。
pub fn inherited_context_tokens() -> Option<u64> {
    std::env::var("CLAUDE_CODE_MAX_CONTEXT_TOKENS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
}

/// 网关声明优先，其次是用户显式设的值；两者都没有时不设，交给 Claude Code 自己的模型表。
pub fn pick_context_tokens(resolved: Option<u64>, inherited: Option<u64>) -> Option<u64> {
    let usable = |window: Option<u64>| window.filter(|window| *window > 0);
    usable(resolved).or_else(|| usable(inherited))
}

fn validate_model(config: &mut ClaudeLocalSettings) -> Result<()> {
    config.model = config.model.trim().to_string();
    ensure!(
        config.model.len() <= 512 && !config.model.chars().any(char::is_control),
        "模型名称包含无效字符或过长"
    );
    Ok(())
}

#[cfg(any(not(target_os = "linux"), test))]
fn validate_config(mut config: ClaudeLocalSettings) -> Result<ClaudeLocalSettings> {
    validate_model(&mut config)?;
    if config.force_background_mode {
        config.background_mode = true;
    }
    if config.background_mode || config.watch_record {
        config.computer_use = true;
    }
    // 显示名与套餐按白名单落盘：界面改哪一格都不影响其它字段的规范化。
    config.display_name = config.effective_display_name();
    ensure!(config.email_is_valid(), "邮箱格式不正确");
    config.email = config.effective_email();
    config.plan = config.normalized_plan().to_string();
    Ok(config)
}

/// 管理器重启后代理随之退出，而 Claude 还指着那个端口：在原端口把代理拉起来，
/// Claude 的重试就能自己连上（换端口它永远连不上）。
pub fn resume_attached_proxy() -> Result<Option<u16>> {
    let op = lock_operation();
    resume_attached_proxy_locked(&op)
}

#[cfg(target_os = "linux")]
fn resume_attached_proxy_locked(op: &OperationGuard) -> Result<Option<u16>> {
    linux::resume_locked(op)
}

#[cfg(not(target_os = "linux"))]
fn resume_attached_proxy_locked(op: &OperationGuard) -> Result<Option<u16>> {
    if !crate::capabilities::FULL_MODE_PLATFORM {
        return Ok(None);
    }
    let config = host().load_config()?;
    let root = root_dir();
    let Some(port) = resume_port(
        runtime_status().is_some(),
        ready_port(&root),
        &claude_processes()?,
        config.enabled,
    ) else {
        return Ok(None);
    };
    let node = node_runtime().context("未找到支持 fetch 和 WebSocket 的 Node.js")?;
    // 程序升级后恢复的代理也要用新版脚本，不能沿用状态目录里的旧副本。
    install_assets(&root)?;
    let upstream = host().prepare_upstream(&config)?;
    sync_model_compact_windows(&root, &config, &upstream);
    start_backend(
        op,
        &root,
        &node,
        &config,
        &upstream,
        BackendLaunch {
            port: Some(port),
            start_hash: config_hash(&config),
            platform: (),
        },
    )
    .map(Some)
}

fn parse_ready(value: &Value, instance: &str, pid: u32, gateway_only: bool) -> Option<u16> {
    if value.get("instanceId")?.as_str()? != instance
        || value.get("pid")?.as_u64()? != u64::from(pid)
        || value.get("mode")?.as_str()? != "mock"
        || value.get("gatewayOnly")?.as_bool()? != gateway_only
    {
        return None;
    }
    value
        .get("port")?
        .as_u64()?
        .try_into()
        .ok()
        .filter(|port| *port != 0)
}

fn read_health(port: u16) -> Result<Value> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(500))?;
    stream.set_read_timeout(Some(Duration::from_millis(700)))?;
    stream.set_write_timeout(Some(Duration::from_millis(700)))?;
    write!(
        stream,
        "GET {HEALTH_PATH} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    )?;
    let mut bytes = Vec::new();
    stream.take(16 * 1024).read_to_end(&mut bytes)?;
    let header_end = bytes
        .windows(4)
        .position(|part| part == b"\r\n\r\n")
        .context("本地服务状态响应不完整")?;
    ensure!(
        bytes.starts_with(b"HTTP/1.1 200 ") || bytes.starts_with(b"HTTP/1.0 200 "),
        "本地服务状态异常"
    );
    Ok(serde_json::from_slice(&bytes[header_end + 4..])?)
}

/// 读取当前运行中本地服务的手机遥控配对信息（端口、一次性配对链接、在线环境与会话列表）。
#[cfg(target_os = "linux")]
pub fn remote_info() -> Result<Value> {
    Ok(json!({ "enabled": false, "running": false }))
}

/// 读取当前运行中本地服务的手机遥控配对信息（端口、一次性配对链接、在线环境与会话列表）。
#[cfg(not(target_os = "linux"))]
pub fn remote_info() -> Result<Value> {
    let info = {
        let mut slot = runtime_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let Some(runtime) = slot.as_mut() else {
            return Ok(json!({ "enabled": false, "running": false }));
        };
        if runtime.child.try_wait().ok().flatten().is_some() {
            slot.take();
            return Ok(json!({ "enabled": false, "running": false }));
        }
        (runtime.port, runtime.gateway_token.clone())
    };
    let (port, token) = info;
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(500))?;
    stream.set_read_timeout(Some(Duration::from_millis(1200)))?;
    stream.set_write_timeout(Some(Duration::from_millis(700)))?;
    write!(
        stream,
        "GET {REMOTE_INFO_PATH} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    )?;
    let mut bytes = Vec::new();
    stream.take(64 * 1024).read_to_end(&mut bytes)?;
    let header_end = bytes
        .windows(4)
        .position(|part| part == b"\r\n\r\n")
        .context("手机遥控状态响应不完整")?;
    ensure!(
        bytes.starts_with(b"HTTP/1.1 200 ") || bytes.starts_with(b"HTTP/1.0 200 "),
        "手机遥控状态异常"
    );
    let mut value: Value = serde_json::from_slice(&bytes[header_end + 4..])?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("running".into(), Value::Bool(true));
    }
    Ok(value)
}

fn runtime_status() -> Option<(u16, String, String, Value)> {
    let mut slot = runtime_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let runtime = slot.as_mut()?;
    if runtime.child.try_wait().ok().flatten().is_some() {
        slot.take();
        return None;
    }
    let port = runtime.port;
    let instance = runtime.instance_id.clone();
    let hash = runtime.config_hash.clone();
    let pid = runtime.child.id();
    let gateway_only = runtime.gateway_only;
    drop(slot);
    let health = read_health(port).ok()?;
    (parse_ready(&health, &instance, pid, gateway_only) == Some(port))
        .then_some((port, instance, hash, health))
}

/// 平台探测只组装本地环境；连接判断、配置指纹和公共状态结构保持共用。
#[derive(Default)]
struct PlatformStatus {
    pending_profile_restore: bool,
    resources_dir: Option<PathBuf>,
    profile_blocked: bool,
    supported: bool,
    source_app: String,
    version: String,
    claude_running: bool,
    local_process: bool,
    launch_hash: Option<String>,
    ready: bool,
    trusted: bool,
    machine_trusted: bool,
    dictation_ready: bool,
    templates: Vec<TemplateVersion>,
    warning: Option<String>,
}

#[cfg(target_os = "linux")]
fn collect_platform_status(
    root: &Path,
    _config: &ClaudeLocalSettings,
    _port: Option<u16>,
) -> Result<PlatformStatus> {
    linux::inspect_status(root)
}

#[cfg(not(target_os = "linux"))]
fn collect_platform_status(
    root: &Path,
    config: &ClaudeLocalSettings,
    port: Option<u16>,
) -> Result<PlatformStatus> {
    let source = source_app();
    let processes = claude_processes()?;
    let local_process = port
        .or_else(|| ready_port(root))
        .is_some_and(|p| processes_use_proxy(&processes, p));
    let launch_hash = fs::read(root.join("launch.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value.get("configHash")?.as_str().map(str::to_owned));
    let ready = ca_ready(root);
    #[cfg(windows)]
    let machine_trusted = ready && ca_trusted_machine(root);
    #[cfg(not(windows))]
    let machine_trusted = false;
    Ok(PlatformStatus {
        pending_profile_restore: false,
        resources_dir: Some(desktop_resources(&source)),
        profile_blocked: false,
        supported: source_supported(&source),
        version: version(&source),
        source_app: source.to_string_lossy().into_owned(),
        claude_running: !processes.is_empty(),
        local_process,
        launch_hash,
        ready,
        trusted: ca_trusted(root, config.cowork),
        machine_trusted,
        dictation_ready: host().dictation_ready(config),
        templates: template_versions(),
        warning: None,
    })
}

pub fn status() -> Result<ClaudeLocalStatus> {
    status_with_capabilities().map(|(status, _)| status)
}

/// 状态与能力共享一次 Profile 探测，轮询期间的归属一致。
pub fn status_with_capabilities() -> Result<(ClaudeLocalStatus, crate::ClaudeLocalCapabilities)> {
    let config = host().load_config()?;
    let root = root_dir();
    let runtime = runtime_status();
    let platform = collect_platform_status(&root, &config, runtime.as_ref().map(|r| r.0))?;
    let running = runtime.is_some();
    let connected = platform.local_process
        && runtime.as_ref().is_some_and(|(_, _, _, health)| {
            health
                .get("lastClientAt")
                .is_some_and(|last| !last.is_null())
        });
    let launch_hash = platform.launch_hash.as_deref();
    let preview = host().preview_upstream(&config);
    let current_hash = (launch_hash.is_some() || running).then(|| {
        config_hash_for_resources(
            &config,
            platform.resources_dir.as_deref(),
            preview.as_ref().ok(),
        )
    });
    let changed_since_launch =
        launch_hash.is_some_and(|hash| Some(hash) != current_hash.as_deref());
    let needs_restart =
        (config.enabled && platform.claude_running && (!platform.local_process || !running))
            || runtime
                .as_ref()
                .is_some_and(|(_, _, hash, _)| Some(hash.as_str()) != current_hash.as_deref())
            || (!config.enabled && platform.local_process)
            || (platform.claude_running && changed_since_launch);
    let (models, hidden_models, context_window, upstream_problem) = match &preview {
        Ok(upstream) => (
            upstream.models.clone(),
            upstream.hidden_models.clone(),
            upstream.default_window,
            (!upstream.ready()).then(|| "还没有可用的上游：先配置上游并选一个默认模型".to_string()),
        ),
        Err(error) => (Vec::new(), Vec::new(), None, Some(format!("{error:#}"))),
    };
    let mut warning_is_upstream = false;
    let warning = if platform.warning.is_some() {
        platform.warning
    } else if let Some(warning) = runtime
        .as_ref()
        .and_then(|(_, _, _, health)| health.get("warning"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        Some(warning.to_string())
    } else if let Some(problem) = upstream_problem {
        warning_is_upstream = true;
        Some(problem)
    } else if config.enabled
        && !config.three_p_mode
        && crate::capabilities::FULL_MODE_PLATFORM
        && !platform.trusted
    {
        Some("首次使用需要准备并信任本地证书".into())
    } else if config.enabled
        && config.voice_input
        && crate::capabilities::FULL_MODE_PLATFORM
        && !platform.dictation_ready
    {
        Some("本地听写尚未就绪，请在语音设置中启用 SenseVoice 并准备模型".into())
    } else if crate::capabilities::FULL_MODE_PLATFORM {
        fs::read_to_string(root.join("compatibility-warning.txt"))
            .ok()
            .filter(|text| !text.is_empty())
    } else {
        None
    };
    let status = ClaudeLocalStatus {
        supported: platform.supported,
        version: platform.version,
        source_app: platform.source_app,
        claude_running: platform.claude_running,
        running,
        local_process: platform.local_process,
        pending_profile_restore: platform.pending_profile_restore,
        connected,
        port: runtime.map(|(port, _, _, _)| port),
        ca_ready: platform.ready,
        ca_trusted: platform.trusted,
        ca_machine_supported: cfg!(windows),
        ca_machine_trusted: platform.machine_trusted,
        templates: platform.templates,
        node_available: node_runtime().is_some(),
        dictation_ready: platform.dictation_ready,
        config,
        models,
        context_window,
        hidden_models,
        warning,
        warning_is_upstream,
        needs_restart,
    };
    let capabilities =
        crate::capabilities::capabilities_with_profile(&status, platform.profile_blocked);
    Ok((status, capabilities))
}

pub fn configure(config: ClaudeLocalSettings) -> Result<ClaudeLocalStatus> {
    let op = try_lock_operation()?;
    save_config_value(&op, config)?;
    status()
}

/// 在操作锁内合并局部设置并保存。
pub fn configure_patch(
    patch: serde_json::Map<String, Value>,
) -> Result<(ClaudeLocalStatus, crate::ClaudeLocalCapabilities)> {
    let op = try_lock_operation()?;
    save_config_patch(&op, patch)?;
    status_with_capabilities()
}

#[cfg(target_os = "linux")]
fn save_config_value(op: &OperationGuard, config: ClaudeLocalSettings) -> Result<()> {
    linux::save_config(op, config)
}

#[cfg(not(target_os = "linux"))]
fn save_config_value(_op: &OperationGuard, config: ClaudeLocalSettings) -> Result<()> {
    host().save_config(&validate_config(config)?)
}

#[cfg(target_os = "linux")]
fn save_config_patch(op: &OperationGuard, patch: serde_json::Map<String, Value>) -> Result<()> {
    linux::save_config_patch(op, patch)
}

#[cfg(not(target_os = "linux"))]
fn save_config_patch(_op: &OperationGuard, patch: serde_json::Map<String, Value>) -> Result<()> {
    let config = merge_config_patch(&host().load_config()?, patch)?;
    host().save_config(&validate_config(config)?)
}

fn merge_config_patch(
    latest: &ClaudeLocalSettings,
    patch: serde_json::Map<String, Value>,
) -> Result<ClaudeLocalSettings> {
    let Value::Object(mut fields) = serde_json::to_value(latest)? else {
        unreachable!("Claude 设置应序列化为 JSON 对象");
    };
    fields.extend(patch);
    Ok(serde_json::from_value(Value::Object(fields))?)
}

fn wait_backend_ready(
    child: &mut Child,
    ready_file: &Path,
    instance: &str,
    gateway_only: bool,
    timeout: Duration,
) -> Result<u16> {
    let deadline = Instant::now() + timeout;
    loop {
        ensure!(
            child.try_wait()?.is_none(),
            "Claude 本地服务提前退出，请查看本地服务日志"
        );
        if let Ok(bytes) = fs::read(ready_file)
            && let Ok(value) = serde_json::from_slice::<Value>(&bytes)
            && let Some(port) = parse_ready(&value, instance, child.id(), gateway_only)
            && read_health(port).is_ok_and(|health| {
                parse_ready(&health, instance, child.id(), gateway_only) == Some(port)
            })
        {
            return Ok(port);
        }
        ensure!(Instant::now() < deadline, "Claude 本地服务启动超时");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn gateway_only(three_p_mode: bool) -> bool {
    cfg!(target_os = "linux") && three_p_mode
}

#[cfg(target_os = "linux")]
fn reusable_backend_port(_start_hash: &str, _preferred_port: Option<u16>) -> Option<u16> {
    None
}

#[cfg(not(target_os = "linux"))]
fn reusable_backend_port(start_hash: &str, preferred_port: Option<u16>) -> Option<u16> {
    let (port, _, hash, _) = runtime_status()?;
    (hash == start_hash && preferred_port.is_none_or(|preferred| preferred == port)).then_some(port)
}

#[cfg(target_os = "linux")]
fn prepare_backend_launch(_config: &ClaudeLocalSettings) -> Result<()> {
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn prepare_backend_launch(config: &ClaudeLocalSettings) -> Result<()> {
    // 本地听写的转写走宿主的听写服务（它写 dictation-helper.json 凭据），开着原生听写时先确保它在线。
    if config.voice_input {
        host().prepare_dictation_service()?;
    }
    // 注入计划在本地服务起来之前备好：页面一加载就要用。
    crate::extensions::refresh_page_plan();
    Ok(())
}

#[cfg(target_os = "linux")]
fn configure_backend_command(
    command: &mut Command,
    _root: &Path,
    _config: &ClaudeLocalSettings,
    instance: uuid::Uuid,
    platform: &PlatformLaunch,
) {
    command
        .env_remove("NODE_OPTIONS")
        .arg(linux::proxy_instance_flag(instance))
        .env("CLAUDE_LOCAL_GATEWAY_CLIENT_TOKEN", &platform.client_token);
}

#[cfg(not(target_os = "linux"))]
fn configure_backend_command(
    command: &mut Command,
    root: &Path,
    config: &ClaudeLocalSettings,
    _instance: uuid::Uuid,
    _platform: &PlatformLaunch,
) {
    let mcp_bridge_token: String = {
        let token_path = root.join("mcp-bridge-token");
        match fs::read_to_string(&token_path) {
            Ok(t) if t.trim().len() >= 32 => t.trim().to_string(),
            _ => {
                let fresh = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
                let _ = write_private(&token_path, fresh.as_bytes());
                fresh
            }
        }
    };
    command
        .env_remove("CLAUDE_LOCAL_GATEWAY_CLIENT_TOKEN")
        .arg("--ca")
        .arg(root.join("ca"))
        .env("CODEX_PLUS_STATE_DIR", host().state_dir())
        .env("CLAUDE_LOCAL_CACHE_DIR", root.join(".cache"))
        .env("CLAUDE_LOCAL_WEB_I18N_DIR", root.join("catalogs"))
        .env(
            "CLAUDE_LOCAL_DESKTOP_RESOURCES",
            desktop_resources(&source_app()),
        )
        .env("CLAUDE_LOCAL_STATE_FILE", root.join("conversations.json"))
        .env("CLAUDE_LOCAL_LOCALIZATION", flag(config.localization))
        .env(
            "CLAUDE_LOCAL_BUILTIN_EXTENSIONS_DIR",
            root.join(crate::extensions::BUILTIN_DIR),
        )
        .env("CLAUDE_LOCAL_EXTENSIONS_DIR", root.join("extensions"))
        .env(
            "CLAUDE_LOCAL_EXTENSIONS_STATE",
            root.join("extensions.json"),
        )
        .env(
            "CLAUDE_LOCAL_PAGE_PLAN",
            root.join(crate::extensions::plan::PLAN_FILE),
        )
        .env(
            "CLAUDE_LOCAL_PAGE_STATUS",
            root.join(crate::extensions::STATUS_FILE),
        )
        .env("CLAUDE_LOCAL_VOICE_INPUT", flag(config.voice_input))
        .env("CLAUDE_LOCAL_COMPUTER_USE", flag(config.computer_use))
        .env("CLAUDE_LOCAL_BACKGROUND_MODE", flag(config.background_mode))
        .env(
            "CLAUDE_LOCAL_FORCE_BACKGROUND_MODE",
            flag(config.force_background_mode),
        )
        .env("CLAUDE_LOCAL_QUICK_WRITE", flag(config.quick_write))
        .env("CLAUDE_LOCAL_WATCH_RECORD", flag(config.watch_record))
        .env("CLAUDE_LOCAL_SIMULATOR", flag(config.simulator))
        .env("CLAUDE_LOCAL_ARTIFACT_APPS", flag(config.artifact_apps))
        .env("CLAUDE_LOCAL_ARTIFACT_OFFICIAL_WORKER", if config.artifacts_native { "1" } else { "0" })
        .env("CLAUDE_LOCAL_MCP_BRIDGE_TOKEN", &mcp_bridge_token)

        .env("CLAUDE_LOCAL_BUILTIN_BROWSER", flag(config.builtin_browser))
        .env("CLAUDE_LOCAL_SIDE_SESSIONS", flag(config.side_sessions))
        .env("CLAUDE_LOCAL_COWORK", flag(config.cowork))
        .env("CLAUDE_LOCAL_HUB_HOME", flag(config.hub_home))
        .env("CLAUDE_LOCAL_TEMPLATE", config.template.trim())
        .env(
            "CLAUDE_LOCAL_HIDE_UNROUTED_MODELS",
            flag(config.hide_unrouted_models),
        )
        .env("CLAUDE_LOCAL_DISPLAY_NAME", config.effective_display_name())
        .env("CLAUDE_LOCAL_EMAIL", config.effective_email())
        .env("CLAUDE_LOCAL_PLAN", config.normalized_plan())
        .env("CLAUDE_LOCAL_REMOTE_CONTROL", flag(config.remote_control))
        .env(
            "CLAUDE_LOCAL_REMOTE_HOST",
            if config.remote_control_lan {
                "0.0.0.0"
            } else {
                "127.0.0.1"
            },
        )
        .env(
            "CLAUDE_LOCAL_REMOTE_PORT",
            config.remote_control_port.to_string(),
        );
    if let Some(dir) = recorded_data_dir() {
        command.env("CLAUDE_LOCAL_RECORDED_DIR", dir);
    }
    if let Some(receipt) = host().extension_host_receipt() {
        command.env("CLAUDE_LOCAL_EXT_HOST_RECEIPT", receipt);
    }
}

#[cfg(target_os = "linux")]
fn finalize_backend_launch(
    platform: PlatformLaunch,
    instance: uuid::Uuid,
    pid: u32,
) -> Result<PlatformRuntime> {
    platform.lease.record(instance, pid)?;
    Ok(platform.lease)
}

#[cfg(not(target_os = "linux"))]
fn finalize_backend_launch(
    _platform: PlatformLaunch,
    _instance: uuid::Uuid,
    _pid: u32,
) -> Result<PlatformRuntime> {
    Ok(())
}

#[cfg(target_os = "linux")]
fn finish_proxy_stop(platform: PlatformRuntime, exited: std::io::Result<()>) -> Result<()> {
    exited?;
    platform.clear_receipt()
}

#[cfg(not(target_os = "linux"))]
fn finish_proxy_stop(_platform: PlatformRuntime, exited: std::io::Result<()>) -> Result<()> {
    let _ = exited;
    Ok(())
}

#[cfg(target_os = "linux")]
fn cleanup_after_proxy_stop() {}

#[cfg(not(target_os = "linux"))]
fn cleanup_after_proxy_stop() {
    let root = root_dir();
    reap_stale_proxy_unlocked(&root);
    reap_orphan_proxies(&root);
}

fn start_backend(
    _op: &OperationGuard,
    root: &Path,
    node: &Path,
    config: &ClaudeLocalSettings,
    upstream: &Upstream,
    launch: BackendLaunch,
) -> Result<u16> {
    if let Some(port) = reusable_backend_port(&launch.start_hash, launch.port) {
        return Ok(port);
    }
    stop_proxy()?;
    ensure!(upstream.ready(), "还没有可用的上游：先配置上游并选一个默认模型");
    prepare_backend_launch(config)?;
    let gateway_only = gateway_only(config.three_p_mode);
    let instance = uuid::Uuid::new_v4();
    let ready_file = root.join("ready.json");
    let log = private_file(&root.join("proxy.log"))?;
    let mut command = hidden_command(node);
    command
        .arg(root.join("proxy.mjs"))
        // 恢复挂接时优先在原端口重启：Claude 只认启动时的 --proxy-server 端口。
        // 请求日志默认关（会记下访问的路径）；排障时在宿主进程环境里设 CLAUDE_LOCAL_LOG=1 打开，写进 proxy.log。
        .args([
            "--port",
            &launch.port.unwrap_or(0).to_string(),
            "--mode",
            "mock",
            "--log",
            if std::env::var("CLAUDE_LOCAL_LOG").is_ok_and(|value| value == "1") { "1" } else { "0" },
        ])
        .current_dir(root)
        .env("CLAUDE_LOCAL_MANAGED", "1")
        .env("CLAUDE_LOCAL_GATEWAY_ONLY", flag(gateway_only))
        .env("CLAUDE_LOCAL_READY_FILE", &ready_file)
        .env("CLAUDE_LOCAL_INSTANCE_ID", instance.to_string())
        .env(
            "CLAUDE_LOCAL_UPSTREAM_PROXY",
            upstream_web_proxy().unwrap_or_default(),
        )
        .env("CLAUDE_LOCAL_GATEWAY_URL", &upstream.root)
        .env("CLAUDE_LOCAL_GATEWAY_API_FORMAT", &upstream.api_format)
        .env("CLAUDE_LOCAL_GATEWAY_KEY", &upstream.token)
        .env("CLAUDE_LOCAL_GATEWAY_MODEL", &upstream.default_model)
        .env("CLAUDE_LOCAL_GATEWAY_SMALL_MODEL", &upstream.small_model)
        .env(
            "CLAUDE_LOCAL_GATEWAY_MODELS",
            serde_json::to_string(&upstream.models)?,
        )
        .env(
            "CLAUDE_LOCAL_GATEWAY_MODEL_NAMES",
            serde_json::to_string(&upstream.model_names)?,
        )
        .env(
            "CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS",
            serde_json::to_string(&upstream.model_windows)?,
        )
        .env(
            "CLAUDE_LOCAL_GATEWAY_DEFAULT_WINDOW",
            upstream.default_window.unwrap_or_default().to_string(),
        );
    configure_backend_command(&mut command, root, config, instance, &launch.platform);
    command
        .stdin(Stdio::piped())
        .stdout(log.try_clone()?)
        .stderr(log);
    let mut child = command.spawn().context("无法启动 Claude 本地兼容服务")?;
    let stdin = child.stdin.take();
    let started = wait_backend_ready(
        &mut child,
        &ready_file,
        &instance.to_string(),
        gateway_only,
        START_TIMEOUT,
    )
    .and_then(|port| {
        let platform = finalize_backend_launch(launch.platform, instance, child.id())?;
        Ok((port, platform))
    });
    match started {
        Ok((port, platform)) => {
            *runtime_slot()
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(BackendRuntime {
                child,
                stdin,
                port,
                instance_id: instance.to_string(),
                config_hash: launch.start_hash,
                #[cfg(not(target_os = "linux"))]
                gateway_token: upstream.token.clone(),
                gateway_only,
                platform,
            });
            Ok(port)
        }
        Err(error) => {
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            Err(error)
        }
    }
}

/// 本地服务抓 claude.ai 网页（首次写穿缓存的外壳与资源）用的出站代理。
/// 受限地区直连会被 302 到 app-unavailable-in-region；Node 不读系统代理，要显式交给它。
/// 继承的代理变量优先，其次系统代理；只给 `http://` 的 CONNECT 代理（Node 端只会这一种）。
fn upstream_web_proxy() -> Option<String> {
    let inherited = INHERITED_PROXY_VARS
        .iter()
        .find_map(|name| std::env::var(name).ok().filter(|value| !value.trim().is_empty()));
    pick_upstream_web_proxy(
        inherited,
        crate::sysproxy::detect_system_proxy_for_url("https://claude.ai"),
    )
}

fn pick_upstream_web_proxy(inherited: Option<String>, system: Option<String>) -> Option<String> {
    let usable = |value: String| {
        let value = value.trim().to_string();
        value.to_ascii_lowercase().starts_with("http://").then_some(value)
    };
    inherited.and_then(usable).or_else(|| system.and_then(usable))
}

fn flag(enabled: bool) -> &'static str {
    if enabled { "1" } else { "0" }
}

/// 完整功能模式启动 Claude 前要清掉的代理变量（大小写两套都清，Windows 下环境变量不分大小写）。
const INHERITED_PROXY_VARS: [&str; 6] = [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
];

/// Desktop 只在环境里没有代理变量时，才把 --proxy-server（本地服务）交给内置 Claude Code；
/// 继承来的 HTTPS_PROXY（系统代理、终端里 export 的）会被原样沿用，
/// Claude Code 就绕过本地服务直连官方，拿本地假令牌被拒 401。
fn strip_inherited_proxy(command: &mut Command) {
    for name in INHERITED_PROXY_VARS {
        command.env_remove(name);
    }
}

fn scrub_desktop_env(command: &mut Command) {
    for name in [
        "ELECTRON_RUN_AS_NODE",
        "ELECTRON_NO_ASAR",
        "NODE_OPTIONS",
        "CLAUDE_USER_DATA_DIR",
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
    ] {
        command.env_remove(name);
    }
}

/// Linux 的 Desktop 启动必须经过可恢复的 3p 事务。
#[cfg(target_os = "linux")]
pub fn launch_claude(_source: &Path, _configure: impl FnOnce(&mut Command)) -> Result<()> {
    bail!("Linux 必须通过 3p Profile 事务启动 Claude Desktop")
}

/// 宿主自己的启动方式（Codex++ 的 3p 模式）用：清掉会干扰 Electron / 内置 Claude Code 的继承变量，
/// 按宿主的设置补参数和环境后，以分离进程启动原版 Claude Desktop。
#[cfg(not(target_os = "linux"))]
pub fn launch_claude(source: &Path, configure: impl FnOnce(&mut Command)) -> Result<()> {
    let mut command = hidden_command(executable(source));
    scrub_desktop_env(&mut command);
    configure(&mut command);
    spawn_detached(&mut command, source, "无法启动原版 Claude Desktop")
}

pub fn stop_backend() {
    let op = lock_operation();
    stop_backend_locked(&op);
}

#[cfg(target_os = "linux")]
fn stop_backend_locked(op: &OperationGuard) {
    if let Err(error) = linux::stop_locked(op) {
        crate::host::diagnostic(
            "claude_local.stop_failed",
            json!({ "message": format!("{error:#}") }),
        );
    }
}

#[cfg(not(target_os = "linux"))]
fn stop_backend_locked(_op: &OperationGuard) {
    let _ = stop_proxy();
}

/// 不获取 `OPERATION` 的底层停服实现（只短持有 `runtime_slot`）：
/// 可在持有 `OPERATION` 时或非 Linux 的 `shutdown_on_exit` 中安全调用。
fn stop_proxy() -> Result<bool> {
    let runtime = runtime_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take();
    let stopped = runtime.is_some();
    if let Some(mut runtime) = runtime {
        runtime.stdin.take();
        let exited = terminate_child(&mut runtime.child, Duration::from_secs(2));
        finish_proxy_stop(runtime.platform, exited)?;
    }
    cleanup_after_proxy_stop();
    Ok(stopped)
}

#[cfg(not(target_os = "linux"))]
pub fn shutdown_on_exit() {
    let _ = stop_proxy();
    if let Ok(_op) = OPERATION.try_lock() {
        let _ = remove_managed_egress_config_libraries(&profile_sets());
    }
}

#[cfg(target_os = "linux")]
pub fn shutdown_on_exit() {
    if let Err(error) = shutdown() {
        crate::host::diagnostic(
            "claude_local.shutdown_failed",
            json!({ "message": format!("{error:#}") }),
        );
    }
}

/// 退出前恢复本宿主的 Profile 并回收网关。
#[cfg(target_os = "linux")]
pub fn shutdown() -> Result<()> {
    // 先挡住排队中的重连；拿到锁后再置位，避免前一个失败的退出操作清除标记。
    PREPARING_EXIT.store(true, Ordering::SeqCst);
    let op = lock_operation();
    PREPARING_EXIT.store(true, Ordering::SeqCst);
    struct ResetOnFailure(bool);
    impl Drop for ResetOnFailure {
        fn drop(&mut self) {
            if self.0 {
                PREPARING_EXIT.store(false, Ordering::SeqCst);
            }
        }
    }
    let mut reset = ResetOnFailure(true);
    linux::shutdown_locked(&op)?;
    reset.0 = false;
    Ok(())
}

/// Linux 退出前恢复失败且用户确认「仍然退出」时：阻止后续自动重连，只停掉本实例持有的代理进程，
/// 保留磁盘上的事务日志以便下次启动继续恢复。
#[cfg(target_os = "linux")]
pub fn release_proxy_on_exit() {
    PREPARING_EXIT.store(true, Ordering::SeqCst);
    let _op = lock_operation();
    PREPARING_EXIT.store(true, Ordering::SeqCst);
    let _ = stop_proxy();
}

/// 先礼后兵地结束一个子进程。
fn terminate_child(child: &mut Child, grace: Duration) -> std::io::Result<()> {
    let deadline = Instant::now() + grace;
    while child.try_wait().ok().flatten().is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
    }
    child.wait().map(|_| ())
}

/// 回收上一次运行留下的代理进程。
///
/// 应用崩溃或重启后 `runtime_slot` 是空的，不回收就会一直占着端口和内存。
pub fn reap_stale_proxy(root: &Path) {
    let op = lock_operation();
    reap_stale_proxy_locked(&op, root);
}

#[cfg(target_os = "linux")]
fn reap_stale_proxy_locked(_op: &OperationGuard, root: &Path) {
    if let Err(error) = linux::reap_orphan_proxies(root) {
        crate::host::diagnostic(
            "claude_local.reap_failed",
            json!({ "message": format!("{error:#}") }),
        );
    }
}

#[cfg(not(target_os = "linux"))]
fn reap_stale_proxy_locked(_op: &OperationGuard, root: &Path) {
    reap_stale_proxy_unlocked(root);
}

/// 不获取 `OPERATION` 的回收实现：仅由 `reap_stale_proxy_locked` 与 `cleanup_after_proxy_stop` 调用。
#[cfg(not(target_os = "linux"))]
fn reap_stale_proxy_unlocked(root: &Path) {
    let Ok(bytes) = fs::read(root.join("ready.json")) else {
        return;
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let Some(pid) = value.get("pid").and_then(Value::as_u64) else {
        return;
    };
    let Ok(pid) = u32::try_from(pid) else { return };
    if pid == 0 || pid == std::process::id() {
        return;
    }
    if !is_our_proxy(pid, root) {
        return;
    }
    terminate_pid(pid, root);
}

pub fn perform(action: &str) -> Result<ClaudeLocalResult> {
    perform_with_capabilities(action).map(|(result, _)| result)
}

fn action_result(message: String) -> Result<(ClaudeLocalResult, crate::ClaudeLocalCapabilities)> {
    let (status, capabilities) = status_with_capabilities()?;
    Ok((ClaudeLocalResult { status, message }, capabilities))
}

#[cfg(target_os = "linux")]
pub fn perform_with_capabilities(
    action: &str,
) -> Result<(ClaudeLocalResult, crate::ClaudeLocalCapabilities)> {
    // 先拒绝平台不支持的操作，再取锁或访问宿主。
    if action != "launch" {
        crate::capabilities::check_linux_action(action, None)?;
    }
    let op = try_lock_operation()?;
    linux::perform_locked(&op, action)
}

#[cfg(not(target_os = "linux"))]
pub fn perform_with_capabilities(
    action: &str,
) -> Result<(ClaudeLocalResult, crate::ClaudeLocalCapabilities)> {
    ensure!(
        crate::capabilities::FULL_MODE_PLATFORM,
        "原版 Claude 本地模式目前仅支持 macOS 和 Windows"
    );
    ensure!(
        ["launch", "stop", "trust", "untrust", "trust_machine", "prepare", "sync_sessions"]
            .contains(&action),
        "未知的 Claude 本地服务操作"
    );
    let op = try_lock_operation()?;
    let config = host().load_config()?;
    let root = root_dir();
    let source = source_app();
    let mut sync_summary = String::new();
    let mut message = match action {
        "stop" => {
            let port = runtime_status()
                .map(|(port, _, _, _)| port)
                .or_else(|| ready_port(&root));
            let _ = stop_proxy();
            // 先让 Claude 退出，再还原 profile：Claude 退出时还会回写自己的配置。
            let quit = port.map(quit_claude_with_proxy).transpose()?.unwrap_or(false);
            restore_real_profile(&profile_sets(), &root)?;
            if quit {
                "Claude 本地服务已停止，经它启动的 Claude 已退出。".to_string()
            } else {
                "Claude 本地服务已停止。".to_string()
            }
        }
        "trust" => {
            install_assets(&root)?;
            prepare_ca(&root)?;
            trust_ca(&root)?;
            "本地证书已信任。".to_string()
        }
        "untrust" => {
            untrust_ca(&root)?;
            "本地证书已取消信任。".to_string()
        }
        "trust_machine" => {
            install_assets(&root)?;
            prepare_ca(&root)?;
            #[cfg(windows)]
            trust_ca_machine(&root)?;
            #[cfg(not(windows))]
            bail!("本机根证书信任仅支持 Windows");
            #[cfg(windows)]
            "本机根证书已信任，Cowork 虚拟机可以使用本地代理。".to_string()
        }
        "prepare" => {
            install_assets(&root)?;
            prepare_ca(&root)?;
            if config.voice_input {
                let node = node_runtime().context("未找到支持 fetch 和 WebSocket 的 Node.js")?;
                prepare_dictation(&root, &node)?;
            }
            "Claude 本地兼容资源已准备，原版应用未修改。".to_string()
        }
        "sync_sessions" => {
            ensure!(
                claude_processes()?.is_empty(),
                "请先完全退出 Claude 再同步会话"
            );
            let sets = profile_sets();
            let main = sets.first().context("无法定位 Claude 的 profile 目录")?;
            let report = crate::session_sync::sync_sessions(
                &main.three_p.join("claude-code-sessions"),
                &[root.join("claude-code-3p"), home_dir().join(".claude")],
                &main.data.join("claude-code-sessions"),
                &full_mode_code_dirs(&root, &config),
                &root.join("backups/session-sync"),
            )?;
            if !report.note.is_empty() {
                report.note.clone()
            } else {
                format!(
                    "已同步会话：3p→完整 {} 个，完整→3p {} 个，更新 {} 个，跳过已删除 {} 个。",
                    report.to_full, report.to_three_p, report.updated, report.skipped_deleted
                )
            }
        }
        "launch" => {
            let (msg, summary) = launch_claude_under_lock(&op, &config, &root, &source)?;
            sync_summary = summary;
            msg
        }
        _ => unreachable!(),
    };
    if action == "launch" {
        write_private(
            &root.join("launch.json"),
            &serde_json::to_vec(
                &json!({"configHash": config_hash(&config), "localMode": config.enabled}),
            )?,
        )?;
    }
    if !sync_summary.is_empty() {
        message = format!("{sync_summary}{message}");
    }
    action_result(message)
}

/// 自动接管检查结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TakeoverOutcome {
    /// 无需接管（功能未开、无外部原版 Claude、已由本地服务接管、或正在执行其它操作）。
    Idle,
    /// 检测到用户直接打开了官方 Claude，但前置条件尚未就绪，跳过接管不打扰用户。
    NotReady { pids: Vec<u32>, reason: String },
    /// 已将外部官方 Claude 优雅关闭并经本地服务重新拉起。
    TakenOver { pids: Vec<u32>, message: String },
}

/// 后台轮询入口：发现用户直接启动的未接管官方 Claude Desktop 时，校验前置条件就绪后优雅关闭并重拉接管。
/// `ignored_pids` 用于冷却期内跳过刚处理失败或前置未就绪的同一批 PID，避免死循环。
#[cfg(target_os = "linux")]
pub fn try_takeover_unmanaged_desktop(_ignored_pids: &[u32]) -> Result<TakeoverOutcome> {
    Ok(TakeoverOutcome::Idle)
}

/// 后台轮询入口：发现用户直接启动的未接管官方 Claude Desktop 时，校验前置条件就绪后优雅关闭并重拉接管。
/// `ignored_pids` 用于冷却期内跳过刚处理失败或前置未就绪的同一批 PID，避免死循环。
#[cfg(not(target_os = "linux"))]
pub fn try_takeover_unmanaged_desktop(ignored_pids: &[u32]) -> Result<TakeoverOutcome> {
    if !platform_supported() {
        return Ok(TakeoverOutcome::Idle);
    }
    let config = host().load_config()?;
    if !config.auto_takeover || !config.enabled {
        return Ok(TakeoverOutcome::Idle);
    }
    let listing = claude_processes()?;
    if listing.is_empty() || has_managed_desktop(&listing) {
        return Ok(TakeoverOutcome::Idle);
    }
    let pids = unmanaged_desktop_pids(&listing);
    if pids.is_empty() || pids.iter().all(|pid| ignored_pids.contains(pid)) {
        return Ok(TakeoverOutcome::Idle);
    }
    let Ok(op) = OPERATION.try_lock() else {
        return Ok(TakeoverOutcome::Idle);
    };

    // 加锁后复查一次，避免与用户手点「启动/停止」竞态。
    let config = host().load_config()?;
    if !config.auto_takeover || !config.enabled {
        return Ok(TakeoverOutcome::Idle);
    }
    let listing = claude_processes()?;
    if listing.is_empty() || has_managed_desktop(&listing) {
        return Ok(TakeoverOutcome::Idle);
    }
    let pids = unmanaged_desktop_pids(&listing);
    if pids.is_empty() || pids.iter().all(|pid| ignored_pids.contains(pid)) {
        return Ok(TakeoverOutcome::Idle);
    }

    let root = root_dir();
    let source = source_app();
    if !source_supported(&source) {
        return Ok(TakeoverOutcome::NotReady {
            pids,
            reason: "未定位到 Claude Desktop 安装路径".into(),
        });
    }
    if node_runtime().is_none() {
        return Ok(TakeoverOutcome::NotReady {
            pids,
            reason: "未找到可用的 Node.js 运行时".into(),
        });
    }
    match host().preview_upstream(&config) {
        Ok(upstream) if upstream.ready() => {}
        Ok(_) => {
            return Ok(TakeoverOutcome::NotReady {
                pids,
                reason: "当前上游尚未配置完成".into(),
            });
        }
        Err(error) => {
            return Ok(TakeoverOutcome::NotReady {
                pids,
                reason: format!("{error:#}"),
            });
        }
    }
    if !config.three_p_mode && !ca_trusted(&root, config.cowork) {
        return Ok(TakeoverOutcome::NotReady {
            pids,
            reason: "本地证书尚未信任".into(),
        });
    }

    // 所有前置条件均就绪，先优雅关闭未接管的官方实例，再经本地服务重开。
    if !gracefully_close_desktop_pids(&pids, Duration::from_secs(4))? {
        bail!("原版 Claude 未在 4 秒内退出，跳过本次自动接管");
    }
    let (mut message, sync_summary) = launch_claude_under_lock(&op, &config, &root, &source)?;
    write_private(
        &root.join("launch.json"),
        &serde_json::to_vec(
            &json!({"configHash": config_hash(&config), "localMode": config.enabled}),
        )?,
    )?;
    if !sync_summary.is_empty() {
        message = format!("{sync_summary}{message}");
    }
    Ok(TakeoverOutcome::TakenOver { pids, message })
}

#[cfg(not(target_os = "linux"))]
fn launch_claude_under_lock(
    op: &OperationGuard,
    config: &ClaudeLocalSettings,
    root: &Path,
    source: &Path,
) -> Result<(String, String)> {
    let mut sync_summary = String::new();
    ensure!(
        source_supported(source),
        "未安装 Claude Desktop，请先安装官方应用"
    );
    ensure!(
        claude_processes()?.is_empty(),
        "Claude 正在运行，请先完全退出，再从这里启动以应用本地模式"
    );
    if config.session_sync {
        let sets = profile_sets();
        let main = sets.first().context("无法定位 Claude 的 profile 目录")?;
        match crate::session_sync::sync_sessions(
            &main.three_p.join("claude-code-sessions"),
            &[root.join("claude-code-3p"), home_dir().join(".claude")],
            &main.data.join("claude-code-sessions"),
            &full_mode_code_dirs(root, config),
            &root.join("backups/session-sync"),
        ) {
            Ok(report) if report.to_full + report.to_three_p + report.updated > 0 => {
                sync_summary = format!(
                    "已同步会话：3p→完整 {} 个，完整→3p {} 个，更新 {} 个。",
                    report.to_full, report.to_three_p, report.updated
                );
            }
            Ok(_) => {}
            Err(error) => {
                let _ = crate::host::diagnostic(
                    "claude_session_sync.launch_failed",
                    serde_json::json!({"error": format!("{error:#}")}),
                );
            }
        }
    }
    // 命令行建的会话登记进 Desktop 列表：从 Code 页签实际用的目录里找（共用时就是 ~/.claude）。
    if config.enabled && config.import_cli_sessions {
        let code_dir = if code_share_home(config) {
            home_dir().join(".claude")
        } else {
            full_code_dir(root)
        };
        let sets = profile_sets();
        if let Some(main) = sets.first() {
            let sessions = crate::cli_import::full_mode_sessions_dir(&main.data);
            match crate::cli_import::import_cli_sessions(&code_dir, &sessions) {
                Ok(report) if report.imported > 0 => {
                    sync_summary.push_str(&format!("已把 {} 个命令行会话加进会话列表。", report.imported));
                }
                Ok(_) => {}
                Err(error) => {
                    let _ = crate::host::diagnostic(
                        "claude_local.import_cli_sessions_failed",
                        serde_json::json!({"error": format!("{error:#}")}),
                    );
                }
            }
        }
    }
    let message = if config.enabled {
        install_assets(root)?;
        prepare_ca(root)?;
        // 第三方模式下 Claude 不经代理、不解密 HTTPS，证书用不上。
        ensure!(
            config.three_p_mode || ca_trusted(root, config.cowork),
            "请先点击“信任本地证书”，完成系统授权后再启动"
        );
        let node = node_runtime().context("未找到支持 fetch 和 WebSocket 的 Node.js")?;
        if config.voice_input {
            prepare_dictation(root, &node)?;
        }
        let upstream = host().prepare_upstream(config)?;
        sync_model_compact_windows(root, config, &upstream);
        let port = start_backend(
            op,
            root,
            &node,
            config,
            &upstream,
            BackendLaunch {
                port: None,
                start_hash: config_hash(config),
                platform: (),
            },
        )?;
        if let Err(error) = launch_original(
            source,
            root,
            Some(port),
            config.localization,
            Some(&upstream),
            code_share_home(config),
            config.three_p_mode,
            config.cowork,
            config.quick_write,
        ) {
            let _ = stop_proxy();
            let _ = restore_real_profile(&profile_sets(), root);
            return Err(error);
        }
        if config.three_p_mode {
            "已用第三方模式启动 Claude Desktop，推理走本地服务。".to_string()
        } else {
            "已通过本地兼容服务启动原版 Claude Desktop。".to_string()
        }
    } else {
        let _ = stop_proxy();
        // 切回 3p 前先恢复真实 profile（宿主重写 configLibrary 前，顺序不能反）。
        restore_real_profile(&profile_sets(), root)?;
        host().launch_three_p(source, root, config)?;
        "已启动原版 Claude Desktop 的 3p 模式。".to_string()
    };
    Ok((message, sync_summary))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gateway_only_requires_linux_and_three_p() {
        assert!(!gateway_only(false));
        #[cfg(target_os = "linux")]
        assert!(gateway_only(true));
        #[cfg(not(target_os = "linux"))]
        assert!(!gateway_only(true));
    }

    #[test]
    fn upstream_web_proxy_prefers_inherited_then_system_and_only_http() {
        let some = |value: &str| Some(value.to_string());
        assert_eq!(pick_upstream_web_proxy(some("http://10.0.0.1:8080"), some("http://127.0.0.1:7897")), some("http://10.0.0.1:8080"));
        assert_eq!(pick_upstream_web_proxy(None, some(" http://127.0.0.1:7897 ")), some("http://127.0.0.1:7897"));
        // socks 代理 Node 端不支持：跳过继承的，退回系统代理；都不行就直连。
        assert_eq!(pick_upstream_web_proxy(some("socks5://127.0.0.1:7898"), some("http://127.0.0.1:7897")), some("http://127.0.0.1:7897"));
        assert_eq!(pick_upstream_web_proxy(some("socks5://127.0.0.1:7898"), None), None);
        assert_eq!(pick_upstream_web_proxy(None, None), None);
    }

    #[test]
    fn dictation_asset_preparation_passes_detected_proxy_to_supported_node() {
        let mut command = Command::new("node");
        set_node_proxy_environment(&mut command, Some("http://proxy.example.test:3128"), true);
        assert_eq!(
            command
                .get_args()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            ["--use-env-proxy"],
        );
        let environment = command
            .get_envs()
            .map(|(name, value)| {
                (
                    name.to_string_lossy().into_owned(),
                    value.map(|value| value.to_string_lossy().into_owned()),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(environment.get("HTTP_PROXY").and_then(Option::as_deref), Some("http://proxy.example.test:3128"));
        assert_eq!(environment.get("HTTPS_PROXY").and_then(Option::as_deref), Some("http://proxy.example.test:3128"));
    }

    /// Desktop 更新（app.asar 变了）算配置变化：本地服务要重启才能换上新的官方页面。
    #[test]
    fn desktop_update_changes_the_config_hash() {
        let config = ClaudeLocalSettings::default();
        let before = hash_with_desktop(&config, Value::Null, Some((100, 1)));
        assert_eq!(before, hash_with_desktop(&config, Value::Null, Some((100, 1))));
        assert_ne!(before, hash_with_desktop(&config, Value::Null, Some((100, 2))), "修改时间变了");
        assert_ne!(before, hash_with_desktop(&config, Value::Null, Some((101, 1))), "大小变了");
    }

    /// macOS 经 open 启动：参数原样放在 --args 后，环境变量的增删照搬（open 会转给 Claude）。
    #[test]
    fn launch_services_command_keeps_args_and_env_changes() {
        let mut command = Command::new("/Applications/Claude.app/Contents/MacOS/Claude");
        command
            .args(["--proxy-server=http://127.0.0.1:4321", "--lang=zh-CN"])
            .env("ANTHROPIC_BASE_URL", "http://127.0.0.1:4321")
            .env_remove("HTTPS_PROXY");
        let open = via_launch_services(&command, Path::new("/Applications/Claude.app"));
        assert_eq!(open.get_program(), "/usr/bin/open");
        let args: Vec<_> = open.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        assert_eq!(
            args,
            ["-n", "/Applications/Claude.app", "--args", "--proxy-server=http://127.0.0.1:4321", "--lang=zh-CN"]
        );
        let envs: Vec<_> = open
            .get_envs()
            .map(|(key, value)| (key.to_string_lossy().into_owned(), value.map(|value| value.to_string_lossy().into_owned())))
            .collect();
        assert!(envs.contains(&("ANTHROPIC_BASE_URL".into(), Some("http://127.0.0.1:4321".into()))));
        assert!(envs.contains(&("HTTPS_PROXY".into(), None)), "删掉的变量也要在 open 上删掉");
    }

    /// 共用 ~/.claude：不设 CLAUDE_CONFIG_DIR（还要删掉继承的），旧的会话记录只补 projects/ 里缺的。
    #[test]
    fn sharing_home_drops_config_dir_and_merges_only_missing_transcripts() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("state/claude-local");
        let legacy = root.join("claude-code");
        fs::create_dir_all(legacy.join("projects/p1")).unwrap();
        fs::write(legacy.join("projects/p1/old.jsonl"), "from-full-mode").unwrap();
        fs::write(legacy.join("projects/p1/both.jsonl"), "full-copy").unwrap();
        fs::write(legacy.join("settings.json"), "{}").unwrap();
        let home = temp.path().join("home/.claude");
        fs::create_dir_all(home.join("projects/p1")).unwrap();
        fs::write(home.join("projects/p1/both.jsonl"), "cli-copy").unwrap();

        let mut command = Command::new("claude");
        command.env("CLAUDE_CONFIG_DIR", "/inherited");
        apply_code_dir(&mut command, &root, true, &home).unwrap();
        let config_dir: Vec<_> = command
            .get_envs()
            .filter(|(key, _)| key.to_string_lossy() == "CLAUDE_CONFIG_DIR")
            .collect();
        assert_eq!(config_dir.len(), 1);
        assert!(config_dir[0].1.is_none(), "共用时要删掉 CLAUDE_CONFIG_DIR");
        assert_eq!(fs::read_to_string(home.join("projects/p1/old.jsonl")).unwrap(), "from-full-mode");
        assert_eq!(fs::read_to_string(home.join("projects/p1/both.jsonl")).unwrap(), "cli-copy", "不覆盖命令行的");
        assert!(!home.join("settings.json").exists(), "只动 projects/，不碰用户的 settings.json");

        let mut isolated = Command::new("claude");
        apply_code_dir(&mut isolated, &root, false, &home).unwrap();
        let value = isolated
            .get_envs()
            .find(|(key, _)| key.to_string_lossy() == "CLAUDE_CONFIG_DIR")
            .and_then(|(_, value)| value.map(|value| value.to_owned()));
        assert_eq!(value, Some(full_code_dir(&root).into_os_string()), "独立模式照旧");
    }

    #[test]
    fn code_share_home_is_optional_in_stored_settings() {
        let old: ClaudeLocalSettings = serde_json::from_value(json!({"enabled": true})).unwrap();
        assert_eq!(old.code_share_home, None, "老配置没有这一项，按宿主默认");
        assert!(serde_json::to_value(&old).unwrap().get("codeShareHome").is_none());
        let on: ClaudeLocalSettings = serde_json::from_value(json!({"codeShareHome": true})).unwrap();
        assert_eq!(on.code_share_home, Some(true));
    }

    /// 共享会话目录：旧位置的会话记录补进共享目录，已有的文件不覆盖，原文件保留。
    #[test]
    fn legacy_full_code_dir_merges_missing_files_only() {
        let temp = tempfile::tempdir().unwrap();
        let legacy = temp.path().join("state/claude-local/claude-code");
        let shared = temp.path().join("shared/claude-code");
        fs::create_dir_all(legacy.join("projects/p1")).unwrap();
        fs::write(legacy.join("projects/p1/a.jsonl"), "from-codex").unwrap();
        fs::write(legacy.join("projects/p1/b.jsonl"), "old-b").unwrap();
        fs::create_dir_all(shared.join("projects/p1")).unwrap();
        fs::write(shared.join("projects/p1/b.jsonl"), "newer-b").unwrap();

        merge_legacy_full_code_dir(&legacy, &shared);
        assert_eq!(fs::read_to_string(shared.join("projects/p1/a.jsonl")).unwrap(), "from-codex");
        assert_eq!(fs::read_to_string(shared.join("projects/p1/b.jsonl")).unwrap(), "newer-b", "不覆盖");
        assert!(legacy.join("projects/p1/a.jsonl").exists(), "原文件保留");
        // 不存在的旧目录、同一目录都直接跳过。
        merge_legacy_full_code_dir(&temp.path().join("missing"), &shared);
        merge_legacy_full_code_dir(&shared, &shared);
    }

    #[test]
    fn model_compact_windows_merge_into_settings_and_clamp() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("claude-code");
        fs::create_dir_all(&dir).unwrap();
        // 已有设置（含用户自己的键）必须保留
        fs::write(dir.join("settings.json"), br#"{"theme":"dark","modelSettings":{"other":{"autoCompactWindow":300000}}}"#).unwrap();

        let windows = BTreeMap::from([
            ("relay/gpt-6.1-sol".to_string(), 1_100_000),
            ("relay/small".to_string(), 128_000),
        ]);
        write_model_compact_windows(&dir, &windows).unwrap();

        let settings: Value =
            serde_json::from_slice(&fs::read(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(settings["theme"], "dark");
        assert_eq!(settings["modelSettings"]["other"]["autoCompactWindow"], 300_000);
        assert_eq!(settings["modelSettings"]["relay/gpt-6.1-sol"]["autoCompactWindow"], 1_000_000);
        assert_eq!(settings["modelSettings"]["relay/small"]["autoCompactWindow"], 128_000);
    }

    #[test]
    fn friendly_model_names_read_like_product_names() {
        assert_eq!(friendly_model_name("gpt-6.1-sol"), "GPT-6.1 Sol");
        assert_eq!(friendly_model_name("gpt-5.6-terra"), "GPT-5.6 Terra");
        assert_eq!(friendly_model_name("deepseek-v4-flash"), "DeepSeek V4 Flash");
        assert_eq!(friendly_model_name("kimi-k3"), "Kimi K3");
        assert_eq!(friendly_model_name("glm-5.3"), "GLM-5.3");
        // Claude 系用连字符分版本号：还原成点；日期段照旧空格分隔
        assert_eq!(friendly_model_name("claude-opus-4-6"), "Claude Opus 4.6");
        assert_eq!(friendly_model_name("claude-opus-5-5"), "Claude Opus 5.5");
        assert_eq!(friendly_model_name("claude-fable-5"), "Claude Fable 5");
        assert_eq!(friendly_model_name("claude-fable-5-1"), "Claude Fable 5.1");
        assert_eq!(friendly_model_name("claude-haiku-4-5-20251001"), "Claude Haiku 4.5 20251001");
        assert_eq!(friendly_model_name("claude-3-5-sonnet-20241022"), "Claude 3.5 Sonnet 20241022");
        // 不认识的词保持原样，不会凭空变形
        assert_eq!(friendly_model_name("gpt-image-2-4k"), "GPT Image 2 4k");
    }

    /// mac 形状的单组 sets，与 `profile_sets_for(ProfilePlatform::MacOs, …)` 一致。
    fn mac_sets_at(support: &Path) -> Vec<ProfileSet> {
        vec![ProfileSet {
            data: support.join("Claude"),
            mode: support.join("Claude"),
            three_p: support.join("Claude-3p"),
        }]
    }

    fn orphan_fixture(temp: &tempfile::TempDir) -> (Vec<ProfileSet>, PathBuf, PathBuf, PathBuf) {
        let support = temp.path().join("support");
        let root = temp.path().join("state");
        let sets = mac_sets_at(&support);
        let target = support.join("Claude-3p/configLibrary");
        let backup = target.with_file_name(CONFIG_LIBRARY_BACKUP);
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&support).unwrap();
        (sets, root, target, backup)
    }

    #[test]
    fn orphan_config_library_backup_is_put_back_when_target_is_gone() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, target, backup) = orphan_fixture(&temp);
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("00000000.json"), b"{}").unwrap();

        let note = recover_orphan_config_library(&sets, &root).unwrap();
        assert!(note.is_some(), "收尾之后要给用户一句说明");
        assert!(target.join("00000000.json").is_file(), "目标不在就把备份放回去");
        assert!(!backup.exists());
    }

    #[test]
    fn orphan_config_library_backup_is_archived_when_target_exists() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, target, backup) = orphan_fixture(&temp);
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("fresh.json"), b"{}").unwrap();
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("old.json"), b"{}").unwrap();

        recover_orphan_config_library(&sets, &root).unwrap();
        assert!(target.join("fresh.json").is_file(), "Claude 重建的那份保持不动");
        assert!(!backup.exists(), "遗留备份不再卡住启动");
        let archived: Vec<_> = fs::read_dir(root.join("backups")).unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(archived.len(), 1);
        assert!(archived[0].starts_with("configLibrary-orphan-"), "{archived:?}");
    }

    #[test]
    fn tracked_config_library_backup_is_left_to_the_restore_step() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, target, backup) = orphan_fixture(&temp);
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&backup).unwrap();
        crate::fsutil::atomic_write(
            &switch_state_path(&root),
            &serde_json::to_vec_pretty(&json!({
                "applied": true,
                "deploymentMode": Value::Object(serde_json::Map::new()),
                "configLibraryMoved": true,
                "configLibraryBackup": backup.to_string_lossy(),
            }))
            .unwrap(),
        )
        .unwrap();

        assert_eq!(recover_orphan_config_library(&sets, &root).unwrap(), None);
        assert!(backup.exists(), "正常流程里的备份交给 restore_real_profile");
    }

    #[test]
    fn one_p_switch_no_longer_fails_on_a_leftover_backup() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, target, backup) = orphan_fixture(&temp);
        for app in ["Claude", "Claude-3p"] {
            let dir = temp.path().join("support").join(app);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("claude_desktop_config.json"), b"{\"mcpServers\":{}}").unwrap();
        }
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&backup).unwrap();

        apply_real_profile_one_p(&sets, &root).unwrap();
        assert!(switch_state_path(&root).is_file(), "这次要正常记下切换状态");
        assert!(backup.exists() && !target.exists(), "configLibrary 已挪开");
        let config: Value = serde_json::from_slice(
            &fs::read(temp.path().join("support/Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(config["deploymentMode"], json!("1p"));
    }

    #[test]
    fn backend_readiness_checks_http_identity_and_timeout() {
        let Some(node) = crate::node::locate_node() else {
            return;
        };
        let directory = tempfile::tempdir().unwrap();
        let ready_file = directory.path().join("ready.json");
        let fixture = r#"
const fs=require('node:fs'),http=require('node:http');
const receipt={instanceId:'fixture',pid:process.pid,mode:'mock',gatewayOnly:false};
const server=http.createServer((req,res)=>{
  const body=JSON.stringify({...receipt,instanceId:process.argv[2],gatewayOnly:process.argv[3]==='true'});
  res.writeHead(200,{'content-type':'application/json','content-length':Buffer.byteLength(body)});
  res.end(body);
});
server.listen(0,'127.0.0.1',()=>{
  receipt.port=server.address().port;
  fs.writeFileSync(process.argv[1],JSON.stringify(receipt));
});
"#;
        for (identity, mode) in [
            ("fixture", "false"),
            ("stale-instance", "false"),
            ("fixture", "true"),
        ] {
            let mut child = Command::new(&node)
                .args(["-e", fixture])
                .arg(&ready_file)
                .args([identity, mode])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let outcome = wait_backend_ready(
                &mut child,
                &ready_file,
                "fixture",
                false,
                if identity == "fixture" && mode == "false" {
                    Duration::from_secs(3)
                } else {
                    Duration::from_millis(250)
                },
            );
            let _ = child.kill();
            let _ = child.wait();
            if identity == "fixture" && mode == "false" {
                assert!(outcome.is_ok(), "当前进程和 HTTP 身份均匹配时应就绪");
            } else {
                assert!(outcome.unwrap_err().to_string().contains("超时"));
            }
        }
    }

    #[test]
    fn local_mode_defaults_preserve_original_launch() {
        let config: ClaudeLocalSettings = serde_json::from_value(json!({})).unwrap();
        assert!(!config.enabled);
        assert!(config.localization && config.voice_input);
        assert!(!config.computer_use && !config.background_mode);
    }

    #[test]
    fn ready_receipt_requires_current_process_instance_and_port() {
        let valid = json!({"instanceId":"current","pid":123,"mode":"mock","port":49123,"gatewayOnly":false});
        assert_eq!(parse_ready(&valid, "current", 123, false), Some(49123));
        assert_eq!(parse_ready(&valid, "current", 123, true), None);
        assert_eq!(parse_ready(&valid, "old", 123, false), None);
        assert_eq!(parse_ready(&valid, "current", 999, false), None);
        for port in [0, 65536] {
            let mut value = valid.clone();
            value["port"] = json!(port);
            assert_eq!(parse_ready(&value, "current", 123, false), None);
        }
    }

    #[test]
    fn local_launch_is_isolated_without_copy_or_integrity_flags() {
        let args = local_launch_args(Path::new("/state/claude local"), 45123, true);
        assert!(args.contains(&"--proxy-server=http://127.0.0.1:45123".to_string()));
        // 完整功能模式直接使用真实 Claude profile，不传 --user-data-dir
        assert!(!args.iter().any(|arg| arg.starts_with("--user-data-dir")));
        assert!(args.contains(&"--lang=zh-CN".to_string()));
        let no_localization = local_launch_args(Path::new("/state/claude local"), 45123, false);
        assert!(!no_localization.iter().any(|arg| arg.starts_with("--lang=")));
        assert!(
            !args
                .iter()
                .any(|arg| arg.contains("inspect") || arg.contains("disable-web-security"))
        );
    }

    #[test]
    fn real_profile_switch_round_trips_deployment_mode_and_config_library() {
        let dir = tempfile::tempdir().unwrap();
        let app_support = dir.path().join("support");
        let state_root = dir.path().join("state");
        fs::create_dir_all(app_support.join("Claude")).unwrap();
        fs::create_dir_all(app_support.join("Claude-3p/configLibrary")).unwrap();
        fs::write(
            app_support.join("Claude/claude_desktop_config.json"),
            r#"{"deploymentMode":"3p","preferences":{"theme":"dark"}}"#,
        )
        .unwrap();
        fs::write(
            app_support.join("Claude-3p/claude_desktop_config.json"),
            r#"{"deploymentMode":"3p"}"#,
        )
        .unwrap();
        fs::write(app_support.join("Claude-3p/configLibrary/lib"), b"lib").unwrap();

        let sets = mac_sets_at(&app_support);
        apply_real_profile_one_p(&sets, &state_root).unwrap();
        // 幂等：第二次 apply 不重复写状态
        apply_real_profile_one_p(&sets, &state_root).unwrap();

        let one_p: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(one_p["deploymentMode"], json!("1p"));
        assert_eq!(one_p["preferences"]["theme"], json!("dark"));
        let one_p_3p: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude-3p/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(one_p_3p["deploymentMode"], json!("1p"));
        assert!(!app_support.join("Claude-3p/configLibrary").exists());
        assert!(
            app_support
                .join("Claude-3p")
                .join(CONFIG_LIBRARY_BACKUP)
                .is_dir()
        );
        assert!(state_root.join(SWITCH_STATE_FILE).is_file());

        restore_real_profile(&sets, &state_root).unwrap();
        let restored: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(restored["deploymentMode"], json!("3p"));
        let restored_3p: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude-3p/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(restored_3p["deploymentMode"], json!("3p"));
        assert!(app_support.join("Claude-3p/configLibrary/lib").is_file());
        assert!(!state_root.join(SWITCH_STATE_FILE).exists());
        // 恢复后再次 restore 是空操作
        restore_real_profile(&sets, &state_root).unwrap();
    }

    fn read_json(path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn three_p_mode_writes_its_own_gateway_config_and_restores_the_users() {
        let dir = tempfile::tempdir().unwrap();
        let support = dir.path().join("support");
        let state = dir.path().join("state");
        fs::create_dir_all(support.join("Claude")).unwrap();
        fs::create_dir_all(support.join("Claude-3p/configLibrary")).unwrap();
        fs::write(support.join("Claude/claude_desktop_config.json"), r#"{"deploymentMode":"1p","preferences":{"theme":"dark"}}"#).unwrap();
        // 用户原有的第三方模式配置（比如 Magpie 写的）。
        fs::write(support.join("Claude-3p/configLibrary/_meta.json"), r#"{"appliedId":"user"}"#).unwrap();
        let sets = mac_sets_at(&support);
        let upstream = Upstream {
            root: "https://relay.example".into(),
            token: "sk-test".into(),
            default_model: "relay/opus".into(),
            models: vec!["relay/opus".into(), "relay/flash".into()],
            model_names: [("relay/flash".to_string(), json!({ "name": "Flash" }))].into_iter().collect(),
            ..Upstream::default()
        };

        apply_real_profile(&sets, &state, "3p").unwrap();
        write_gateway_library(&sets, &gateway_config_entry(54321, &upstream)).unwrap();
        // 同一模式再来一次（换了端口）：不报错，配置跟着更新。
        apply_real_profile(&sets, &state, "3p").unwrap();
        write_gateway_library(&sets, &gateway_config_entry(54322, &upstream)).unwrap();

        assert_eq!(read_json(&support.join("Claude/claude_desktop_config.json"))["deploymentMode"], json!("3p"));
        let library = support.join("Claude-3p/configLibrary");
        assert!(is_managed_gateway_library(&library));
        let meta = read_json(&library.join("_meta.json"));
        assert_eq!(meta["appliedId"], json!(GATEWAY_CONFIG_ID));
        let entry = read_json(&library.join(format!("{GATEWAY_CONFIG_ID}.json")));
        assert_eq!(entry["inferenceProvider"], json!("gateway"));
        assert_eq!(entry["inferenceGatewayBaseUrl"], json!("http://127.0.0.1:54322"));
        assert_eq!(entry["inferenceGatewayApiKey"], json!("sk-test"));
        assert_eq!(entry["inferenceModels"], json!(["relay/opus", { "name": "relay/flash", "labelOverride": "Flash" }]));
        assert_eq!(read_json(&support.join("Claude-3p").join(CONFIG_LIBRARY_BACKUP).join("_meta.json"))["appliedId"], json!("user"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(library.join(format!("{GATEWAY_CONFIG_ID}.json"))).unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "配置里有上游 Key，只给本人读");
        }

        restore_real_profile(&sets, &state).unwrap();
        let restored = read_json(&support.join("Claude/claude_desktop_config.json"));
        assert_eq!(restored["deploymentMode"], json!("1p"));
        assert_eq!(restored["preferences"]["theme"], json!("dark"));
        assert_eq!(read_json(&library.join("_meta.json"))["appliedId"], json!("user"), "放回用户原来的配置");
        assert!(!support.join("Claude-3p").join(CONFIG_LIBRARY_BACKUP).exists());
        assert!(!state.join(SWITCH_STATE_FILE).exists());
    }

    #[test]
    fn switching_between_full_and_three_p_modes_restores_in_between() {
        let dir = tempfile::tempdir().unwrap();
        let support = dir.path().join("support");
        let state = dir.path().join("state");
        fs::create_dir_all(support.join("Claude")).unwrap();
        fs::write(support.join("Claude/claude_desktop_config.json"), r#"{"deploymentMode":"3p"}"#).unwrap();
        let sets = mac_sets_at(&support);
        let upstream = Upstream { token: "k".into(), default_model: "m".into(), ..Upstream::default() };

        apply_real_profile_one_p(&sets, &state).unwrap();
        assert_eq!(read_json(&state.join(SWITCH_STATE_FILE))["mode"], json!("1p"));
        apply_real_profile(&sets, &state, "3p").unwrap();
        write_gateway_library(&sets, &gateway_config_entry(1, &upstream)).unwrap();
        let switched = read_json(&state.join(SWITCH_STATE_FILE));
        assert_eq!(switched["mode"], json!("3p"));
        // 记下的是用户最初的值，不是中间那次 1p。
        // 和产品代码一样逐段 join：Windows 上 "Claude/claude_desktop_config.json" 拼出来的分隔符对不上记录里的键。
        let main_config = support.join("Claude").join("claude_desktop_config.json").to_string_lossy().into_owned();
        assert_eq!(switched["deploymentMode"][main_config.as_str()], json!("3p"));
        apply_real_profile_one_p(&sets, &state).unwrap();
        assert!(!support.join("Claude-3p/configLibrary").exists(), "回到完整功能模式时删掉第三方模式的配置");
        assert_eq!(read_json(&support.join("Claude/claude_desktop_config.json"))["deploymentMode"], json!("1p"));
        restore_real_profile(&sets, &state).unwrap();
        assert_eq!(read_json(&support.join("Claude/claude_desktop_config.json"))["deploymentMode"], json!("3p"));
    }

    #[test]
    fn claude_launched_in_three_p_mode_is_recognized_by_its_marker() {
        let listing = format!("4509 /Applications/Claude.app/Contents/MacOS/Claude {} --lang=zh-CN\n4600 /Applications/Claude.app/Contents/MacOS/Claude", gateway_flag(53514));
        assert!(processes_use_proxy(&listing, 53514));
        assert!(!processes_use_proxy(&listing, 5351));
        assert_eq!(claude_pids_on_proxy(&listing, 53514), vec![4509]);
    }

    #[test]
    fn real_profile_switch_preserves_missing_deployment_mode() {
        let dir = tempfile::tempdir().unwrap();
        let app_support = dir.path().join("support");
        let state_root = dir.path().join("state");
        fs::create_dir_all(app_support.join("Claude")).unwrap();
        fs::create_dir_all(app_support.join("Claude-3p")).unwrap();
        fs::write(
            app_support.join("Claude/claude_desktop_config.json"),
            r#"{"preferences":{"theme":"dark"}}"#,
        )
        .unwrap();
        let sets = mac_sets_at(&app_support);
        apply_real_profile_one_p(&sets, &state_root).unwrap();
        let applied: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(applied["deploymentMode"], json!("1p"));
        restore_real_profile(&sets, &state_root).unwrap();
        let restored: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert!(restored.get("deploymentMode").is_none());
        assert_eq!(restored["preferences"]["theme"], json!("dark"));
    }

    #[test]
    fn embedded_assets_do_not_contain_recorded_accounts_or_certificates() {
        let dir = tempfile::tempdir().unwrap();
        install_assets(dir.path()).unwrap();
        assert!(dir.path().join("proxy.mjs").is_file());
        assert!(dir.path().join("page-shim.js").is_file());
        assert!(dir.path().join("official-assets.mjs").is_file());
        assert!(dir.path().join("catalogs/dynamic/zh-Hans.json").is_file());
        let versions = template_versions();
        assert!(!versions.is_empty(), "至少内嵌一个录制版本");
        for version in &versions {
            assert!(dir.path().join(format!("mock/{}/bootstrap.json", version.build)).is_file());
        }
        assert!(dir.path().join("mock/.codex-plus-template").is_file());
        assert!(!dir.path().join("ca").exists());
        assert!(!dir.path().join("vendor").exists());
        assert!(
            !all_assets().any(|(name, _)| name.contains("ion-dist.asar"))
        );
    }

    #[test]
    fn embedded_mock_template_is_sanitized() {
        let dir = tempfile::tempdir().unwrap();
        install_assets(dir.path()).unwrap();
        for version in template_versions() {
        let base = dir.path().join("mock").join(&version.build);
        let text = fs::read_to_string(base.join("bootstrap.json")).unwrap();
        let bootstrap: Value = serde_json::from_str(&text).unwrap();
        // 保留 GrowthBook / 模型选择器 / 计划形状
        assert!(
            bootstrap["org_growthbook"]["features"]
                .as_object()
                .is_some_and(|f| !f.is_empty())
        );
        // 新版录制里没有顶层 activeOrganization，组织只在 account.memberships 里（本地服务运行时自己补上 activeOrganization）。
        let org = if bootstrap["activeOrganization"].is_object() {
            &bootstrap["activeOrganization"]
        } else {
            &bootstrap["account"]["memberships"][0]["organization"]
        };
        assert!(
            org["claude_ai_bootstrap_models_config"]
                .as_array()
                .is_some_and(|m| !m.is_empty())
        );
        // 只允许合成账号字段；不得残留真实邮箱/其它 uuid
        assert_eq!(
            bootstrap["account"]["email_address"],
            json!("local@claude.local")
        );
        assert_eq!(bootstrap["account"]["full_name"], json!("Local User"));
        assert_eq!(org["name"], json!("Local"));
        // 允许公共支持邮箱（@anthropic.com 出现在 GrowthBook 文案里）与合成域；
        // 其它邮箱一律不得残留。
        for cap in text.split('"').filter(|s| s.contains('@')) {
            let emails: Vec<&str> = cap
                .split(|c: char| {
                    !c.is_alphanumeric() && c != '@' && c != '.' && c != '-' && c != '_'
                })
                .filter(|s| {
                    s.contains('@') && s.rsplit('@').next().is_some_and(|d| d.contains('.'))
                })
                .collect();
            for email in emails {
                let email = email.trim_end_matches('.');
                assert!(
                    email.ends_with("@claude.local")
                        || email.ends_with("@anthropic.com")
                        || email.ends_with("@example.com")
                        // Anthropic 连接器文案里的占位示例（「例如 you@company.com」）。
                        || email == "you@company.com"
                        || email.ends_with(".iam.gserviceaccount.com"),
                    "unexpected personal email in template: {email}"
                );
            }
        }
        let convos = fs::read_to_string(base.join("api/conversations.json")).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&convos).unwrap()["data"],
            json!([])
        );
        }
    }

    #[test]
    fn embedded_template_shell_matches_bootstrap() {
        // 模板外壳与模板数据必须是同一个前端版本：换了其中一个，界面会错乱、Code 页卡在加载。
        let dir = tempfile::tempdir().unwrap();
        install_assets(dir.path()).unwrap();
        for version in template_versions() {
        let base = dir.path().join("mock").join(&version.build);
        let shell = fs::read_to_string(base.join("shell.html")).unwrap();
        let bootstrap: Value = serde_json::from_str(
            &fs::read_to_string(base.join("bootstrap.json")).unwrap(),
        )
        .unwrap();
        let build_id = shell
            .split("data-build-id=\"")
            .nth(1)
            .and_then(|rest| rest.split('"').next())
            .expect("shell.html 没有 data-build-id");
        assert_eq!(
            bootstrap["gated_imports_build_id"].as_str(),
            Some(build_id),
            "mock-templates/{}/shell.html 与 bootstrap.json 不是同一次录制",
            version.build
        );
        assert_eq!(build_id, version.build, "模板目录名要等于它的前端 build id");
        assert!(version.built_at.is_some(), "外壳里要有 data-build-timestamp（设置里按它显示日期、选最新）");
        // 公开页面：不得带账号 uuid、邮箱（公共支持邮箱除外）或 API key。
        assert!(!shell.contains("sk-ant"));
        let is_hex = |s: &str| s.chars().all(|c| c.is_ascii_hexdigit());
        let uuid_like = shell.as_bytes().windows(36).any(|w| {
            let s = std::str::from_utf8(w).unwrap_or("");
            let parts: Vec<&str> = s.split('-').collect();
            parts.len() == 5
                && [8, 4, 4, 4, 12].iter().zip(&parts).all(|(n, p)| p.len() == *n && is_hex(p))
        });
        assert!(!uuid_like, "shell.html 里不应有 uuid");
        for word in shell.split(|c: char| c.is_whitespace() || "\"'<>(),;".contains(c)) {
            if let Some((local, domain)) = word.split_once('@') {
                if !local.is_empty() && domain.contains('.') && domain.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
                    assert!(domain.ends_with("anthropic.com"), "unexpected email in shell.html: {word}");
                }
            }
        }
        }
    }

    #[test]
    fn install_assets_drops_the_flat_template_and_versions_no_longer_shipped() {
        let dir = tempfile::tempdir().unwrap();
        let mock = dir.path().join("mock");
        fs::create_dir_all(mock.join("api")).unwrap();
        fs::create_dir_all(mock.join("retired-build/api")).unwrap();
        fs::write(mock.join("bootstrap.json"), "{}").unwrap();
        fs::write(mock.join("shell.html"), "old").unwrap();
        fs::write(mock.join("retired-build/bootstrap.json"), "{}").unwrap();
        install_assets(dir.path()).unwrap();
        assert!(!mock.join("bootstrap.json").exists());
        assert!(!mock.join("shell.html").exists());
        assert!(!mock.join("api").exists());
        assert!(!mock.join("retired-build").exists());
        assert!(mock.join(".codex-plus-template").is_file());
        let versions = template_versions();
        assert!(versions.windows(2).all(|pair| pair[0].built_at >= pair[1].built_at), "新的在前");
        for version in versions {
            assert!(mock.join(&version.build).join("shell.html").is_file());
        }
    }

    #[test]
    fn resume_port_only_when_claude_is_still_attached() {
        let attached = format!("4509 /Applications/Claude.app/Contents/MacOS/Claude {}", proxy_flag(53514));
        assert_eq!(resume_port(false, Some(53514), &attached, true), Some(53514));
        assert_eq!(resume_port(false, Some(53514), "", true), None, "没挂接不恢复");
        assert_eq!(resume_port(false, Some(5351), &attached, true), None, "端口不匹配不恢复");
        assert_eq!(resume_port(false, Some(53514), &attached, false), None, "未开完整功能不恢复");
        assert_eq!(resume_port(true, Some(53514), &attached, true), None, "runtime 在时不恢复");
        assert_eq!(resume_port(false, None, &attached, true), None);
    }

    /// 显示名与套餐：缺字段走默认（ultra / 空名→Local User），非法值被规范化。
    #[test]
    fn display_name_and_plan_defaults_and_normalization() {
        let config: crate::settings::ClaudeLocalSettings =
            serde_json::from_str("{}").unwrap();
        assert_eq!(config.plan, "ultra");
        assert_eq!(config.display_name, "");
        assert_eq!(config.normalized_plan(), "ultra");
        assert_eq!(config.effective_display_name(), "Local User");

        let mut config = crate::settings::ClaudeLocalSettings::default();
        for (raw, expected) in [("FREE", "free"), ("Pro", "pro"), ("max", "max"), (" vip ", "ultra")] {
            config.plan = raw.into();
            assert_eq!(config.normalized_plan(), expected, "{raw}");
        }
        config.display_name = "  张三\u{1f600}  ".into();
        assert_eq!(config.effective_display_name(), "张三\u{1f600}");
        config.display_name = "a\nb\t".into();
        assert_eq!(config.effective_display_name(), "ab");
        config.display_name = "x".repeat(80);
        assert_eq!(config.effective_display_name().chars().count(), 64);
        config.display_name = " \t\n ".into();
        assert_eq!(config.effective_display_name(), "Local User");
    }

    /// 「隐藏无供应商的模型」默认开：老配置里没有这个键也按开处理，显式关掉能存住。
    #[test]
    fn hide_unrouted_models_defaults_on_for_old_configs() {
        let old: ClaudeLocalSettings = serde_json::from_value(json!({"enabled": true})).unwrap();
        assert!(old.hide_unrouted_models);
        let off: ClaudeLocalSettings =
            serde_json::from_value(json!({"hideUnroutedModels": false})).unwrap();
        assert!(!off.hide_unrouted_models);
        assert_eq!(flag(off.hide_unrouted_models), "0");
    }

    /// 完整功能模式不把继承来的代理变量交给 Claude：大小写两套都显式删除。
    #[test]
    fn full_mode_launch_strips_inherited_proxy_vars() {
        let mut command = Command::new("claude");
        command.env("HTTPS_PROXY", "http://127.0.0.1:7897");
        strip_inherited_proxy(&mut command);
        let removed: Vec<String> = command
            .get_envs()
            .filter(|(_, value)| value.is_none())
            .map(|(key, _)| key.to_string_lossy().into_owned())
            .collect();
        for name in ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] {
            assert!(
                removed.iter().any(|key| {
                    key == name || (cfg!(windows) && key.eq_ignore_ascii_case(name))
                }),
                "{name} 未被删除：{removed:?}"
            );
        }
    }

    /// 邮箱：缺字段/空串走默认，合法值 trim 后落盘，格式不对拒绝保存。
    #[test]
    fn email_defaults_normalization_and_validation() {
        let config: crate::settings::ClaudeLocalSettings =
            serde_json::from_str("{}").unwrap();
        assert_eq!(config.email, "");
        assert_eq!(config.effective_email(), "local@claude.local");

        let saved = validate_config(crate::settings::ClaudeLocalSettings {
            email: "  me@example.com  ".into(),
            ..crate::settings::ClaudeLocalSettings::default()
        })
        .unwrap();
        assert_eq!(saved.email, "me@example.com");

        let saved = validate_config(crate::settings::ClaudeLocalSettings {
            email: " \t ".into(),
            ..crate::settings::ClaudeLocalSettings::default()
        })
        .unwrap();
        assert_eq!(saved.email, "local@claude.local");

        let too_long = format!("{}@b.c", "a".repeat(260));
        for bad in ["no-at", "@b.c", "a@", "a b@c.d", "a@b\nc", too_long.as_str()] {
            let config = crate::settings::ClaudeLocalSettings {
                email: bad.into(),
                ..crate::settings::ClaudeLocalSettings::default()
            };
            assert!(validate_config(config.clone()).is_err(), "{bad:?}");
            // 手改设置文件写坏时，启动仍按默认邮箱。
            assert_eq!(config.effective_email(), "local@claude.local", "{bad:?}");
        }
    }

    /// 代理端口按整词匹配：5351 不能误伤 53514、535140，行尾无空格也算。
    #[test]
    fn processes_use_proxy_matches_the_whole_flag() {
        let main = format!("4509 /Applications/Claude.app/Contents/MacOS/Claude {} --disable-http-cache --lang=zh-CN", proxy_flag(53514));
        for (processes, port, expected) in [
            (main.as_str(), 53514, true),
            (main.as_str(), 5351, false),
            (main.as_str(), 53515, false),
        ] {
            assert_eq!(processes_use_proxy(processes, port), expected, "{port}");
        }
        // 标志在行尾（后面没有空白）也要算。
        let tail = format!("4509 /Applications/Claude.app/Contents/MacOS/Claude {}", proxy_flag(53514));
        assert!(processes_use_proxy(&tail, 53514));
        // 不带该标志的用户自己开的 Claude 不算。
        assert!(!processes_use_proxy("4509 /Applications/Claude.app/Contents/MacOS/Claude", 53514));
    }

    /// pgrep -fl 输出里只取端口精确匹配的 Claude 主进程：helper 行和别的端口行都不算。
    #[test]
    fn claude_pids_on_proxy_picks_only_the_main_process_on_that_port() {
        let listing = format!(
            "4509 /Applications/Claude.app/Contents/MacOS/Claude {} --disable-http-cache
             4512 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer)
             77248 /Applications/Claude.app/Contents/MacOS/Claude {}",
            proxy_flag(53514),
            proxy_flag(63917),
        );
        assert_eq!(claude_pids_on_proxy(&listing, 53514), vec![4509]);
        assert_eq!(claude_pids_on_proxy(&listing, 63917), vec![77248]);
        assert!(claude_pids_on_proxy(&listing, 5351).is_empty());
        assert!(claude_pids_on_proxy("", 53514).is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_profiles_use_default_and_custom_xdg_config() {
        let base = crate::user_dirs::BaseDirs::new().unwrap();
        let sets = profile_sets();
        let expected = if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
            PathBuf::from(xdg)
        } else {
            base.home_dir().join(".config")
        };
        assert_eq!(sets.len(), 1);
        assert_eq!(sets[0].data, expected.join("Claude"));
        assert_eq!(sets[0].mode, sets[0].data);
        assert_eq!(sets[0].three_p, expected.join("Claude-3p"));
        if std::env::var_os("XDG_CONFIG_HOME").is_none() {
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "backend::tests::linux_profiles_use_default_and_custom_xdg_config",
                ])
                .env("XDG_CONFIG_HOME", base.home_dir().join("custom config"))
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stdout)
            );
        }
    }

    #[test]
    fn profile_sets_cover_mac_and_windows_layouts() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sets = profile_sets_for(ProfilePlatform::MacOs, &home);
        assert_eq!(sets.len(), 1);
        let support = home.join("Library/Application Support");
        assert_eq!(sets[0].data, support.join("Claude"));
        assert_eq!(sets[0].mode, support.join("Claude"), "mac 上 data 与 mode 相同");
        assert_eq!(sets[0].three_p, support.join("Claude-3p"));

        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        let packages = local.join("Packages");
        for name in [
            "Claude_pzs8sxrjxfjjc",
            "AnthropicPBC.Claude_fnn82j28hfe8t",
            "Other_x",
        ] {
            fs::create_dir_all(packages.join(name)).unwrap();
        }
        let sets = profile_sets_for(
            ProfilePlatform::Windows {
                roaming: Some(&roaming),
                local: Some(&local),
            },
            &home,
        );
        assert_eq!(sets.len(), 3, "classic + 两组 packaged，Other 被忽略");
        assert_eq!(sets[0].data, roaming.join("Claude"));
        assert_eq!(sets[0].mode, local.join("Claude"));
        assert_eq!(sets[0].three_p, local.join("Claude-3p"));
        // 排序后 AnthropicPBC.Claude_… 在 Claude_… 之前。
        for (set, package) in sets[1..].iter().zip([
            "AnthropicPBC.Claude_fnn82j28hfe8t",
            "Claude_pzs8sxrjxfjjc",
        ]) {
            let cache = packages.join(package).join("LocalCache");
            assert_eq!(set.data, cache.join("Roaming").join("Claude"));
            assert_eq!(set.mode, cache.join("Local").join("Claude"));
            assert_eq!(set.three_p, cache.join("Local").join("Claude-3p"));
        }
    }

    #[test]
    fn desktop_config_paths_preserve_mac_order_and_dedupe() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sets = profile_sets_for(ProfilePlatform::MacOs, &home);
        let support = home.join("Library/Application Support");
        assert_eq!(
            desktop_config_paths(&sets),
            vec![
                support.join("Claude/claude_desktop_config.json"),
                support.join("Claude-3p/claude_desktop_config.json"),
            ],
            "macOS 的结果与顺序必须保持不变"
        );

        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        fs::create_dir_all(local.join("Packages").join("Claude_abc")).unwrap();
        let sets = profile_sets_for(
            ProfilePlatform::Windows {
                roaming: Some(&roaming),
                local: Some(&local),
            },
            &home,
        );
        let paths = desktop_config_paths(&sets);
        assert_eq!(paths.len(), sets.len() * 3, "每组 data/mode/three_p 各一份");
        let mut sorted = paths.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(paths.len(), sorted.len(), "不能有重复路径");
    }

    #[test]
    fn real_profile_switch_handles_multiple_windows_profile_sets() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        fs::create_dir_all(local.join("Packages").join("Claude_abc")).unwrap();
        let sets = profile_sets_for(
            ProfilePlatform::Windows {
                roaming: Some(&roaming),
                local: Some(&local),
            },
            &home,
        );
        assert_eq!(sets.len(), 2, "classic + 一组 packaged");
        let root = temp.path().join("state");
        for set in &sets {
            for dir in [&set.data, &set.mode, &set.three_p] {
                fs::create_dir_all(dir).unwrap();
                fs::write(
                    dir.join("claude_desktop_config.json"),
                    r#"{"deploymentMode":"3p"}"#,
                )
                .unwrap();
            }
            let library = set.three_p.join("configLibrary");
            fs::create_dir_all(&library).unwrap();
            fs::write(library.join("lib"), b"lib").unwrap();
        }

        apply_real_profile_one_p(&sets, &root).unwrap();
        for set in &sets {
            for dir in [&set.data, &set.mode, &set.three_p] {
                let config: Value = serde_json::from_slice(
                    &fs::read(dir.join("claude_desktop_config.json")).unwrap(),
                )
                .unwrap();
                assert_eq!(config["deploymentMode"], json!("1p"), "{}", dir.display());
            }
            let backup = set
                .three_p
                .join("configLibrary")
                .with_file_name(CONFIG_LIBRARY_BACKUP);
            assert!(!set.three_p.join("configLibrary").exists());
            assert!(backup.join("lib").is_file(), "{}", backup.display());
        }

        restore_real_profile(&sets, &root).unwrap();
        for set in &sets {
            for dir in [&set.data, &set.mode, &set.three_p] {
                let config: Value = serde_json::from_slice(
                    &fs::read(dir.join("claude_desktop_config.json")).unwrap(),
                )
                .unwrap();
                assert_eq!(config["deploymentMode"], json!("3p"), "{}", dir.display());
            }
            assert!(set.three_p.join("configLibrary/lib").is_file());
            assert!(
                !set
                    .three_p
                    .join("configLibrary")
                    .with_file_name(CONFIG_LIBRARY_BACKUP)
                    .exists()
            );
        }
        assert!(!root.join(SWITCH_STATE_FILE).exists());
    }

    #[test]
    fn egress_proxy_config_round_trips_with_existing_library() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        fs::create_dir_all(local.join("Packages").join("Claude_abc")).unwrap();
        let sets = profile_sets_for(
            ProfilePlatform::Windows {
                roaming: Some(&roaming),
                local: Some(&local),
            },
            &home,
        );
        let root = temp.path().join("state");
        for set in &sets {
            fs::create_dir_all(set.three_p.parent().unwrap()).unwrap();
        }
        let user_lib = sets[0].three_p.join("configLibrary");
        fs::create_dir_all(&user_lib).unwrap();
        fs::write(user_lib.join("_meta.json"), r#"{"appliedId":"user"}"#).unwrap();

        apply_real_profile_one_p(&sets, &root).unwrap();
        apply_egress_proxy_config(&sets, 54702).unwrap();
        for set in &sets {
            let library = set.three_p.join("configLibrary");
            assert!(is_managed_egress_config_library(&library));
            let config: Value =
                serde_json::from_slice(&fs::read(library.join(format!("{EGRESS_CONFIG_ID}.json"))).unwrap())
                    .unwrap();
            assert_eq!(config.as_object().unwrap().len(), 1, "只写 egressProxyUrl");
            assert_eq!(config["egressProxyUrl"], json!("http://127.0.0.1:54702"));
        }
        // 更新端口时允许覆盖自己的临时配置。
        apply_egress_proxy_config(&sets, 54703).unwrap();
        let config: Value = serde_json::from_slice(
            &fs::read(
                sets[0]
                    .three_p
                    .join("configLibrary")
                    .join(format!("{EGRESS_CONFIG_ID}.json")),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(config["egressProxyUrl"], json!("http://127.0.0.1:54703"));

        restore_real_profile(&sets, &root).unwrap();
        assert_eq!(
            fs::read_to_string(user_lib.join("_meta.json")).unwrap(),
            r#"{"appliedId":"user"}"#
        );
        assert!(!sets[1].three_p.join("configLibrary").exists());
    }

    #[test]
    fn egress_proxy_config_works_without_existing_library() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        let sets = profile_sets_for(
            ProfilePlatform::Windows {
                roaming: Some(&roaming),
                local: Some(&local),
            },
            &home,
        );
        let root = temp.path().join("state");

        apply_real_profile_one_p(&sets, &root).unwrap();
        apply_egress_proxy_config(&sets, 54704).unwrap();
        let library = sets[0].three_p.join("configLibrary");
        assert!(is_managed_egress_config_library(&library));
        assert!(library.join(format!("{EGRESS_CONFIG_ID}.json")).is_file());

        restore_real_profile(&sets, &root).unwrap();
        assert!(!library.exists(), "没有用户配置时退出后不应留下临时目录");
    }

    #[test]
    fn legacy_switch_state_still_restores_config_library() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, target, backup) = orphan_fixture(&temp);
        fs::create_dir_all(&target).unwrap();
        let support = temp.path().join("support");
        fs::create_dir_all(support.join("Claude")).unwrap();
        fs::write(
            support.join("Claude/claude_desktop_config.json"),
            r#"{"deploymentMode":"1p"}"#,
        )
        .unwrap();
        // 旧格式状态文件：单条 configLibraryMoved + configLibraryBackup。
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("lib"), b"lib").unwrap();
        fs::remove_dir_all(&target).unwrap();
        crate::fsutil::atomic_write(
            &switch_state_path(&root),
            &serde_json::to_vec_pretty(&json!({
                "applied": true,
                "deploymentMode": {
                    support.join("Claude/claude_desktop_config.json").to_string_lossy(): "3p",
                },
                "configLibraryMoved": true,
                "configLibraryBackup": backup.to_string_lossy(),
            }))
            .unwrap(),
        )
        .unwrap();

        restore_real_profile(&sets, &root).unwrap();
        assert!(target.join("lib").is_file(), "旧格式记录的备份要能放回");
        assert!(!backup.exists());
        let config: Value = serde_json::from_slice(
            &fs::read(support.join("Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(config["deploymentMode"], json!("3p"));
        assert!(!root.join(SWITCH_STATE_FILE).exists());
    }

    #[test]
    fn orphan_backup_tracked_by_legacy_state_is_left_alone() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, _target, backup) = orphan_fixture(&temp);
        fs::create_dir_all(&backup).unwrap();
        // 旧格式只记主集合那份备份：路径一致才算被跟踪。
        crate::fsutil::atomic_write(
            &switch_state_path(&root),
            &serde_json::to_vec_pretty(&json!({
                "applied": true,
                "configLibraryMoved": true,
                "configLibraryBackup": backup.to_string_lossy(),
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(recover_orphan_config_library(&sets, &root).unwrap(), None);
        assert!(backup.exists(), "被旧格式状态文件跟踪的备份交给 restore");
    }

    #[test]
    fn orphan_recovery_handles_each_profile_set_independently() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        fs::create_dir_all(local.join("Packages").join("Claude_abc")).unwrap();
        let sets = profile_sets_for(
            ProfilePlatform::Windows {
                roaming: Some(&roaming),
                local: Some(&local),
            },
            &home,
        );
        assert_eq!(sets.len(), 2);
        let root = temp.path().join("state");
        fs::create_dir_all(&root).unwrap();
        // 第一组：目标不在 → 备份放回。
        let backup0 = sets[0]
            .three_p
            .join("configLibrary")
            .with_file_name(CONFIG_LIBRARY_BACKUP);
        fs::create_dir_all(&backup0).unwrap();
        // 第二组：目标也在 → 备份归档。
        let target1 = sets[1].three_p.join("configLibrary");
        let backup1 = target1.with_file_name(CONFIG_LIBRARY_BACKUP);
        fs::create_dir_all(&target1).unwrap();
        fs::create_dir_all(&backup1).unwrap();

        let note = recover_orphan_config_library(&sets, &root).unwrap().unwrap();
        assert!(sets[0].three_p.join("configLibrary").is_dir(), "目标不在的放回");
        assert!(target1.is_dir() && !backup1.exists(), "目标还在的归档");
        let archived: Vec<_> = fs::read_dir(root.join("backups"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(archived.len(), 1);
        assert_eq!(note.lines().count(), 2, "两组各一句说明");
    }

    #[test]
    fn ca_thumbprint_matches_openssl_sha1_fingerprint() {
        // 测试证书由 `openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=test` 生成，
        // 期望值是 `openssl x509 -noout -fingerprint -sha1` 去掉冒号。
        let pem = b"-----BEGIN CERTIFICATE-----\n\
MIICmjCCAYICCQCpYaxH1PIjyzANBgkqhkiG9w0BAQsFADAPMQ0wCwYDVQQDDAR0\n\
ZXN0MB4XDTI2MTExMDE0MjQwNFoXDTI2MTExMTE0MjQwNFowDzENMAsGA1UEAwwE\n\
dGVzdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALUXi/kw+Wb9kU9x\n\
dQfgaKAMqWFo92iPmOrkE7w3TuS4GbToKOLe6hr0CNPsgmbiNusef+n1mQGHFsZL\n\
BofAtXU93+gvpQbFmW0oKxNpfuoLdCMYZlZ17DdSffQIMwK8YR11dNafjks3eaIX\n\
8gffHZKkWYLZ5YdhT1fpJK90vdylyHHtPW2SlMpGmdkojACxzGKkzHyFZdtXB2lp\n\
VaHcXTyvoTYMLrF19UuQHi394h0/0XYqZINks3M+BgMOUDcXjKwJxW58N73id2JF\n\
EdQhIOM7Mok8Wfwf+x9/EqNiANKL4RG0RU3SRbh022AT0tpabaEF8Bbcnkn+W4vU\n\
mm6LprECAwEAATANBgkqhkiG9w0BAQsFAAOCAQEANiM68FroLYEdyxX++l8rS521\n\
a1zbJqt/22R/T4FV+4/28wLNBlI0zsm0ajW6MF+F0EGQXkiP7wtp4/x8BZkp6LU8\n\
30hdyepra0mf/qc35JGuOnH3qwRQuXdDYsLFpTuP+wHHZlw6XV3PY/Pg0hNmMViP\n\
E2ZwvQab9tv86m7gd4KrWAq6rwYCeVy7CA/Y/tTZgaDZrmAtfKAYuMtw5mK7DT6n\n\
RGvMS5OzZFvnFlekIHE6c+6QK9QtWD7P+PkIpRa1D01cb9SwsRHqGfs7o2UbaZxs\n\
9soF6shq4Ugxrbr27r195accXSekHve+EcgH3gw2mOkeb6MbidqYBUYFcf+Suw==\n\
-----END CERTIFICATE-----\n";
        assert_eq!(
            ca_thumbprint(pem).as_deref(),
            Some("60772CEDC0B873CCC34DAA9C0D371AB3D338398E")
        );
        assert_eq!(ca_thumbprint(b"not a pem"), None);
    }

    #[test]
    fn is_desktop_claude_image_distinguishes_desktop_from_cli() {
        let temp = tempfile::tempdir().unwrap();
        // 父目录下有 resources/app.asar → 桌面版
        let app_dir = temp.path().join("Claude");
        fs::create_dir_all(app_dir.join("resources")).unwrap();
        fs::write(app_dir.join("resources").join("app.asar"), b"asar").unwrap();
        let exe = app_dir.join("Claude.exe");
        assert!(is_desktop_claude_image("Claude.exe", Some(&exe)));
        // 只有 claude.exe 没有 resources → Claude Code CLI
        let cli_dir = temp.path().join("cli");
        fs::create_dir_all(&cli_dir).unwrap();
        assert!(!is_desktop_claude_image("claude.exe", Some(&cli_dir.join("claude.exe"))));
        // WindowsApps 包路径 → 桌面版
        let msix = Path::new(r"C:\Program Files\WindowsApps\AnthropicPBC.Claude_1_x64__p\app\Claude.exe");
        assert!(is_desktop_claude_image("Claude.exe", Some(msix)));
        // 读不到路径（权限不足）也算，由后续命令行判断兜底
        assert!(is_desktop_claude_image("Claude.exe", None));
        // 名字不是 Claude.exe 一律不算
        assert!(!is_desktop_claude_image("node.exe", None));
    }

    #[test]
    fn claude_in_another_users_session_does_not_count() {
        // issue #2：主账户里开着 Claude，另一个 Windows 账户里的 ClaudeMom 启动按钮一直灰。
        assert!(in_own_session(Some(2), Some(2)));
        assert!(!in_own_session(Some(2), Some(1)), "别的会话里的 Claude 不算");
        // 查不到会话时照旧算作在运行，不冒险再启动一个。
        assert!(in_own_session(Some(2), None));
        assert!(in_own_session(None, Some(1)));
        assert!(in_own_session(None, None));
    }

    #[test]
    fn claude_pids_on_proxy_reads_windows_listing() {
        let listing = format!(
            "1234 \"C:\\Program Files\\WindowsApps\\AnthropicPBC.Claude_1_x64__p\\app\\Claude.exe\" {} --lang=zh-CN",
            proxy_flag(5000)
        );
        assert_eq!(claude_pids_on_proxy(&listing, 5000), vec![1234]);
        assert!(claude_pids_on_proxy(&listing, 500).is_empty(), "端口不整词匹配");
    }

    /// 进程内生成的 CA 材料：四件齐全、PEM 头正确（私钥是 PKCS#8）、
    /// ca.pem 能算出 SHA-1 指纹。
    #[test]
    fn generate_ca_writes_complete_pem_material() {
        let temp = tempfile::tempdir().unwrap();
        let ca = temp.path().join("ca");
        fs::create_dir_all(&ca).unwrap();
        generate_ca(&ca, "Test Claude Local CA").unwrap();

        assert!(ca_ready(temp.path()), "四个文件都要有内容");
        for name in ["ca.key", "server.key"] {
            let pem = fs::read(ca.join(name)).unwrap();
            assert!(
                pem.starts_with(b"-----BEGIN PRIVATE KEY-----"),
                "{name} 应是 PKCS#8 PEM 私钥"
            );
        }
        for name in ["ca.pem", "server.crt"] {
            let pem = fs::read(ca.join(name)).unwrap();
            assert!(
                pem.starts_with(b"-----BEGIN CERTIFICATE-----"),
                "{name} 应是 PEM 证书"
            );
        }
        let thumbprint = ca_thumbprint(&fs::read(ca.join("ca.pem")).unwrap()).unwrap();
        assert_eq!(thumbprint.len(), 40, "SHA-1 指纹 40 位十六进制");
        assert!(thumbprint.chars().all(|ch| ch.is_ascii_digit() || ('A'..='F').contains(&ch)));

        // 已有证书不重复生成：再调 prepare_ca 不动磁盘上的材料。
        let ca_pem = fs::read(ca.join("ca.pem")).unwrap();
        prepare_ca(temp.path()).unwrap();
        assert_eq!(fs::read(ca.join("ca.pem")).unwrap(), ca_pem);
    }

    #[test]
    fn local_settings_serialize_independently_from_enhanced_copy() {
        let config = validate_config(ClaudeLocalSettings {
            enabled: true,
            model: "  relay/model  ".into(),
            background_mode: true,
            ..ClaudeLocalSettings::default()
        })
        .unwrap();
        assert_eq!(config.model, "relay/model");
        assert!(config.computer_use);
        let value = serde_json::to_value(config).unwrap();
        assert_eq!(value["voiceInput"], true);
        assert_eq!(value["backgroundMode"], true);
        assert_eq!(value["forceBackgroundMode"], false);
        assert_eq!(value["cowork"], true);
        // 旧版设置文件没有 cowork 字段：按默认开。
        let legacy: ClaudeLocalSettings = serde_json::from_value(json!({ "enabled": true })).unwrap();
        assert!(legacy.cowork);
        // 旧版设置里的 localShell 读到时忽略，也不再写出。
        let old: ClaudeLocalSettings = serde_json::from_value(json!({ "enabled": true, "localShell": true })).unwrap();
        assert!(!old.three_p_mode);
        assert!(value.get("localShell").is_none());
        // 合并式主页默认开（录制模板的账号在这个实验组里）；旧版设置文件没有这一项也按开。
        assert!(legacy.hub_home);
        assert_eq!(value["hubHome"], true);
        // 第三方模式默认关。
        assert!(!legacy.three_p_mode);
        assert_eq!(value["threePMode"], false);
        // 强制后台模式会连带打开后台模式和电脑控制。
        let forced = validate_config(ClaudeLocalSettings {
            force_background_mode: true,
            ..ClaudeLocalSettings::default()
        })
        .unwrap();
        assert!(forced.background_mode && forced.computer_use);
        // 录屏示教会连带打开电脑控制；其余桌面实验能力默认关且可兼容旧版配置。
        let watch = validate_config(ClaudeLocalSettings {
            watch_record: true,
            ..ClaudeLocalSettings::default()
        })
        .unwrap();
        assert!(watch.watch_record && watch.computer_use);
        assert!(
            !legacy.quick_write
                && !legacy.watch_record
                && !legacy.simulator
                && !legacy.artifact_apps
                && !legacy.builtin_browser
                && !legacy.side_sessions
        );
        assert_eq!(value["quickWrite"], false);
        assert_eq!(value["watchRecord"], false);
        assert_eq!(value["simulator"], false);
        assert_eq!(value["artifactApps"], false);
        assert_eq!(value["builtinBrowser"], false);
        assert_eq!(value["sideSessions"], false);
        assert!(
            validate_config(ClaudeLocalSettings {
                model: "model\ninjected".into(),
                ..ClaudeLocalSettings::default()
            })
            .is_err()
        );
    }

    #[test]
    fn assets_digest_is_stable_and_part_of_the_config_hash() {
        let digest = assets_digest();
        assert_eq!(digest.len(), 64, "sha256 十六进制");
        assert!(digest.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(digest, assets_digest(), "同一份资产必须给出同一个指纹");

        let config = ClaudeLocalSettings::default();
        let hash = hash_with_desktop(&config, Value::Null, None);
        let without_assets = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(&config, Value::Null, Option::<(u64, u128)>::None))
                .unwrap_or_default()
            )
        );
        assert_ne!(hash, without_assets, "资产指纹要参与代理复用判断");
    }

    #[test]
    fn auto_takeover_filters_helpers_and_managed_processes_and_keeps_config_hash_stable() {
        let unmanaged_listing = "\
101 /Applications/Claude.app/Contents/MacOS/Claude
102 /Applications/Claude.app/Contents/MacOS/Claude --type=gpu-process --field-trial-handle=1
103 /Applications/Claude.app/Contents/MacOS/Claude --type=renderer
";
        assert!(!has_managed_desktop(unmanaged_listing));
        assert_eq!(unmanaged_desktop_pids(unmanaged_listing), vec![101]);

        let managed_listing = "\
201 /Applications/Claude.app/Contents/MacOS/Claude --proxy-server=http://127.0.0.1:45123 --lang=zh-CN
202 /Applications/Claude.app/Contents/MacOS/Claude --type=renderer --proxy-server=http://127.0.0.1:45123
";
        assert!(has_managed_desktop(managed_listing));
        assert!(unmanaged_desktop_pids(managed_listing).is_empty());

        let three_p_listing = "301 C:\\Users\\me\\Claude.exe --claude-mom-gateway=http://127.0.0.1:45124\n";
        assert!(has_managed_desktop(three_p_listing));
        assert!(unmanaged_desktop_pids(three_p_listing).is_empty());

        let off = ClaudeLocalSettings {
            auto_takeover: false,
            ..ClaudeLocalSettings::default()
        };
        let on = ClaudeLocalSettings {
            auto_takeover: true,
            ..ClaudeLocalSettings::default()
        };
        assert_eq!(
            hash_with_desktop(&off, Value::Null, None),
            hash_with_desktop(&on, Value::Null, None),
            "切换自动接管不应触发本地服务重启提示"
        );
    }

    #[test]
    fn sync_quick_write_preference_updates_and_preserves_other_fields() {
        let temp = tempfile::tempdir().unwrap();
        let primary = temp.path().join("Claude");
        let secondary = temp.path().join("Claude-msix");
        let sets = vec![
            ProfileSet {
                data: primary.clone(),
                mode: primary.clone(),
                three_p: temp.path().join("Claude-3p"),
            },
            ProfileSet {
                data: secondary.clone(),
                mode: secondary.clone(),
                three_p: temp.path().join("Claude-msix-3p"),
            },
        ];
        let primary_cfg = primary.join("claude_desktop_config.json");
        let secondary_cfg = secondary.join("claude_desktop_config.json");

        // 开关关闭且文件不存在时，不新建配置文件。
        sync_quick_write_preference(&sets, false).unwrap();
        assert!(!primary_cfg.exists());
        assert!(!secondary_cfg.exists());

        // 开启时主目录会自动创建并写入 preferences.sableOtterEnabled=true，不无故创建次目录。
        sync_quick_write_preference(&sets, true).unwrap();
        let created: Value = serde_json::from_slice(&fs::read(&primary_cfg).unwrap()).unwrap();
        assert_eq!(created["preferences"]["sableOtterEnabled"], json!(true));
        assert!(!secondary_cfg.exists());

        // 已有其他配置时保留所有字段；关闭后改回 false。
        fs::write(
            &primary_cfg,
            r#"{"deploymentMode":"1p","mcpServers":{"a":{}},"preferences":{"theme":"dark","sableOtterEnabled":true}}"#,
        )
        .unwrap();
        sync_quick_write_preference(&sets, false).unwrap();
        let disabled: Value = serde_json::from_slice(&fs::read(&primary_cfg).unwrap()).unwrap();
        assert_eq!(disabled["deploymentMode"], json!("1p"));
        assert_eq!(disabled["mcpServers"]["a"], json!({}));
        assert_eq!(disabled["preferences"]["theme"], json!("dark"));
        assert_eq!(disabled["preferences"]["sableOtterEnabled"], json!(false));

        // 再次开启时只更新 sableOtterEnabled，不丢其他字段。
        sync_quick_write_preference(&sets, true).unwrap();
        let enabled: Value = serde_json::from_slice(&fs::read(&primary_cfg).unwrap()).unwrap();
        assert_eq!(enabled["preferences"]["theme"], json!("dark"));
        assert_eq!(enabled["preferences"]["sableOtterEnabled"], json!(true));

        #[cfg(unix)]
        {
            let link_dir = temp.path().join("SymlinkClaude");
            fs::create_dir_all(&link_dir).unwrap();
            let target = temp.path().join("real.json");
            fs::write(&target, "{}").unwrap();
            std::os::unix::fs::symlink(&target, link_dir.join("claude_desktop_config.json"))
                .unwrap();
            let link_sets = vec![ProfileSet {
                data: link_dir.clone(),
                mode: link_dir.clone(),
                three_p: temp.path().join("SymlinkClaude-3p"),
            }];
            assert!(sync_quick_write_preference(&link_sets, true).is_err());
        }
    }
}
