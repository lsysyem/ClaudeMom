//! 完整模式的配置切换、证书与录制资源。

use super::{
    GATEWAY_CONFIG_MARKER, ProfileSet, TemplateVersion, full_code_dir, gateway_flag, node_runtime,
    private_dir, write_private,
};
use crate::host::host;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(not(target_os = "linux"))]
pub(super) mod desktop;

// 录制版模板（每个前端版本一组，脱敏后的接口数据 + 同一次录制的页面外壳）：由 build.rs 从
// runtime/mock-templates/<build>/ 生成 TEMPLATE_ASSETS，装到 mock/<build>/。
include!(concat!(env!("OUT_DIR"), "/templates.rs"));

/// 内嵌的录制版本：build id 与该版本前端的构建时间（秒，取自页面外壳的 data-build-timestamp），新的在前。
pub(in crate::backend) fn template_versions() -> Vec<TemplateVersion> {
    let mut versions: Vec<TemplateVersion> = TEMPLATE_ASSETS
        .iter()
        .filter_map(|(name, contents)| {
            let build = name.strip_prefix("mock/")?.strip_suffix("/shell.html")?;
            let head = String::from_utf8_lossy(&contents[..contents.len().min(4096)]);
            let built_at = head
                .split("data-build-timestamp=\"")
                .nth(1)
                .and_then(|rest| rest.split('"').next())
                .and_then(|value| value.parse().ok());
            Some(TemplateVersion { build: build.to_string(), built_at })
        })
        .collect();
    versions.sort_by(|a, b| b.built_at.cmp(&a.built_at).then_with(|| a.build.cmp(&b.build)));
    versions
}

/// 给内置 Claude Code 定配置目录。
///
/// - 共用 `~/.claude`：**不设** `CLAUDE_CONFIG_DIR`（设了 Claude Code 会改读 `~/.claude/.claude.json`，
///   和命令行的 `~/.claude.json` 不是一份），继承来的同名变量也去掉；独立目录里以前的会话记录补进
///   `~/.claude/projects`（只补缺的，不覆盖）。
/// - 独立目录：`~/.claude-desktop-local/claude-code`，并把更早各自状态目录里的记录补进来。
pub(in crate::backend) fn apply_code_dir(command: &mut Command, root: &Path, share_home: bool, home_claude: &Path) -> Result<()> {
    if share_home {
        command.env_remove("CLAUDE_CONFIG_DIR");
        for legacy in [full_code_dir(root), root.join("claude-code")] {
            merge_projects(&legacy, home_claude);
        }
    } else {
        let code_dir = full_code_dir(root);
        private_dir(&code_dir)?;
        merge_legacy_full_code_dir(&root.join("claude-code"), &code_dir);
        command.env("CLAUDE_CONFIG_DIR", &code_dir);
    }
    Ok(())
}

/// 把一个配置目录 `projects/` 下的会话记录补进另一个（只补缺的文件，已有目录的权限不动）。
pub(in crate::backend) fn merge_projects(from_config: &Path, to_config: &Path) {
    let from = from_config.join("projects");
    if from_config == to_config || !from.is_dir() {
        return;
    }
    if let Err(error) = copy_missing_keep_existing(&from, &to_config.join("projects")) {
        let _ = crate::host::diagnostic(
            "claude_local.merge_projects_failed",
            serde_json::json!({ "message": format!("{error:#}") }),
        );
    }
}

pub(in crate::backend) fn copy_missing_keep_existing(from: &Path, to: &Path) -> Result<()> {
    if !to.exists() {
        fs::create_dir_all(to)?;
    }
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_missing_keep_existing(&entry.path(), &target)?;
        } else if kind.is_file() && !target.exists() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// 共享目录之前，会话记录在各自状态目录的 `claude-code/` 里：启动前把缺的文件补进共享目录。
/// 只复制共享目录里还没有的文件，不覆盖、不删除原文件；复制失败只记日志，不挡启动。
pub(in crate::backend) fn merge_legacy_full_code_dir(legacy: &Path, shared: &Path) {
    if legacy == shared || !legacy.is_dir() {
        return;
    }
    if let Err(error) = copy_missing(legacy, shared) {
        let _ = crate::host::diagnostic(
            "claude_local.merge_code_dir_failed",
            serde_json::json!({ "message": format!("{error:#}") }),
        );
    }
}

