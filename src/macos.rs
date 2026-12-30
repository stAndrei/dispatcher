//! The window holds an exclusive flock for its lifetime. Closing it (even
//! abruptly) releases the lock without having to stop a running CLI or wait
//! for a reply from the server. The journal has its own, longer-lived lock.
use crate::{App, history};
use axum::{
    Router,
    http::{HeaderMap, StatusCode},
    routing::post,
};
use std::{
    fs::{File, TryLockError},
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::Path,
    sync::Arc,
};
use tokio::time::{Duration, sleep};

const WINDOW: &str = "dispatcher.window";

// Use a separate descriptor for each probe. It must not release the shared
// lock which protects the final shutdown against a simultaneous reopen.
pub fn detached(dir: &Path) -> bool {
    match File::open(dir.join(WINDOW)) {
        Ok(file) => !matches!(file.try_lock_shared(), Err(TryLockError::WouldBlock)),
        Err(_) => true,
    }
}

pub fn attach(
    router: Router<App>,
    mut lock: &File,
    path: &Path,
    port: u16,
    desktop: bool,
) -> io::Result<(Router<App>, Option<Arc<File>>)> {
    let meta = path.symlink_metadata()?;
    if !meta.is_file() || meta.nlink() != 1 || meta.ino() != lock.metadata()?.ino() {
        return Err(io::Error::other("Проверьте файл блокировки журнала."));
    }
    lock.set_len(0)?;
    if !desktop {
        return Ok((router, None));
    }
    let window = File::open(path.with_file_name(WINDOW))?;
    let mut bytes = [0; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    // A stale port or a reused PID is insufficient. The client compares this
    // per-launch identity locally and never sends it to an unverified server.
    let identity = serde_json::json!({
        "app": "dispatcher", "pid": std::process::id(),
        "port": port,
        "instance": format!("{:032x}", u128::from_ne_bytes(bytes))
    });
    lock.write_all(identity.to_string().as_bytes())?;
    let router = router.route(
        "/api/desktop/identity",
        post(move |headers: HeaderMap| async move {
            if headers.contains_key("origin") {
                return Err(StatusCode::FORBIDDEN);
            }
            Ok(axum::Json(identity))
        }),
    );
    Ok((router, Some(Arc::new(window))))
}

pub async fn shutdown(app: App, window: Option<Arc<File>>) {
    let Some(window) = window else {
        return std::future::pending().await;
    };
    let mut was_open = true;
    loop {
        sleep(Duration::from_millis(300)).await;
        if window.try_lock_shared().is_err() {
            was_open = true;
            continue;
        }
        // Never delay a reopen to wait for a write. Either the window wins
        // the race or we retain the lock until the journal is available.
        if let Ok(_live) = app.live.try_lock()
            && let Ok(_demo) = app.demo.try_lock()
        {
            if was_open {
                history::batch::settings_changed(&app);
                was_open = false;
            }
            if app.chats.close_if_idle() {
                return;
            }
        }
        let _ = window.unlock();
    }
}
