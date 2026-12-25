//! 向管理界面报告编译、平台支持与就绪状态，独立于公共 Host 和状态结构。

use serde::Serialize;

use crate::ClaudeLocalStatus;

/// 管理界面消费的平台能力与本次启动条件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLocalCapabilities {
    pub platform: &'static str,
    pub profile_blocked: bool,
    pub supports_one_p: bool,
    pub supports_extensions: bool,
    pub supports_localization: bool,
    pub supports_dictation: bool,
    pub can_launch_three_p: bool,
}

pub(crate) const FULL_MODE_PLATFORM: bool = cfg!(any(target_os = "macos", windows));

pub(crate) fn capabilities_with_profile(
    status: &ClaudeLocalStatus,
    profile_blocked: bool,
) -> ClaudeLocalCapabilities {
    // Linux 从 ASAR 确认版本；找到启动器但读不到版本时还不能启动。
    ClaudeLocalCapabilities {
        platform: std::env::consts::OS,
        profile_blocked,
        supports_one_p: FULL_MODE_PLATFORM,
        supports_extensions: FULL_MODE_PLATFORM,
        supports_localization: FULL_MODE_PLATFORM,
        supports_dictation: FULL_MODE_PLATFORM && cfg!(feature = "dictation"),
        can_launch_three_p: (FULL_MODE_PLATFORM || cfg!(target_os = "linux"))
            && status.supported
            && status.node_available
            && !profile_blocked
            && (!cfg!(target_os = "linux") || !status.version.is_empty()),
    }
}

// ── Linux 设置与操作校验 ──────────────────────────────

/// 在访问宿主或修改配置前检查此操作是否可用。
#[cfg(target_os = "linux")]
pub(crate) fn check_linux_action(
    action: &str,
    config: Option<&crate::ClaudeLocalSettings>,
) -> anyhow::Result<()> {
    match action {
        "launch" => {
            let config = config
                .filter(|config| config.enabled)
                .ok_or_else(|| anyhow::anyhow!("请先开启 Linux 3p 本地服务"))?;
            validate_linux_config(config)?;
        }
        "stop" => {}
        "trust" | "untrust" | "trust_machine" | "prepare" | "sync_sessions" => {
            anyhow::bail!("Linux 3p 模式不支持此操作")
        }
        _ => anyhow::bail!("未知的 Claude 本地服务操作"),
    }
    Ok(())
}

/// 同一张表用于规范化生效值、检查启动条件和校验用户修改。
#[cfg(target_os = "linux")]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Flag {
    /// 生效时关闭；启动和新启用都拒绝。
    Reject,
    /// 生效时关闭；历史值不影响启动，但禁止新启用。
    Disable,
    /// 保留历史值；不影响启动，也不允许新启用。
    Keep,
}

#[cfg(target_os = "linux")]
macro_rules! linux_flags {
    ($config:expr) => {{
        let crate::ClaudeLocalSettings {
            localization,
            voice_input,
            computer_use,
            background_mode,
            force_background_mode,
            cowork,
            hub_home,
            import_cli_sessions,
            remote_control,
            remote_control_lan,
            auto_takeover,
            quick_write,
            watch_record,
            simulator,
            artifact_apps,
            artifacts_native: _,
            builtin_browser,
            side_sessions,
            enabled: _,
            model: _,
            session_sync,
            three_p_mode: _,
            template: _,
            display_name: _,
            email: _,
            plan: _,
            list_all_models: _,
            hide_unrouted_models: _,
            code_share_home: _,
            remote_control_port: _,
        } = $config;
        [
            ("localization", localization, Flag::Disable),
            ("sessionSync", session_sync, Flag::Disable),
            ("voiceInput", voice_input, Flag::Reject),
            ("computerUse", computer_use, Flag::Reject),
            ("backgroundMode", background_mode, Flag::Reject),
            ("forceBackgroundMode", force_background_mode, Flag::Reject),
            ("cowork", cowork, Flag::Reject),
            ("hubHome", hub_home, Flag::Keep),
            ("importCliSessions", import_cli_sessions, Flag::Keep),
            ("remoteControl", remote_control, Flag::Reject),
            ("remoteControlLan", remote_control_lan, Flag::Disable),
            ("autoTakeover", auto_takeover, Flag::Reject),
            ("quickWrite", quick_write, Flag::Reject),
            ("watchRecord", watch_record, Flag::Reject),
            ("simulator", simulator, Flag::Reject),
            ("artifactApps", artifact_apps, Flag::Reject),
            ("builtinBrowser", builtin_browser, Flag::Reject),
            ("sideSessions", side_sessions, Flag::Reject),
        ]
    }};
}