pub(in crate::backend) fn copy_missing(from: &Path, to: &Path) -> Result<()> {
    private_dir(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_missing(&entry.path(), &target)?;
        } else if kind.is_file() && !target.exists() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

// ── 真实 profile 的 1p/3p 切换 ─────────────────────────────────
// 完整功能模式沿用 PoC 做法：复用真实 Claude profile，需要把
// claude_desktop_config.json 的 deploymentMode 改为 1p 并把
// Claude-3p/configLibrary 挪开。改动记录到 <state>/real-profile-switch.json，
// 停止/切回 3p 时按记录恢复，保证幂等可回滚。
pub(in crate::backend) const SWITCH_STATE_FILE: &str = "real-profile-switch.json";

pub(in crate::backend) const CONFIG_LIBRARY_BACKUP: &str = "configLibrary.codex-plus-backup";

pub(in crate::backend) fn is_managed_gateway_library(library: &Path) -> bool {
    fs::read(library.join("_meta.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|meta| meta[GATEWAY_CONFIG_MARKER].as_bool() == Some(true))
}


pub(in crate::backend) fn remove_gateway_libraries(sets: &[ProfileSet]) -> Result<()> {
    for set in sets {
        let library = set.three_p.join("configLibrary");
        if is_managed_gateway_library(&library) {
            fs::remove_dir_all(&library)
                .with_context(|| format!("无法清理 {}", library.display()))?;
        }
    }
    Ok(())
}

/// 1p + Cowork 时临时写入的 VM 出网配置：固定 id，带独立标记，只删自己写的。
pub(in crate::backend) const EGRESS_CONFIG_ID: &str = "00000000-0000-4000-8000-636c61756465";

pub(in crate::backend) const EGRESS_MANAGED_MARKER: &str = "claudeLocalManaged";

/// 各组的 deploymentMode 配置：按 data、mode、three_p 的顺序取，去重。
pub(in crate::backend) fn desktop_config_paths(sets: &[ProfileSet]) -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = Vec::new();
    for set in sets {
        for dir in [&set.data, &set.mode, &set.three_p] {
            let path = dir.join("claude_desktop_config.json");
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
    paths
}

pub(in crate::backend) fn switch_state_path(root: &Path) -> PathBuf {
    root.join(SWITCH_STATE_FILE)
}

const ARTIFACT_MCP_SERVER_KEY: &str = "claude-artifacts";

/// 完整功能模式（1p）启动时，把本地 Artifact MCP stdio 桥注入 `claude_desktop_config.json` 的 mcpServers，
/// 让桌面内置会话（Cowork / Code / Chat local）直接拿到 `mcp__claude-artifacts__*` 工具。
/// 写入标记 `claudeMomManaged: true` 以便恢复配置时精准移除，不动用户自己的 MCP 配置。
pub(in crate::backend) fn apply_artifact_mcp_server(sets: &[ProfileSet], root: &Path, port: u16) -> Result<()> {
    let script = root.join("artifacts-mcp-stdio.mjs");
    if !script.is_file() {
        return Ok(());
    }
    let Some(node) = node_runtime_for_mcp(root) else {
        return Ok(());
    };
    // token 文件与本地代理共享：存在则复用，不存在则在此原子创建（代理启动时优先读环境变量，其次读该文件）。
    let token_path = root.join("mcp-bridge-token");
    let token = match fs::read_to_string(&token_path) {
        Ok(t) if t.trim().len() >= 32 => t.trim().to_string(),
        _ => {
            let fresh = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
            if write_private(&token_path, fresh.as_bytes()).is_err() { return Ok(()); }
            fresh
        }
    };
    for config_path in desktop_config_paths(sets) {
        if let Some(parent) = config_path.parent() {
            fs::create_dir_all(parent).ok();
        }
        let mut config: Value = match fs::read(&config_path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({})),
            Err(_) => json!({}),
        };
        if !config.is_object() {
            config = json!({});
        }
        let obj = config.as_object_mut().unwrap();
        let mcp_servers = obj.entry("mcpServers").or_insert_with(|| json!({}));
        if !mcp_servers.is_object() {
            *mcp_servers = json!({});
        }
        // 只写入 1p 模式主 profile（deploymentMode=="1p" 或该文件存在于 data/mode 目录）；Claude-3p 目录保持原样。
        let Some(path_str) = config_path.to_str() else { continue };
        if path_str.contains("Claude-3p") || path_str.contains("Claude-3P") {
            continue;
        }
        mcp_servers[ARTIFACT_MCP_SERVER_KEY] = json!({
            "command": node,
            "args": [script.to_string_lossy().to_string(), port.to_string(), token.clone()],
            "env": { "CLAUDE_LOCAL_PROXY_PORT": port.to_string(), "CLAUDE_LOCAL_MCP_BRIDGE_TOKEN": token.clone() },
        });
        crate::fsutil::atomic_write(&config_path, &serde_json::to_vec_pretty(&config)?)?;
    }
    Ok(())
}

fn node_runtime_for_mcp(root: &Path) -> Option<PathBuf> {
    // 优先复用本程序运行代理用的 node（支持 fetch/WebSocket 的 Node >= 20）。
    if let Some(found) = node_runtime() {
        return Some(found);
    }
    let _ = root;
    None
}

pub(in crate::backend) fn remove_artifact_mcp_server(sets: &[ProfileSet]) -> Result<()> {
    for config_path in desktop_config_paths(sets) {
        let Ok(bytes) = fs::read(&config_path) else { continue };
        let Ok(mut config) = serde_json::from_slice::<Value>(&bytes) else { continue };
        let mut changed = false;
        if let Some(mcp) = config.get_mut("mcpServers").and_then(Value::as_object_mut) {
            // 仅当 mcpServers["claude-artifacts"] 指向本程序的 artifacts-mcp-stdio.mjs 时才移除，绝不误删用户同名配置。
            let ours = mcp
                .get(ARTIFACT_MCP_SERVER_KEY)
                .and_then(|v| v.get("args"))
                .and_then(Value::as_array)
                .and_then(|args| args.first())
                .and_then(Value::as_str)
                .map(|arg| arg.replace('\\', "/").ends_with("/artifacts-mcp-stdio.mjs"))
                .unwrap_or(false);
            if ours {
                mcp.remove(ARTIFACT_MCP_SERVER_KEY);
                changed = true;
            }
        }
        if changed {
            crate::fsutil::atomic_write(&config_path, &serde_json::to_vec_pretty(&config)?)?;
        }
    }
    Ok(())
}

pub(in crate::backend) fn is_managed_egress_config_library(library: &Path) -> bool {
    let Ok(bytes) = fs::read(library.join("_meta.json")) else {
        return false;
    };
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .is_some_and(|meta| meta[EGRESS_MANAGED_MARKER].as_bool() == Some(true))
}

/// Cowork 虚拟机不继承 Claude 的 `--proxy-server`：Windows 的 CoworkVMService 以 LocalSystem 运行，
/// macOS 的虚拟机用系统代理设置，请求带着本地账号的令牌直连官方，报 401 Invalid bearer token。启动前
/// 在 Claude-3p/configLibrary 写入只含 `egressProxyUrl` 的临时配置，让 Claude
/// 把本地代理传给 VM。已有用户 configLibrary 时不覆盖，交给正常 1p 切换流程处理。
pub(in crate::backend) fn apply_egress_proxy_config(sets: &[ProfileSet], port: u16) -> Result<()> {
    let meta = serde_json::to_vec_pretty(&json!({
        "appliedId": EGRESS_CONFIG_ID,
        "entries": [{ "id": EGRESS_CONFIG_ID, "name": "ClaudeLocal" }],
        EGRESS_MANAGED_MARKER: true,
    }))?;
    let entry = serde_json::to_vec_pretty(&json!({
        "egressProxyUrl": format!("http://127.0.0.1:{port}"),
    }))?;
    for (idx, set) in sets.iter().enumerate() {
        // 主集合必写；其余集合在父目录已存在时写入（覆盖 classic + MSIX 虚拟化路径）。
        if idx > 0 && !set.three_p.exists() && !set.three_p.parent().is_some_and(Path::exists) {
            continue;
        }
        let library = set.three_p.join("configLibrary");
        if library.exists() && !is_managed_egress_config_library(&library) {
            crate::host::diagnostic(
                "claude_local.egress_config_library_present",
                json!({ "path": library }),
            );
            continue;
        }
        let created = !library.exists();
        let result = (|| -> Result<()> {
            fs::create_dir_all(&library)
                .with_context(|| format!("无法创建 {}", library.display()))?;
            // 先写配置，最后写带标记的 meta：meta 是「写完了」的标志。
            crate::fsutil::atomic_write(&library.join(format!("{EGRESS_CONFIG_ID}.json")), &entry)?;
            crate::fsutil::atomic_write(&library.join("_meta.json"), &meta)?;
            Ok(())
        })();
        if result.is_err() && created {
            let _ = fs::remove_dir_all(&library);
        }
        result?;
    }
    Ok(())
}

pub(in crate::backend) fn remove_managed_egress_config_libraries(sets: &[ProfileSet]) -> Result<()> {
    for set in sets {
        let library = set.three_p.join("configLibrary");
        if is_managed_egress_config_library(&library) {
            fs::remove_dir_all(&library)
                .with_context(|| format!("无法清理临时 {}", library.display()))?;
            let _ = fs::remove_dir(&set.three_p);
        }
    }
    Ok(())
}

/// 同步 Quick Write（sableOtter）桌面偏好 `preferences.sableOtterEnabled`。
/// 录制版前端设置页可能尚未暴露该开关，启动 1p 模式前按 ClaudeMom 的配置同步写入；
/// 关闭时仅在原值为 `true` 时改回 `false`，不无故新建或改写用户配置。
pub(in crate::backend) fn sync_quick_write_preference(
    sets: &[ProfileSet],
    enabled: bool,
) -> Result<()> {
    for (idx, set) in sets.iter().enumerate() {
        let config_path = set.data.join("claude_desktop_config.json");
        if fs::symlink_metadata(&config_path).is_ok_and(|m| m.file_type().is_symlink()) {
            bail!("Claude 配置不能是符号链接: {}", config_path.display());
        }
        if !enabled {
            let Ok(bytes) = fs::read(&config_path) else {
                continue;
            };
            let mut config: Value = serde_json::from_slice(&bytes)
                .with_context(|| format!("{} 不是有效 JSON", config_path.display()))?;
            let Some(prefs) = config.get_mut("preferences").and_then(Value::as_object_mut) else {
                continue;
            };
            if prefs.get("sableOtterEnabled").and_then(Value::as_bool) == Some(true) {
                prefs.insert("sableOtterEnabled".into(), Value::Bool(false));
                crate::fsutil::atomic_write(&config_path, &serde_json::to_vec_pretty(&config)?)?;
            }
            continue;
        }
        if idx > 0 && !config_path.exists() && !set.data.exists() {
            continue;
        }
        let mut config = match fs::read(&config_path) {
            Ok(bytes) => serde_json::from_slice::<Value>(&bytes)
                .with_context(|| format!("{} 不是有效 JSON", config_path.display()))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(error) => return Err(error.into()),
        };
        let obj = config
            .as_object_mut()
            .context("Claude 配置必须是 JSON 对象")?;
        if !obj.get("preferences").is_some_and(Value::is_object) {
            if obj.get("preferences").is_some_and(|value| !value.is_null()) {
                continue;
            }
            obj.insert("preferences".into(), json!({}));
        }
        let prefs = obj
            .get_mut("preferences")
            .and_then(Value::as_object_mut)
            .context("preferences 必须是 JSON 对象")?;
        if prefs.get("sableOtterEnabled").and_then(Value::as_bool) != Some(true) {
            prefs.insert("sableOtterEnabled".into(), Value::Bool(true));
            if let Some(parent) = config_path.parent() {
                fs::create_dir_all(parent)
                    .with_context(|| format!("无法创建 {}", parent.display()))?;
            }
            crate::fsutil::atomic_write(&config_path, &serde_json::to_vec_pretty(&config)?)?;
        }
    }
    Ok(())
}

/// 处理「上次切换留下、状态文件却已经丢了」的 `configLibrary` 备份。
///
/// 正常流程里备份由 `restore_real_profile` 按状态文件还原。状态文件丢了（崩溃、
/// 中途被删）就会卡在这里：备份一直在，`apply_real_profile_one_p` 每次启动都拒绝。
/// 于是按现场情况收尾：目标不在就把备份放回去；目标还在（Claude 自己重建过）
/// 就保留目标，把备份归档到 state 的 `backups/` 里，谁也不丢。
pub(in crate::backend) fn recover_orphan_config_library(sets: &[ProfileSet], root: &Path) -> Result<Option<String>> {
    // 状态文件还认这份备份：属于正常切换流程，交给 restore_real_profile。
    // 新旧两种格式都认：新格式逐个列在 configLibraryBackups，旧格式是单条
    // configLibraryMoved + configLibraryBackup。
    let tracked = |backup: &Path| {
        let backup = backup.to_string_lossy().into_owned();
        let Some(state) = fs::read(switch_state_path(root))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        else {
            return false;
        };
        if let Some(list) = state["configLibraryBackups"].as_array() {
            return list
                .iter()
                .any(|entry| entry["backup"].as_str() == Some(backup.as_str()));
        }
        state["configLibraryMoved"].as_bool() == Some(true)
            && state["configLibraryBackup"].as_str() == Some(backup.as_str())
    };
    let mut notes = Vec::new();
    for set in sets {
        let target = set.three_p.join("configLibrary");
        let backup = target.with_file_name(CONFIG_LIBRARY_BACKUP);
        if !backup.exists() || tracked(&backup) {
            continue;
        }
        if is_managed_egress_config_library(&target) || is_managed_gateway_library(&target) {
            fs::remove_dir_all(&target)
                .with_context(|| format!("无法清理临时 {}", target.display()))?;
        }
        if !target.exists() {
            fs::rename(&backup, &target)
                .with_context(|| format!("无法恢复 {}", target.display()))?;
            notes.push(format!(
                "已恢复上次遗留的 configLibrary 备份：{}",
                target.display()
            ));
            continue;
        }
        let archive = root.join("backups");
        private_dir(&archive)?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis())
            .unwrap_or_default();
        let mut archived = archive.join(format!("configLibrary-orphan-{stamp}"));
        for index in 1.. {
            if !archived.exists() {
                break;
            }
            archived = archive.join(format!("configLibrary-orphan-{stamp}-{index}"));
        }
        fs::rename(&backup, &archived)
            .with_context(|| format!("无法归档遗留的 {}", backup.display()))?;
        notes.push(format!(
            "已把上次遗留的 configLibrary 备份归档到 {}",
            archived.display()
        ));
    }
    Ok((!notes.is_empty()).then(|| notes.join("\n")))
}

pub(in crate::backend) fn apply_real_profile_one_p(sets: &[ProfileSet], root: &Path) -> Result<()> {
    apply_real_profile(sets, root, "1p")
}

/// 把真实 Claude profile 切到 `mode`（完整功能模式用 `1p`，第三方模式用 `3p`）：
/// 改 deploymentMode、把原有的 configLibrary 挪开，原样记进状态文件，`restore_real_profile` 按它还原。
/// 已经切到同一模式时什么都不做；切的是另一种模式就先还原再切。
pub(in crate::backend) fn apply_real_profile(sets: &[ProfileSet], root: &Path, mode: &str) -> Result<()> {
    recover_orphan_config_library(sets, root)?;
    let state_path = switch_state_path(root);
    if state_path.exists() {
        let state: Value = serde_json::from_slice(&fs::read(&state_path)?)?;
        ensure!(
            state["applied"].as_bool() == Some(true),
            "Claude 本地模式切换状态文件不一致，请检查 {SWITCH_STATE_FILE}"
        );
        // 旧版状态文件没有 mode 字段，都是完整功能模式（1p）。
        if state["mode"].as_str().unwrap_or("1p") == mode {
            return Ok(());
        }
        restore_real_profile(sets, root)?;
    }
    private_dir(root)?;
    let mut original = serde_json::Map::new();
    for config_path in desktop_config_paths(sets) {
        let key = config_path.to_string_lossy().into_owned();
        if fs::symlink_metadata(&config_path).is_ok_and(|m| m.file_type().is_symlink()) {
            bail!("Claude 配置不能是符号链接: {}", config_path.display());
        }
        match fs::read(&config_path) {
            Ok(bytes) => {
                let mut config: Value = serde_json::from_slice(&bytes)
                    .with_context(|| format!("{} 不是有效 JSON", config_path.display()))?;
                let obj = config
                    .as_object_mut()
                    .context("Claude 配置必须是 JSON 对象")?;
                original.insert(
                    key,
                    obj.get("deploymentMode").cloned().unwrap_or(Value::Null),
                );
                if obj.get("deploymentMode").and_then(Value::as_str) != Some(mode) {
                    obj.insert("deploymentMode".into(), json!(mode));
                    crate::fsutil::atomic_write(
                        &config_path,
                        &serde_json::to_vec_pretty(&config)?,
                    )?;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                original.insert(key, Value::Null);
            }
            Err(error) => return Err(error.into()),
        }
    }
    // 每组 profile 各自的 configLibrary 都要挪开（Windows 可能 classic + MSIX 多组）。
    let mut libraries = Vec::new();
    for set in sets {
        let library = set.three_p.join("configLibrary");
        let backup = library.with_file_name(CONFIG_LIBRARY_BACKUP);
        if backup.exists() {
            bail!(
                "Claude-3p 已存在未恢复的 configLibrary 备份，请先处理 {}",
                backup.display()
            );
        }
        if library.exists() {
            libraries.push((library, backup));
        }
    }
    let mut moved = Vec::new();
    for (library, backup) in libraries {
        fs::rename(&library, &backup)
            .with_context(|| format!("无法挪开 {}", library.display()))?;
        moved.push(json!({
            "target": library.to_string_lossy(),
            "backup": backup.to_string_lossy(),
        }));
    }
    let state = json!({
        "applied": true,
        "mode": mode,
        "deploymentMode": Value::Object(original),
        "configLibraryBackups": Value::Array(moved),
    });
    crate::fsutil::atomic_write(&state_path, &serde_json::to_vec_pretty(&state)?)?;
    Ok(())
}

pub(in crate::backend) fn restore_real_profile(sets: &[ProfileSet], root: &Path) -> Result<()> {
    let _ = remove_artifact_mcp_server(sets);
    remove_managed_egress_config_libraries(sets)?;
    // 本程序写的第三方模式配置先删掉，原来的 configLibrary 才能放回原处。
    remove_gateway_libraries(sets)?;
    // 状态文件丢了也得先把遗留备份收尾，否则切回 3p 之后它还会一直卡着下次启动。
    recover_orphan_config_library(sets, root)?;
    let state_path = switch_state_path(root);
    if !state_path.exists() {
        return Ok(());
    }
    let state: Value = serde_json::from_slice(&fs::read(&state_path)?)?;
    if let Some(map) = state["deploymentMode"].as_object() {
        for (path, original) in map {
            let config_path = PathBuf::from(path);
            if !config_path.exists() {
                continue;
            }
            let mut config: Value = serde_json::from_slice(&fs::read(&config_path)?)?;
            let obj = match config.as_object_mut() {
                Some(obj) => obj,
                None => continue,
            };
            match original {
                Value::Null => {
                    obj.remove("deploymentMode");
                }
                value => {
                    obj.insert("deploymentMode".into(), value.clone());
                }
            }
            crate::fsutil::atomic_write(&config_path, &serde_json::to_vec_pretty(&config)?)?;
        }
    }
    if let Some(list) = state["configLibraryBackups"].as_array() {
        for entry in list {
            let backup = PathBuf::from(entry["backup"].as_str().unwrap_or_default());
            let target = PathBuf::from(entry["target"].as_str().unwrap_or_default());
            if backup.exists() && !target.exists() {
                fs::rename(&backup, &target)
                    .with_context(|| format!("无法恢复 {}", target.display()))?;
            }
        }
    } else if state["configLibraryMoved"].as_bool() == Some(true) {
        // 旧格式（只记了主集合的一份备份）也要能读回。
        let backup = PathBuf::from(state["configLibraryBackup"].as_str().unwrap_or(""));
        if let Some(target) = sets.first().map(|set| set.three_p.join("configLibrary"))
            && backup.exists()
            && !target.exists()
        {
            fs::rename(&backup, &target)
                .with_context(|| format!("无法恢复 {}", target.display()))?;
        }
    }
    fs::remove_file(&state_path).ok();
    Ok(())
}


/// 删掉 `dir` 下不在 `keep` 里的文件，以及删空了的文件夹。
pub(in crate::backend) fn remove_unlisted(dir: &Path, keep: &std::collections::HashSet<PathBuf>) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            remove_unlisted(&path, keep);
            let _ = fs::remove_dir(&path);
        } else if !keep.contains(&path) {
            let _ = fs::remove_file(&path);
        }
    }
}

