//! Manual, metadata-only check. Never execute an asset or accept a URL
//! specified by a caller, release body or redirect.
use serde_json::{Value, json};

fn number(s: &str) -> Option<[u32; 3]> {
    let mut elements = s.split('.');
    let mut result = [0; 3];
    for item in &mut result {
        let part = elements.next()?;
        *item = part.parse().ok()?;
        if item.to_string() != part {
            return None;
        }
    }
    elements.next().is_none().then_some(result)
}

fn release(bytes: &[u8], current: &str) -> Option<Value> {
    let release: Value = serde_json::from_slice(bytes).ok()?;
    if release["draft"] != false || release["prerelease"] != false {
        return None;
    }
    let tag = release["tag_name"].as_str()?.strip_prefix('v')?;
    let newer = number(tag)? > number(current)?;
    let assets = release["assets"].as_array()?;
    let mut files = Vec::new();
    for suffix in ["-Setup.exe", ".zip"] {
        let filename = format!("Dispatcher-{tag}-windows-x64{suffix}");
        let valid = |name: &str| {
            assets.iter().find(|item| {
                item["name"] == name
                    && item["state"] == "uploaded"
                    && item["size"]
                        .as_u64()
                        .is_some_and(|n| (1..=128 * 1024 * 1024).contains(&n))
                    && item["browser_download_url"]
                        == format!(
                            "https://github.com/stAndrei/dispatcher/releases/download/v{tag}/{name}"
                        )
            })
        };
        if let Some(item) = valid(&filename) {
            let digest = item["digest"]
                .as_str()
                .and_then(|s| s.strip_prefix("sha256:"))
                .filter(|s| s.len() == 64 && s.bytes().all(|v| v.is_ascii_hexdigit()));
            let checksum = valid(&format!("{filename}.sha256")).is_some();
            if digest.is_some() || checksum {
                files.push(json!({"name":filename,"digest":digest,"checksum":checksum}));
            }
        }
    }
    Some(json!({"current":current,"latest":tag,"newer":newer,"files":files}))
}

#[cfg(windows)]
pub(super) async fn check() -> crate::Result<axum::Json<Value>> {
    use crate::{platform, upstream};
    let _slot = super::PROBES
        .try_acquire()
        .map_err(|_| upstream("Дождитесь завершения проверки."))?;
    let failed =
        || upstream("Проверка GitHub недоступна. Проверьте сеть и наличие системного curl.exe.");
    let system = std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(failed)?;
    let mut cmd = platform::command(&system.join("System32/curl.exe"));
    cmd.args([
        "--disable",
        "--silent",
        "--fail",
        "--proto",
        "=https",
        "--max-time",
        "8",
        "--max-filesize",
        "2097152",
        "--header",
        "Accept: application/vnd.github+json",
        "--user-agent",
        "Dispatcher",
        "https://api.github.com/repos/stAndrei/dispatcher/releases/latest",
    ]);
    let bytes = super::capture(cmd).await.map_err(|_| failed())?;
    release(&bytes, env!("CARGO_PKG_VERSION"))
        .map(axum::Json)
        .ok_or_else(|| upstream("GitHub вернул неизвестный формат выпуска."))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn example() -> Value {
        let tag = "v1.10.2";
        let file = format!("Dispatcher-{}-windows-x64.zip", &tag[1..]);
        json!({"tag_name":tag,"draft":false,"prerelease":false,
               "assets":[{"name":file,"state":"uploaded","size":12,
                          "digest":format!("sha256:{}","a".repeat(64)),
                          "browser_download_url":format!("https://github.com/stAndrei/dispatcher/releases/download/{tag}/{file}")}]})
    }

    #[test]
    fn compare_stable_versions_and_verify_asset_origin() {
        let mut data = example();
        let read = |value: &Value| release(&serde_json::to_vec(value).unwrap(), "1.9.10").unwrap();
        assert_eq!(read(&data)["newer"], true);
        assert_eq!(read(&data)["files"].as_array().unwrap().len(), 1);
        data["assets"][0]["browser_download_url"] = json!("https://localhost/other");
        assert_eq!(read(&data)["files"], json!([]));
        assert!(number("01.0.1").is_none());
        assert!(number("3.1.0-rc").is_none());
        assert!(number("3.1.0.4096").is_none());
    }

    #[test]
    fn no_unverified_packages_or_previews() {
        let mut data = example();
        data["assets"][0]["digest"] = json!("other");
        let read = |value: &Value| release(&serde_json::to_vec(value).unwrap(), "2.0.0");
        assert_eq!(read(&data).unwrap()["files"], json!([]));
        assert_eq!(read(&data).unwrap()["newer"], false);
        data["prerelease"] = json!(true);
        assert!(read(&data).is_none());
    }
}
