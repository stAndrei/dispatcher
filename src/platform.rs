use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

pub(crate) fn data_dir() -> io::Result<PathBuf> {
    let dir = match env::var_os("DISPATCHER_DATA") {
        Some(path) => PathBuf::from(path),
        #[cfg(windows)]
        None => PathBuf::from(env::var_os("LOCALAPPDATA").ok_or_else(|| {
            io::Error::new(io::ErrorKind::NotFound, "Не найдена папка LOCALAPPDATA")
        })?)
        .join("Dispatcher/data"),
        #[cfg(not(windows))]
        None => env::home_dir()
            .ok_or_else(|| io::Error::other("Нет домашнего каталога."))?
            .join(".local/share/dispatcher"),
    };
    fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    if fs::metadata(&dir)?.permissions().mode() & 0o077 != 0
        && env::var_os("DISPATCHER_DATA").is_none()
    {
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(dir)
}

// Windows files inherit the permissions of the user's LocalAppData folder.
pub(crate) fn private_file() -> fs::OpenOptions {
    #[cfg(unix)]
    {
        let mut options = fs::OpenOptions::new();
        options.mode(0o600);
        options
    }
    #[cfg(not(unix))]
    fs::OpenOptions::new()
}

pub(crate) fn command_path() -> std::ffi::OsString {
    let path = env::var_os("PATH").unwrap_or_else(|| "/usr/bin:/bin".into());
    #[cfg(target_os = "macos")]
    {
        let mut extended = path;
        extended.push(":/opt/homebrew/bin:/usr/local/bin");
        extended
    }
    #[cfg(windows)]
    {
        let extra = [
            ("APPDATA", "npm"),
            ("USERPROFILE", ".local/bin"),
            ("ProgramFiles", "nodejs"),
        ]
        .into_iter()
        .filter_map(|(root, child)| Some(PathBuf::from(env::var_os(root)?).join(child)));
        env::join_paths(
            env::split_paths(&path)
                .filter(|p| p.is_absolute())
                .chain(extra),
        )
        .unwrap_or_else(|_| path.clone())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    path
}

#[cfg(windows)]
fn windows_tool(name: &str, script: &str) -> Option<PathBuf> {
    // Prefer npm's actual entry point to the extensionless Unix shell shim.
    env::split_paths(&command_path()).find_map(|dir| {
        [
            dir.join(format!("{name}.exe")),
            dir.join("node_modules").join(script),
            dir.join(format!("{name}.cmd")),
        ]
        .into_iter()
        .find(|p| p.is_file())
    })
}

pub(crate) fn o3() -> tokio::process::Command {
    #[cfg(windows)]
    if let Some(distro) = selected_wsl() {
        return wsl::launch(distro, "o3", None);
    }
    let name = if cfg!(windows) { "o3.exe" } else { "o3" };
    let path = env::split_paths(&command_path())
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .chain(env::home_dir().map(|home| home.join(".o3-cli/bin").join(name)))
        .find(|path| path.is_file())
        .unwrap_or_else(|| PathBuf::from(name));
    command(&path)
}

pub(crate) fn o3_agent(agent: &'static str, cwd: Option<&Path>) -> tokio::process::Command {
    #[cfg(windows)]
    if let Some(distro) = selected_wsl() {
        let mut cmd = wsl::launch(distro, "o3", cwd);
        cmd.args(["agent", agent]);
        return cmd;
    }
    let mut cmd = o3();
    cmd.args(["agent", agent])
        .env("O3_NONINTERACTIVE", "true")
        .env("BROWSER", "false")
        .env("NO_COLOR", "1");
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    cmd
}

pub(crate) fn codex() -> tokio::process::Command {
    #[cfg(windows)]
    if let Some(distro) = selected_wsl() {
        return wsl::launch(distro, "codex", None);
    }
    let path = env::var_os("DISPATCHER_CODEX").map(PathBuf::from);
    #[cfg(windows)]
    let path = path.or_else(|| windows_tool("codex", "@openai/codex/bin/codex.js"));
    let mut cmd = command(&path.unwrap_or_else(|| PathBuf::from("codex")));
    // When launched inside the optional O3 wrapper its inherited profile
    // would silently route native Codex to the other provider.
    if let Some(home) = env::var_os("CODEX_HOME")
        && Path::new(&home).iter().any(|p| p == ".o3-cli")
    {
        cmd.env_remove("CODEX_HOME");
    }
    cmd
}

pub(crate) fn command(path: &Path) -> tokio::process::Command {
    let mut cmd = if path.extension().is_some_and(|s| s == "mjs" || s == "js") {
        let mut node = tokio::process::Command::new("node");
        node.arg(path);
        node
    } else {
        tokio::process::Command::new(path)
    };
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd.env("PATH", command_path());
    cmd
}

#[cfg(any(windows, test))]
#[path = "../windows/wsl.rs"]
mod wsl;

#[cfg(windows)]
static WSL: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

#[cfg(windows)]
pub(crate) async fn initialize() {
    WSL.get_or_init(|| {
        env::var_os("DISPATCHER_WSL_DISTRO")
            .map(|v| v.to_string_lossy().trim().to_owned())
            .filter(|d| !d.is_empty() && !d.eq_ignore_ascii_case("windows"))
    });
}

#[cfg(windows)]
pub(crate) fn selected_wsl() -> Option<&'static str> {
    WSL.get()?.as_deref()
}

#[cfg(windows)]
pub(crate) async fn distributions() -> Vec<String> {
    let mut cmd = wsl::program();
    cmd.args(["--list", "--quiet"]);
    crate::diagnostics::capture(cmd)
        .await
        .map(|output| wsl::names(&output))
        .unwrap_or_default()
}

pub(crate) fn workspace_arg(cwd: Option<&Path>) -> Result<Option<PathBuf>, &'static str> {
    #[cfg(windows)]
    if selected_wsl().is_some() {
        return cwd
            .map(|p| {
                p.to_str().and_then(wsl::mounted).map(PathBuf::from).ok_or(
                    "Для WSL выберите проект на локальном диске со стандартным подключением.",
                )
            })
            .transpose();
    }
    Ok(cwd.map(Path::to_path_buf))
}