/// `--proxy-server` 完整标志：整词匹配，5351 不会误伤 53514。
pub(in crate::backend) fn proxy_flag(port: u16) -> String {
    format!("--proxy-server=http://127.0.0.1:{port}")
}

pub(in crate::backend) fn launched_by_us(token: &str, port: u16) -> bool {
    token == proxy_flag(port) || token == gateway_flag(port)
}

/// 进程是否已经由本程序或同源宿主（ClaudeMom / Codex++）接管启动。
fn is_managed_desktop_token(token: &str) -> bool {
    token.starts_with("--proxy-server=http://127.0.0.1:")
        || token.starts_with("--claude-mom-gateway=http://127.0.0.1:")
}

/// 进程列表里是否已经有任一经本地代理接管的 Claude Desktop 实例。
pub(in crate::backend) fn has_managed_desktop(listing: &str) -> bool {
    listing
        .lines()
        .any(|line| line.split_whitespace().any(is_managed_desktop_token))
}

/// 从 `desktop_process_listing()` 中挑出未带本机代理参数的 Claude Desktop 主进程 PID：
/// 过滤掉 Electron 子进程（`--type=renderer/gpu-process/utility/...`）和已接管实例。
pub(in crate::backend) fn unmanaged_desktop_pids(listing: &str) -> Vec<u32> {
    listing
        .lines()
        .filter_map(|line| {
            let (pid, command) = line.trim().split_once(' ')?;
            let tokens: Vec<&str> = command.split_whitespace().collect();
            if tokens.iter().any(|token| token.starts_with("--type=")) {
                return None;
            }
            if tokens.iter().any(|token| is_managed_desktop_token(token)) {
                return None;
            }
            pid.trim().parse().ok()
        })
        .collect()
}

