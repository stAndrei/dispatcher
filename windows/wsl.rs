//! A distribution is selected explicitly for the lifetime of this process.
//! Listing installed names must never start shells in unselected distributions.
pub(super) fn valid(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 96
        && !name.starts_with('-')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
}

pub(super) fn names(bytes: &[u8]) -> Vec<String> {
    let raw = if bytes.starts_with(&[0xff, 0xfe]) || bytes.contains(&0) {
        String::from_utf16_lossy(
            &bytes
                .chunks_exact(2)
                .map(|s| u16::from_le_bytes([s[0], s[1]]))
                .collect::<Vec<_>>(),
        )
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    let mut result = Vec::new();
    for name in raw
        .trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .filter(|n| valid(n))
        .take(64)
    {
        if !name.to_ascii_lowercase().starts_with("docker-desktop")
            && !result.iter().any(|s| s == name)
        {
            result.push(name.to_owned());
        }
    }
    result
}

pub(super) fn mounted(path: &str) -> Option<String> {
    let local = path.strip_prefix(r"\\?\").unwrap_or(path);
    let drive = local.chars().next()?.to_ascii_lowercase();
    if !drive.is_ascii_lowercase() {
        return None;
    }
    let tail = local.get(1..)?.strip_prefix(":\\")?.replace('\\', "/");
    if tail.contains(':') || tail.split('/').any(|part| matches!(part, "." | "..")) {
        return None;
    }
    Some(format!("/mnt/{drive}/{tail}"))
}

#[cfg(windows)]
pub(super) fn program() -> tokio::process::Command {
    let Some(root) = std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute())
    else {
        return tokio::process::Command::new("");
    };
    super::command(&root.join("System32/wsl.exe"))
}

#[cfg(windows)]
pub(super) fn launch(
    distro: &str,
    tool: &str,
    cwd: Option<&std::path::Path>,
) -> tokio::process::Command {
    if !valid(distro) {
        return tokio::process::Command::new("");
    }
    let mut cmd = program();
    let directory = match cwd {
        None => "~".to_owned(),
        Some(path) => match path.to_str().and_then(mounted) {
            Some(path) => path,
            None => return tokio::process::Command::new(""),
        },
    };
    cmd.args([
        "--distribution",
        distro,
        "--cd",
        &directory,
        "--exec",
        "/bin/bash",
        "--noprofile",
        "--norc",
        "-c",
        include_str!("launch.sh"),
        "dispatcher",
        tool,
    ]);
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_is_bounded_and_ignores_noninteractive_names() {
        let data: Vec<_> = "\u{feff}Ubuntu\r\ndocker-desktop\r\nUbuntu\n--help\nDev_2\n"
            .encode_utf16()
            .flat_map(|b| b.to_le_bytes())
            .collect();
        assert_eq!(names(&data), vec!["Ubuntu", "Dev_2"]);
        assert_eq!(names(b"Test-1\n"), vec!["Test-1"]);
        assert!(!valid("other;env"));
        assert!(!valid("-d"));
    }

    #[test]
    fn mount_local_disks_only() {
        let folder = format!("{}{}{}", "D", ":", r"\Мои дела\тест");
        assert_eq!(
            mounted(&format!(r"\\?\{folder}")).as_deref(),
            Some("/mnt/d/Мои дела/тест")
        );
        assert_eq!(mounted(&folder).as_deref(), Some("/mnt/d/Мои дела/тест"));
        assert!(mounted(r"\\server\share").is_none());
        assert!(mounted(&format!(r"{folder}\..\other")).is_none());
        assert!(mounted("D:relative").is_none());
    }
}
