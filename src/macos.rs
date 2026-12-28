//! Only the desktop app with access to this journal can request a clean shutdown.
use crate::{App, Result};
use axum::{
    Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::post,
};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::unix::fs::MetadataExt,
    path::Path,
    sync::Arc,
};
use tokio::{
    sync::Notify,
    time::{Duration, Instant, timeout_at},
};

pub fn attach(
    router: Router<App>,
    mut lock: &File,
    path: &Path,
) -> io::Result<(Router<App>, impl Future<Output = ()> + 'static)> {
    // Rotate the instance identifier under the exclusive journal lock. Never
    // expose it in the web UI, even to another tab on the same port.
    let meta = path.symlink_metadata()?;
    if !meta.is_file() || meta.nlink() != 1 || meta.ino() != lock.metadata()?.ino() {
        return Err(io::Error::other("Проверьте файл блокировки журнала."));
    }
    let mut bytes = [0; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    let instance = format!("{:032x}", u128::from_ne_bytes(bytes));
    lock.set_len(0)?;
    lock.write_all(instance.as_bytes())?;

    let stop = Arc::new(Notify::new());
    let shutdown = stop.clone().notified_owned();
    let router = router.route(
        "/api/desktop/shutdown",
        post(
            move |State(app): State<App>, headers: HeaderMap| async move {
                if headers.contains_key("origin")
                    || headers
                        .get("x-dispatcher-instance")
                        .is_none_or(|v| v != instance.as_str())
                {
                    return Err((StatusCode::FORBIDDEN, "Сервер запущен другим экземпляром."));
                }
                close(&app, Instant::now() + Duration::from_secs(1)).await?;
                stop.notify_one();
                Ok(StatusCode::NO_CONTENT)
            },
        ),
    );
    Ok((router, shutdown))
}

async fn close(app: &App, deadline: Instant) -> Result<()> {
    // A refresh also holds the journal lock. Give short reads time to finish
    // within the desktop client's 4 s timeout.
    let busy = |message| (StatusCode::CONFLICT, message);
    let journal = busy("Диспетчер обновляет журнал. Повторите выход через несколько секунд.");
    let _live = timeout_at(deadline, app.live.lock())
        .await
        .map_err(|_| journal)?;
    let _demo = timeout_at(deadline, app.demo.lock())
        .await
        .map_err(|_| journal)?;
    if app.chats.close_if_idle() {
        Ok(())
    } else {
        Err(busy(
            "Есть активное поручение. Дождитесь ответа или остановите запрос.",
        ))
    }
}