/// 进程列表里有没有本程序在这个端口上启动的 Claude（`--proxy-server` 或第三方模式的标记）：
/// 逐行、按空白切分，整词等于完整标志才算。
pub(in crate::backend) fn processes_use_proxy(processes: &str, port: u16) -> bool {
    processes
        .lines()
        .any(|line| line.split_whitespace().any(|token| launched_by_us(token, port)))
}

/// 从 `pgrep -fl`（行首是 pid）里挑出挂在指定代理端口上的进程 pid。
pub(in crate::backend) fn claude_pids_on_proxy(listing: &str, port: u16) -> Vec<u32> {
    listing
        .lines()
        .filter_map(|line| {
            let (pid, command) = line.trim().split_once(' ')?;
            if command.split_whitespace().any(|token| launched_by_us(token, port)) {
                pid.trim().parse().ok()
            } else {
                None
            }
        })
        .collect()
}

pub(in crate::backend) fn ca_ready(root: &Path) -> bool {
    ["ca.pem", "ca.key", "server.crt", "server.key"]
        .iter()
        .all(|name| {
            fs::metadata(root.join("ca").join(name)).is_ok_and(|m| m.is_file() && m.len() > 0)
        })
}

/// CA 证书的 SHA-1 指纹（大写十六进制、无冒号）：certutil 按它定位信任条目。
#[cfg(any(windows, test))]
pub(in crate::backend) fn ca_thumbprint(pem: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(pem).ok()?;
    let begin = "-----BEGIN CERTIFICATE-----";
    let end = "-----END CERTIFICATE-----";
    let start = text.find(begin)? + begin.len();
    let stop = text[start..].find(end)? + start;
    let encoded: String = text[start..stop]
        .chars()
        .filter(|ch| !ch.is_ascii_whitespace())
        .collect();
    use base64::Engine;
    let der = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
    let digest = <sha1::Sha1 as sha1::Digest>::digest(&der);
    Some(digest.iter().map(|byte| format!("{byte:02X}")).collect())
}

