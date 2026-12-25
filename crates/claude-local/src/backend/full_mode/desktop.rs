//! 完整模式的系统集成与原版 Desktop 启停。

#[cfg(any(target_os = "macos", windows))]
use super::super::checked;
use super::super::write_gateway_library;
use super::super::{
    DICTATION_PREPARE_TIMEOUT, PROBE_TIMEOUT, claude_processes, code_share_home, full_code_dir,
    gateway_config_entry, gateway_flag, hidden_command, home_dir, platform_supported, private_dir,
    probe, profile_sets, runtime_slot, strip_inherited_proxy, upstream_web_proxy, write_private,
};
#[cfg(windows)]
use super::ca_thumbprint;
#[cfg(target_os = "macos")]
use super::via_launch_services;
use super::{
    apply_code_dir, apply_egress_proxy_config, apply_real_profile, apply_real_profile_one_p,
    ca_ready, claude_pids_on_proxy, local_launch_args, remove_managed_egress_config_libraries,
    set_node_proxy_environment, sync_quick_write_preference, write_model_compact_windows,
};
use crate::host::Upstream;
#[cfg(windows)]
use crate::host::host;
use crate::settings::ClaudeLocalSettings;
#[cfg(windows)]
use anyhow::bail;
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub(in crate::backend) fn executable(source: &Path) -> PathBuf {
    if cfg!(windows) {
        source.to_path_buf()
    } else {
        source.join("Contents/MacOS/Claude")
    }
}

/// 状态栏的「已安装」判断：Windows 商店版（MSIX）在 WindowsApps 里有 ACL，
/// `is_file` 可能误报，路径形状匹配也算安装。
pub(in crate::backend) fn source_supported(source: &Path) -> bool {
    #[cfg(windows)]
    {
        return executable(source).is_file()
            || crate::desktop::is_claude_msix_path(source);
    }
    #[cfg(not(windows))]
    {
        cfg!(target_os = "macos") && executable(source).is_file()
    }
}

// 完整功能模式的 PoC 数据路径：仅支持显式 dev 覆盖 CLAUDE_LOCAL_RECORDED_DIR
// （指向含 .cache/ + mock/bootstrap.json 的录制目录）。正式环境不做祖先搜索，
// 数据来自安装到 state 的 mock 模板 + 在线 SPA 写穿缓存。
pub(in crate::backend) fn recorded_data_dir() -> Option<PathBuf> {
    let valid = |dir: &Path| {
        dir.join(".cache").is_dir() && dir.join("mock").join("bootstrap.json").is_file()
    };
    let dir = std::env::var("CLAUDE_LOCAL_RECORDED_DIR")
        .ok()
        .map(PathBuf::from)?;
    valid(&dir).then_some(dir)
}

