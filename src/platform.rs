use std::{
    env, fs,
    io::{self, Write},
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

// Callers serialize changes to each file. Close the handle before replacing
// the destination so Windows can move the completed file into place.
pub(crate) fn save_json(path: &Path, value: &impl serde::Serialize) -> io::Result<()> {
    let tmp = path.with_extension("tmp");
    let mut file = private_file()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&tmp)?;
    file.write_all(&serde_json::to_vec(value)?)?;
    file.sync_all()?;
    drop(file);
    fs::rename(tmp, path)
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
    let path = env::var_os("DISPATCHER_CODEX").map(PathBuf::from);
    #[cfg(windows)]
    let path = path.or_else(|| windows_tool("codex", "@openai/codex/bin/codex.js"));
    command(&path.unwrap_or_else(|| PathBuf::from("codex")))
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