pub(in crate::backend) fn prepare_ca(root: &Path) -> Result<()> {
    if ca_ready(root) {
        return Ok(());
    }
    let ca = root.join("ca");
    private_dir(&ca)?;
    generate_ca(&ca, host().ca_name())
}

/// 用 rcgen 在进程内生成整套本地 CA 材料，不再调用外部 openssl
/// （Windows 系统不自带 openssl，之前还得去找 Git for Windows 附带的那枚）。
/// 只在 `ca_ready` 为假时调用：磁盘上已有的证书（含旧版 RSA 证书）继续沿用。
pub(in crate::backend) fn generate_ca(ca: &Path, ca_name: &str) -> Result<()> {
    use rcgen::{
        BasicConstraints, CertificateParams, DistinguishedName, DnType,
        ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair, KeyUsagePurpose, SerialNumber,
    };
    let now = time::OffsetDateTime::now_utc();
    // 随机序列号：uuid v4 的 16 字节，最高位清零避免被当成负数。
    let serial = || {
        let mut bytes = *uuid::Uuid::new_v4().as_bytes();
        bytes[0] &= 0x7f;
        SerialNumber::from_slice(&bytes)
    };
    let distinguished_name = |name: &str| {
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, name);
        dn
    };

    // 本地 CA：默认 ECDSA P-256 自签，只用来签本机这一枚服务证书。
    let ca_key = KeyPair::generate().context("生成本地 CA 私钥失败")?;
    let mut ca_params = CertificateParams::default();
    ca_params.distinguished_name = distinguished_name(ca_name);
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    ca_params.serial_number = Some(serial());
    ca_params.not_before = now - time::Duration::days(1);
    ca_params.not_after = now + time::Duration::days(3650);
    let ca_cert = ca_params
        .self_signed(&ca_key)
        .context("生成本地 CA 证书失败")?;

    // 服务端证书：本地代理拦截 claude.ai 系 TLS 用。SAN 覆盖官方域名与 localhost；
    // "127.0.0.1" 会被解析成 IpAddress 类型的 SAN（不是 DNS）。有效期不超过 825 天
    // （Apple 对 TLS 服务端证书的要求），取 824 天留一天余量。
    let server_key = KeyPair::generate().context("生成本地服务私钥失败")?;
    let mut server_params = CertificateParams::new(vec![
        "claude.ai".into(),
        "*.claude.ai".into(),
        "claude.com".into(),
        "*.claude.com".into(),
        "anthropic.com".into(),
        "*.anthropic.com".into(),
        "claudeusercontent.com".into(),
        "*.claudeusercontent.com".into(),
        "localhost".into(),
        "127.0.0.1".into(),
    ])
    .context("本地服务证书参数无效")?;
    server_params.distinguished_name = distinguished_name("claude.ai");
    server_params.is_ca = IsCa::NoCa;
    server_params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    server_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    server_params.use_authority_key_identifier_extension = true;
    server_params.serial_number = Some(serial());
    server_params.not_before = now - time::Duration::days(1);
    server_params.not_after = now + time::Duration::days(824);
    let issuer = Issuer::new(ca_params, &ca_key);
    let server_cert = server_params
        .signed_by(&server_key, &issuer)
        .context("签发本地服务证书失败")?;

    // 私钥在前证书在后；PEM 私钥是 PKCS#8，Node 的 tls.createSecureContext 能直接读。
    write_private(&ca.join("ca.key"), ca_key.serialize_pem().as_bytes())?;
    write_private(&ca.join("server.key"), server_key.serialize_pem().as_bytes())?;
    write_private(&ca.join("ca.pem"), ca_cert.pem().as_bytes())?;
    write_private(&ca.join("server.crt"), server_cert.pem().as_bytes())?;
    Ok(())
}