/// 关掉「经本机代理启动」的 Claude：`--proxy-server=http://127.0.0.1:<port>` 是它独有的标记，
/// 按端口整词匹配就不会误伤用户自己开的 Claude。返回是否真的动过进程。
pub(in crate::backend) fn quit_claude_with_proxy(port: u16) -> Result<bool> {
    if !platform_supported() {
        return Ok(false);
    }
    let pids = claude_pids_on_proxy(&claude_processes()?, port);
    if pids.is_empty() {
        return Ok(false);
    }
    #[cfg(target_os = "macos")]
    {
        for pid in &pids {
            let _ = Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
    #[cfg(windows)]
    {
        for pid in &pids {
            crate::winproc::request_process_close(*pid);
        }
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && pids.iter().any(|pid| process_alive(*pid)) {
        std::thread::sleep(Duration::from_millis(50));
    }
    #[cfg(target_os = "macos")]
    for pid in pids.iter().filter(|pid| process_alive(**pid)) {
        let _ = Command::new("/bin/kill")
            .args(["-KILL", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    for pid in pids.iter().filter(|pid| process_alive(**pid)) {
        crate::winproc::close_process_tree(*pid, true);
    }
    Ok(true)
}

/// 仅发优雅退出信号给指定主进程（绝不强制 SIGKILL，避免误杀未保存对话），返回是否在超时内全部退出。
pub(in crate::backend) fn gracefully_close_desktop_pids(pids: &[u32], timeout: Duration) -> Result<bool> {
    if pids.is_empty() {
        return Ok(true);
    }
    #[cfg(target_os = "macos")]
    {
        for pid in pids {
            let _ = Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
    #[cfg(windows)]
    {
        for pid in pids {
            crate::winproc::request_process_close(*pid);
        }
    }
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if claude_processes()?.is_empty() {
            return Ok(true);
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    Ok(claude_processes()?.is_empty())
}

pub(in crate::backend) fn process_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        return matches!(
            crate::winproc::process_lifetime(pid),
            Ok(Some((_, exited))) if !exited
        );
    }
    #[cfg(not(windows))]
    Command::new("/bin/ps")
        .args(["-p", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(windows)]
pub(in crate::backend) fn ca_thumbprint_from_root(root: &Path) -> Option<String> {
    fs::read(root.join("ca/ca.pem"))
        .ok()
        .and_then(|pem| ca_thumbprint(&pem))
}

#[cfg(windows)]
pub(in crate::backend) fn ca_trusted_user(root: &Path) -> bool {
    let Some(thumbprint) = ca_thumbprint_from_root(root) else {
        return false;
    };
    probe(
        hidden_command("certutil").args(["-user", "-store", "Root", &thumbprint]),
        Duration::from_secs(10),
    )
    .is_ok_and(|(success, _)| success)
}

#[cfg(windows)]
pub(in crate::backend) fn ca_trusted_machine(root: &Path) -> bool {
    let Some(thumbprint) = ca_thumbprint_from_root(root) else {
        return false;
    };
    probe(
        hidden_command("certutil").args(["-store", "Root", &thumbprint]),
        Duration::from_secs(10),
    )
    .is_ok_and(|(success, _)| success)
}

/// `cowork`：还要求 Cowork 虚拟机也能信任这枚 CA（只有 macOS 用到）。Claude 只把钥匙串里
/// 按基本 X.509 策略受信的证书装进虚拟机，旧版只按 SSL 策略信任的条目传不进去。
/// Windows 的虚拟机读本机根证书，另见 `ca_trusted_machine`。
pub(in crate::backend) fn ca_trusted(root: &Path, cowork: bool) -> bool {
    if !ca_ready(root) {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        let verified = |cert: &str, policy: &[&str]| {
            probe(
                Command::new("/usr/bin/security")
                    .args(["verify-cert", "-q", "-L", "-c"])
                    .arg(root.join(cert))
                    .args(policy),
                PROBE_TIMEOUT,
            )
            .is_ok_and(|(success, _)| success)
        };
        return verified("ca/server.crt", &["-p", "ssl", "-n", "claude.ai"])
            && (!cowork || verified("ca/ca.pem", &["-p", "basic"]));
    }
    #[cfg(windows)]
    {
        let _ = cowork;
        return ca_trusted_user(root);
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    false
}

#[cfg(windows)]
pub(in crate::backend) fn trust_ca_machine(root: &Path) -> Result<()> {
    if ca_trusted_machine(root) {
        return Ok(());
    }
    let cert = root.join("ca/ca.pem");
    let cert_str = cert
        .to_str()
        .context("本地证书路径包含无效 UTF-8 字符")?;
    crate::winproc::run_elevated_certutil(
        &["-addstore", "Root", cert_str],
        Duration::from_secs(120),
    )
    .context("Cowork 需要将本地证书安装到本机根证书，请在 UAC 弹窗中点击“是”后重试")?;
    ensure!(
        ca_trusted_machine(root),
        "本机根证书信任未生效，请重新检查系统授权"
    );
    Ok(())
}

pub(in crate::backend) fn trust_ca(root: &Path) -> Result<()> {
    ensure!(
        platform_supported(),
        "本地证书信任目前仅支持 macOS 和 Windows"
    );
    if ca_trusted(root, true) {
        return Ok(());
    }
    // basic：Cowork 虚拟机要的，见 `ca_trusted`。
    #[cfg(target_os = "macos")]
    checked(
        Command::new("/usr/bin/security")
            .args(["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-p", "basic", "-k"])
            .arg(home_dir().join("Library/Keychains/login.keychain-db"))
            .arg(root.join("ca/ca.pem")),
        Duration::from_secs(120),
        "本地证书尚未信任，请在系统授权窗口中允许后重试",
    )?;
    // certutil -addstore 会弹 Windows 安全警告，用户点「是」才会返回成功。
    #[cfg(windows)]
    checked(
        hidden_command("certutil")
            .args(["-user", "-addstore", "Root"])
            .arg(root.join("ca/ca.pem")),
        Duration::from_secs(120),
        "本地证书尚未信任，请在 Windows 弹出的安全警告中点击“是”后重试",
    )?;
    ensure!(ca_trusted(root, true), "本地证书信任未生效，请重新检查系统授权");
    Ok(())
}

/// 取消本地 CA 的信任。
///
/// 完整功能模式靠这枚 CA 拦截 claude.ai 的 TLS；不再使用时它不该继续留在钥匙串里：
/// 私钥就在应用状态目录（0600），一条残留的信任条目等于给本机留了个长期中间人。
pub(in crate::backend) fn untrust_ca(root: &Path) -> Result<()> {
    ensure!(
        platform_supported(),
        "本地证书信任目前仅支持 macOS 和 Windows"
    );
    let cert = root.join("ca/ca.pem");
    if !cert.is_file() {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("/usr/bin/security")
            .args(["remove-trusted-cert", "-d"])
            .arg(&cert)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        ensure!(
            !ca_trusted(root, false),
            "本地证书仍在信任列表中，请在“钥匙串访问”里删除 Codex++ Local CA"
        );
    }
    // certutil -delstore 同样会弹确认框，给足用户点确认的时间。
    #[cfg(windows)]
    {
        let Some(thumbprint) = ca_thumbprint_from_root(root) else {
            bail!("无法读取本地证书指纹，无法取消信任");
        };
        if ca_trusted_user(root) {
            let _ = probe(
                hidden_command("certutil").args(["-user", "-delstore", "Root", &thumbprint]),
                Duration::from_secs(120),
            );
        }
        if ca_trusted_machine(root) {
            crate::winproc::run_elevated_certutil(
                &["-delstore", "Root", &thumbprint],
                Duration::from_secs(120),
            )
            .context("取消本机根证书需要管理员授权，请在 UAC 弹窗中点击“是”后重试")?;
        }
        ensure!(
            !ca_trusted_user(root) && !ca_trusted_machine(root),
            "本地证书仍在信任列表中，请运行 certmgr.msc，在“受信任的根证书颁发机构”里删除 {}",
            host().ca_name()
        );
    }
    Ok(())
}

/// `ready.json` 里记的端口：代理进程已经没了也还能用来认出「还挂着旧代理的 Claude」。
pub(in crate::backend) fn ready_port(root: &Path) -> Option<u16> {
    let bytes = fs::read(root.join("ready.json")).ok()?;
    let value = serde_json::from_slice::<Value>(&bytes).ok()?;
    value.get("port")?.as_u64()?.try_into().ok()
}

pub(in crate::backend) fn prepare_dictation(root: &Path, node: &Path) -> Result<()> {
    let cache = root.join(".cache");
    private_dir(&cache)?;
    let upstream_proxy = upstream_web_proxy();
    let node_supports_env_proxy = upstream_proxy.is_some()
        && probe(
            hidden_command(node).args(["--use-env-proxy", "-e", "process.exit(0)"]),
            PROBE_TIMEOUT,
        )
        .is_ok_and(|(success, _)| success);
    // 各 profile 组的 electron 缓存目录都要试（Windows 可能 classic + MSIX 多组）；
    // 只取已存在的，都不存在就用主集合的那份保持原语义。
    let sets = profile_sets();
    let mut electron_caches: Vec<PathBuf> = sets
        .iter()
        .map(|set| set.data.join("Cache").join("Cache_Data"))
        .filter(|dir| dir.is_dir())
        .collect();
    if electron_caches.is_empty()
        && let Some(main) = sets.first()
    {
        electron_caches.push(main.data.join("Cache").join("Cache_Data"));
    }
    let mut last_error = None;
    for electron_cache in electron_caches {
        let mut drain_command = hidden_command(node);
        set_node_proxy_environment(
            &mut drain_command,
            upstream_proxy.as_deref(),
            node_supports_env_proxy,
        );
        drain_command
            .arg(root.join("scripts/patch-dictation-drain.mjs"))
            .args(["--apply", "--cache-dir"])
            .arg(&cache)
            .arg("--electron-cache-dir")
            .arg(&electron_cache)
            .env("CLAUDE_LOCAL_MODE", "mock");
        let drain = probe(&mut drain_command, DICTATION_PREPARE_TIMEOUT);
        let code = "const m=await import(process.argv[1]);await m.applyStartupPatches({cacheDir:process.argv[2],electronCacheDir:process.argv[3]});";
        let mut command = hidden_command(node);
        set_node_proxy_environment(
            &mut command,
            upstream_proxy.as_deref(),
            node_supports_env_proxy,
        );
        command
            .args(["--input-type=module", "-e", code])
            .arg(
                url::Url::from_file_path(root.join("scripts/patch-dictation-start.mjs"))
                    .map_err(|_| anyhow::anyhow!("听写资源路径无效"))?
                    .as_str(),
            )
            .arg(&cache)
            .arg(&electron_cache)
            .env("CLAUDE_LOCAL_MODE", "mock");
        let start = probe(&mut command, DICTATION_PREPARE_TIMEOUT);
        if drain.is_ok_and(|(success, _)| success) && start.is_ok_and(|(success, _)| success) {
            write_private(&root.join("compatibility-warning.txt"), b"")?;
            return Ok(());
        }
        last_error = Some("当前版本的听写兼容资源尚未准备完成；首次加载或客户端更新后请重新准备。");
    }
    write_private(
        &root.join("compatibility-warning.txt"),
        last_error.unwrap_or_default().as_bytes(),
    )?;
    Ok(())
}

/// 按当前网关声明同步一次逐模型窗口；失败不影响启动。
pub(in crate::backend) fn sync_model_compact_windows(root: &Path, config: &ClaudeLocalSettings, upstream: &Upstream) {
    // 共用 ~/.claude 时不往用户自己的 settings.json 里写东西。
    if code_share_home(config) {
        return;
    }
    let _ = write_model_compact_windows(&full_code_dir(root), &upstream.model_windows);
}

/// 把一个已拼好参数/环境变量的 Command 换成另一个可执行文件（MSIX 别名重试用）。
#[cfg(windows)]
pub(in crate::backend) fn clone_command_to(command: &Command, program: &Path) -> Command {
    let mut copy = hidden_command(program);
    copy.args(command.get_args());
    for (key, value) in command.get_envs() {
        match value {
            Some(value) => {
                copy.env(key, value);
            }
            None => {
                copy.env_remove(key);
            }
        }
    }
    if let Some(dir) = command.get_current_dir() {
        copy.current_dir(dir);
    }
    copy
}

/// spawn 一个 detached 的 Claude 进程并交给等待线程。
///
/// Windows 的 MSIX 包内路径直接 spawn 可能因重解析点权限失败：若 source 是 MSIX
/// 路径且 `%LOCALAPPDATA%\Microsoft\WindowsApps\claude-desktop.exe` 别名存在，
/// 用别名原样重试一次（不用包激活，环境变量才能传进去）。
pub(in crate::backend) fn spawn_detached(command: &mut Command, source: &Path, failure: &'static str) -> Result<()> {
    #[cfg(target_os = "macos")]
    if source.extension().is_some_and(|extension| extension == "app") && source.is_dir() {
        let output = via_launch_services(command, source)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .context(failure)?;
        ensure!(
            output.status.success(),
            "{failure}：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        return Ok(());
    }
    let _ = source;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    match command.spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            Ok(())
        }
        Err(error) => {
            #[cfg(windows)]
            {
                let local = std::env::var_os("LOCALAPPDATA")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home_dir().join("AppData").join("Local"));
                let alias = local.join(r"Microsoft\WindowsApps\claude-desktop.exe");
                if crate::desktop::is_claude_msix_path(source)
                    && alias != executable(source)
                    && alias.is_file()
                {
                    let mut retry = clone_command_to(command, &alias);
                    retry
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null());
                    if let Ok(mut child) = retry.spawn() {
                        std::thread::spawn(move || {
                            let _ = child.wait();
                        });
                        return Ok(());
                    }
                }
            }
            Err(error).context(failure)
        }
    }
}

pub(in crate::backend) fn launch_original(
    source: &Path,
    root: &Path,
    port: Option<u16>,
    localization: bool,
    upstream: Option<&Upstream>,
    share_home: bool,
    three_p: bool,
    cowork: bool,
    quick_write: bool,
) -> Result<()> {
    let mut command = hidden_command(executable(source));
    for name in [
        "ELECTRON_RUN_AS_NODE",
        "ELECTRON_NO_ASAR",
        "NODE_OPTIONS",
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
    ] {
        command.env_remove(name);
    }
    if let (Some(port), Some(upstream)) = (port, upstream) {
        // 内置 Claude Code 也走本地服务，令牌就是上游的 Key（本地服务按它校验）。
        strip_inherited_proxy(&mut command);
        if let Some(window) = upstream.default_window {
            command.env("CLAUDE_CODE_MAX_CONTEXT_TOKENS", window.to_string());
        }
        if three_p {
            // 第三方模式：Claude 用安装包自带的界面，对话 / Cowork / Code 都由它自己直接调推理网关
            // （就是本地服务），不经代理、也不需要模拟账号。只换 deploymentMode 和 configLibrary。
            let sets = profile_sets();
            apply_real_profile(&sets, root, "3p")?;
            write_gateway_library(&sets, &gateway_config_entry(port, upstream))?;
            command.arg(gateway_flag(port));
            if localization {
                command.arg("--lang=zh-CN");
            }
            for (name, value) in &upstream.extra_env {
                command.env(name, value);
            }
            spawn_detached(&mut command, source, "无法启动原版 Claude Desktop")?;
            return Ok(());
        }
        // 完整功能模式直接用真实 Claude profile（无 --user-data-dir），启动前切到 1p 并记录回滚信息。
        let sets = profile_sets();
        apply_real_profile_one_p(&sets, root)?;
        // 确保桥接 token 文件存在（start_backend 也会写同一路径，这里先写保证 mcpServers 注入时就有 token）。
        let token_path = root.join("mcp-bridge-token");
        if fs::read_to_string(&token_path).map(|t| t.trim().len() < 32).unwrap_or(true) {
            let t = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
            let _ = write_private(&token_path, t.as_bytes());
        }
        let _ = super::apply_artifact_mcp_server(&sets, root, port);
        sync_quick_write_preference(&sets, quick_write)?;
        if cowork {
            apply_egress_proxy_config(&sets, port)?;
        } else {
            // 上次带 Cowork 启动留下的配置指着旧端口。
            remove_managed_egress_config_libraries(&sets)?;
        }
        apply_code_dir(&mut command, root, share_home, &home_dir().join(".claude"))?;
        command
            .args(local_launch_args(root, port, localization))
            .env("ANTHROPIC_BASE_URL", format!("http://127.0.0.1:{port}"))
            .env("ANTHROPIC_API_KEY", &upstream.token)
            .env("ANTHROPIC_AUTH_TOKEN", &upstream.token)
            .env("NO_PROXY", "localhost,127.0.0.1")
            .env("no_proxy", "localhost,127.0.0.1");
        for (name, value) in &upstream.extra_env {
            command.env(name, value);
        }
    }
    spawn_detached(&mut command, source, "无法启动原版 Claude Desktop")?;
    Ok(())
}

/// TERM → 最多等 2 秒（用 `is_our_proxy` 探活）→ 仍活着就 KILL。
/// Windows 没有 TERM/KILL 之分，直接 TerminateProcess 后最多等 2 秒确认。
pub(in crate::backend) fn terminate_pid(pid: u32, root: &Path) {
    #[cfg(windows)]
    {
        let _ = root;
        crate::winproc::terminate_process(pid);
        let deadline = Instant::now() + Duration::from_secs(2);
        while process_alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
        }
        return;
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let deadline = Instant::now() + Duration::from_secs(2);
        while is_our_proxy(pid, root) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
        }
        if is_our_proxy(pid, root) {
            let _ = Command::new("/bin/kill")
                .args(["-KILL", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

/// 回收 `ready.json` 已经不记的遗留代理：重启前没回收成功的会一直占着端口和内存。
/// 只收本目录（root）下的 `proxy.mjs`，排除自己和当前正在跑的 runtime 代理。
#[cfg(target_os = "macos")]
pub(in crate::backend) fn reap_orphan_proxies(root: &Path) {
    let output = Command::new("/usr/bin/pgrep")
        .args(["-f", "proxy.mjs"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output();
    let Ok(output) = output else { return };
    let current_child = runtime_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .as_ref()
        .map(|runtime| runtime.child.id());
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let Ok(pid) = line.trim().parse::<u32>() else {
            continue;
        };
        if pid == 0 || pid == std::process::id() || Some(pid) == current_child {
            continue;
        }
        if is_our_proxy(pid, root) {
            terminate_pid(pid, root);
        }
    }
}

#[cfg(windows)]
pub(in crate::backend) fn reap_orphan_proxies(root: &Path) {
    let current_child = runtime_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .as_ref()
        .map(|runtime| runtime.child.id());
    for info in crate::winproc::enumerate_processes() {
        if !info.exe_file.eq_ignore_ascii_case("node.exe") {
            continue;
        }
        let pid = info.process_id;
        if pid == 0 || pid == std::process::id() || Some(pid) == current_child {
            continue;
        }
        if is_our_proxy(pid, root) {
            terminate_pid(pid, root);
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
pub(in crate::backend) fn reap_orphan_proxies(_root: &Path) {}

/// pid 还活着，且命令行就是本目录的 `proxy.mjs`（与 `ready.json` 里的旧记录核对）。
pub(in crate::backend) fn is_our_proxy(pid: u32, root: &Path) -> bool {
    #[cfg(windows)]
    {
        return crate::winproc::process_command_line(pid).is_some_and(|command| {
            command.contains("proxy.mjs")
                && command.contains(&root.to_string_lossy().to_string())
        });
    }
    #[cfg(not(windows))]
    {
        let output = Command::new("/bin/ps")
            .args(["-p", &pid.to_string(), "-o", "command="])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output();
        let Ok(output) = output else { return false };
        let command = String::from_utf8_lossy(&output.stdout);
        command.contains("proxy.mjs") && command.contains(&root.to_string_lossy().to_string())
    }
}