/// Linux 只启用 3p；隐藏项保留在宿主原始设置中。
#[cfg(target_os = "linux")]
pub fn normalize_linux_settings(settings: &mut crate::ClaudeLocalSettings) {
    settings.three_p_mode = true;
    settings.remote_control_port = 0;
    for (_, value, policy) in linux_flags!(settings) {
        if policy != Flag::Keep {
            *value = false;
        }
    }
}

/// 启动与重连共用同一组 3p 配置限制。
#[cfg(target_os = "linux")]
pub(crate) fn validate_linux_config(config: &crate::ClaudeLocalSettings) -> anyhow::Result<()> {
    anyhow::ensure!(
        config.three_p_mode,
        "Linux 只支持由本地推理网关启动的 3p 模式"
    );
    for (name, value, policy) in linux_flags!(config) {
        anyhow::ensure!(
            policy != Flag::Reject || !*value,
            "Linux 3p 模式不支持 {name}"
        );
    }
    Ok(())
}

/// 跨平台配置可保留历史值；Linux 允许关闭不支持的选项。
#[cfg(target_os = "linux")]
pub(crate) fn validate_linux_changes(
    previous: &crate::ClaudeLocalSettings,
    config: &crate::ClaudeLocalSettings,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        config.three_p_mode || !previous.three_p_mode,
        "Linux 只支持由本地推理网关启动的 3p 模式"
    );
    for ((name, requested, _), (_, before, _)) in
        linux_flags!(config).into_iter().zip(linux_flags!(previous))
    {
        anyhow::ensure!(!*requested || *before, "Linux 3p 模式不支持 {name}");
    }
    anyhow::ensure!(
        config.remote_control_port == 0
            || config.remote_control_port == previous.remote_control_port,
        "Linux 3p 模式不支持 remoteControlPort"
    );
    anyhow::ensure!(
        config.template.is_empty() || config.template == previous.template,
        "Linux 3p 模式不支持 template"
    );
    for (name, before, requested) in [
        ("displayName", &previous.display_name, &config.display_name),
        ("email", &previous.email, &config.email),
        ("plan", &previous.plan, &config.plan),
    ] {
        anyhow::ensure!(before == requested, "Linux 3p 模式不支持 {name}");
    }
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn linux_disables_session_sync_and_rejects_its_action() {
        let mut settings = crate::ClaudeLocalSettings {
            session_sync: true,
            ..Default::default()
        };
        normalize_linux_settings(&mut settings);
        assert!(!settings.session_sync);
        let requested = crate::ClaudeLocalSettings {
            session_sync: true,
            ..settings.clone()
        };
        assert!(
            validate_linux_changes(&settings, &requested)
                .unwrap_err()
                .to_string()
                .contains("sessionSync")
        );
        assert!(
            check_linux_action("sync_sessions", None)
                .unwrap_err()
                .to_string()
                .contains("不支持")
        );
    }

    #[test]
    fn forbidden_operations_do_not_even_access_the_host() {
        // 未安装 Host，拒绝操作时不得访问宿主。
        for action in [
            "trust",
            "untrust",
            "trust_machine",
            "prepare",
            "sync_sessions",
        ] {
            assert!(
                check_linux_action(action, None)
                    .err()
                    .unwrap()
                    .to_string()
                    .contains("Linux 3p")
            );
        }
        let old = crate::ClaudeLocalSettings {
            enabled: true,
            three_p_mode: false,
            voice_input: true,
            ..Default::default()
        };
        assert!(check_linux_action("launch", Some(&old)).is_err());
        assert!(check_linux_action("resume", Some(&old)).is_err());
        let mut effective = crate::ClaudeLocalSettings {
            three_p_mode: true,
            voice_input: false,
            cowork: false,
            ..old
        };
        assert!(check_linux_action("launch", Some(&effective)).is_ok());
        effective.enabled = false;
        assert!(validate_linux_config(&effective).is_ok());
        assert!(
            check_linux_action("resume", Some(&effective))
                .unwrap_err()
                .to_string()
                .contains("未知")
        );
        for change in [
            |config: &mut crate::ClaudeLocalSettings| config.voice_input = true,
            |config: &mut crate::ClaudeLocalSettings| config.computer_use = true,
            |config: &mut crate::ClaudeLocalSettings| config.background_mode = true,
            |config: &mut crate::ClaudeLocalSettings| config.force_background_mode = true,
            |config: &mut crate::ClaudeLocalSettings| config.cowork = true,
            |config: &mut crate::ClaudeLocalSettings| config.remote_control = true,
            |config: &mut crate::ClaudeLocalSettings| config.auto_takeover = true,
            |config: &mut crate::ClaudeLocalSettings| config.quick_write = true,
            |config: &mut crate::ClaudeLocalSettings| config.watch_record = true,
            |config: &mut crate::ClaudeLocalSettings| config.simulator = true,
            |config: &mut crate::ClaudeLocalSettings| config.artifact_apps = true,
            |config: &mut crate::ClaudeLocalSettings| config.builtin_browser = true,
            |config: &mut crate::ClaudeLocalSettings| config.side_sessions = true,
        ] {
            let mut config = effective.clone();
            change(&mut config);
            assert!(validate_linux_config(&config).is_err());
        }
    }

    #[test]
    fn linux_disables_remote_control_and_auto_takeover_and_rejects_changes() {
        let mut settings = crate::ClaudeLocalSettings {
            remote_control: true,
            remote_control_lan: true,
            remote_control_port: 8787,
            auto_takeover: true,
            ..Default::default()
        };
        normalize_linux_settings(&mut settings);
        assert!(
            !settings.remote_control
                && !settings.remote_control_lan
                && settings.remote_control_port == 0
                && !settings.auto_takeover
        );
        for (name, change) in [
            (
                "remoteControl",
                (|config: &mut crate::ClaudeLocalSettings| config.remote_control = true)
                    as fn(&mut crate::ClaudeLocalSettings),
            ),
            ("remoteControlLan", |config| {
                config.remote_control_lan = true
            }),
            ("autoTakeover", |config| config.auto_takeover = true),
            ("remoteControlPort", |config| {
                config.remote_control_port = 8787
            }),
        ] {
            let mut requested = settings.clone();
            change(&mut requested);
            assert!(
                validate_linux_changes(&settings, &requested)
                    .unwrap_err()
                    .to_string()
                    .contains(name),
                "expected rejection for {name}"
            );
        }
        let previous_with_port = crate::ClaudeLocalSettings {
            remote_control_port: 8787,
            ..settings.clone()
        };
        assert!(validate_linux_changes(&previous_with_port, &settings).is_ok());
    }

    #[test]
    fn linux_disables_desktop_18x_features_and_rejects_changes() {
        let mut settings = crate::ClaudeLocalSettings {
            quick_write: true,
            watch_record: true,
            simulator: true,
            artifact_apps: true,
            builtin_browser: true,
            side_sessions: true,
            ..Default::default()
        };
        let previous = settings.clone();
        normalize_linux_settings(&mut settings);
        assert!(
            !settings.quick_write
                && !settings.watch_record
                && !settings.simulator
                && !settings.artifact_apps
                && !settings.builtin_browser
                && !settings.side_sessions
        );
        for (name, change) in [
            (
                "quickWrite",
                (|config: &mut crate::ClaudeLocalSettings| config.quick_write = true)
                    as fn(&mut crate::ClaudeLocalSettings),
            ),
            ("watchRecord", |config| config.watch_record = true),
            ("simulator", |config| config.simulator = true),
            ("artifactApps", |config| config.artifact_apps = true),
            ("builtinBrowser", |config| config.builtin_browser = true),
            ("sideSessions", |config| config.side_sessions = true),
        ] {
            let mut requested = settings.clone();
            change(&mut requested);
            assert!(
                validate_linux_changes(&settings, &requested)
                    .unwrap_err()
                    .to_string()
                    .contains(name),
                "expected rejection for {name}"
            );
        }
        assert!(validate_linux_changes(&previous, &settings).is_ok());
    }

    #[test]
    fn linux_report_separates_build_install_and_readiness() {
        let mut status = ClaudeLocalStatus {
            supported: false,
            source_app: String::new(),
            version: String::new(),
            claude_running: false,
            running: false,
            local_process: false,
            pending_profile_restore: false,
            connected: false,
            port: None,
            ca_ready: false,
            ca_trusted: false,
            ca_machine_supported: false,
            ca_machine_trusted: false,
            templates: Vec::new(),
            node_available: true,
            dictation_ready: false,
            config: Default::default(),
            models: Vec::new(),
            context_window: None,
            hidden_models: Vec::new(),
            warning: None,
            warning_is_upstream: false,
            needs_restart: false,
        };
        let caps = capabilities_with_profile(&status, false);
        assert_eq!(caps.platform, "linux");
        assert!(
            !caps.can_launch_three_p
                && !caps.supports_one_p
                && !caps.supports_dictation
                && !caps.supports_extensions
                && !caps.supports_localization
        );
        status.supported = true;
        assert!(!capabilities_with_profile(&status, false).can_launch_three_p);
        status.version = "6.28899.6".into();
        assert!(capabilities_with_profile(&status, false).can_launch_three_p);
        let blocked = capabilities_with_profile(&status, true);
        assert!(blocked.profile_blocked && !blocked.can_launch_three_p);
    }
}