/// Codex++ 重启后要不要在原端口恢复代理：runtime 不在、ready 有端口、
/// Claude 还挂在这个端口上、且完整功能模式开着。
pub(in crate::backend) fn resume_port(
    runtime_alive: bool,
    ready_port: Option<u16>,
    processes: &str,
    enabled: bool,
) -> Option<u16> {
    if runtime_alive || !enabled {
        return None;
    }
    ready_port.filter(|port| processes_use_proxy(processes, *port))
}

pub(in crate::backend) fn set_node_proxy_environment(command: &mut Command, proxy: Option<&str>, use_env_proxy: bool) {
    if let Some(proxy) = proxy {
        command.env("HTTP_PROXY", proxy).env("HTTPS_PROXY", proxy);
    }
    if use_env_proxy {
        command.arg("--use-env-proxy");
    }
}

pub(in crate::backend) fn local_launch_args(_root: &Path, port: u16, localization: bool) -> Vec<String> {
    let mut args = vec![
        format!("--proxy-server=http://127.0.0.1:{port}"),
        "--disable-http-cache".into(),
    ];
    if localization {
        args.push("--lang=zh-CN".into());
    }
    args
}

/// 把每个模型的压缩窗口写进 Claude Code 的 `settings.json`。
///
/// Claude Code 支持**逐模型**的压缩设置：`modelSettings.<canonical model>.autoCompactWindow`
/// （100000–1000000，或 `auto`）。它按当前模型解析，所以切模型时会跟着变——正好补上
/// `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 只有一份、进程级的缺口，而且不需要重启。
/// `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 环境变量会盖过它，所以我们不设那个变量。
pub(in crate::backend) fn write_model_compact_windows(code_dir: &Path, windows: &BTreeMap<String, u64>) -> Result<()> {
    if windows.is_empty() {
        return Ok(());
    }
    let path = code_dir.join("settings.json");
    let mut settings: Value = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let Some(object) = settings.as_object_mut() else {
        return Ok(());
    };
    let entry = object.entry("modelSettings").or_insert_with(|| json!({}));
    // 用户自己写成了别的形状就不动它。
    let Some(models) = entry.as_object_mut() else {
        return Ok(());
    };
    for (model, window) in windows {
        let clamped = (*window).clamp(100_000, 1_000_000);
        let slot = models.entry(model.clone()).or_insert_with(|| json!({}));
        if let Some(fields) = slot.as_object_mut() {
            fields.insert("autoCompactWindow".into(), json!(clamped));
        }
    }
    crate::fsutil::atomic_write(&path, &serde_json::to_vec_pretty(&settings)?)?;
    Ok(())
}

/// macOS：经 LaunchServices（`/usr/bin/open -n <Claude.app> --args …`）启动，而不是直接 exec 可执行文件。
///
/// 直接作为本程序的子进程启动时，系统把 Claude 的隐私权限（辅助功能、屏幕录制）记在「负责进程」
/// ——也就是 ClaudeMom / Codex++ 名下：Claude 设置里永远显示「未请求」，电脑控制拿不到权限。
/// `open` 启动的 Claude 父进程是 launchd，权限按 Claude 自己算。`open` 会把自身的环境变量原样转给 Claude，
/// 所以原命令上的增删（代理变量、CLAUDE_CONFIG_DIR 等）照样生效；参数放在 `--args` 后面。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(in crate::backend) fn via_launch_services(command: &Command, app: &Path) -> Command {
    let mut open = Command::new("/usr/bin/open");
    open.arg("-n").arg(app).arg("--args").args(command.get_args());
    for (key, value) in command.get_envs() {
        match value {
            Some(value) => {
                open.env(key, value);
            }
            None => {
                open.env_remove(key);
            }
        }
    }
    open
}
