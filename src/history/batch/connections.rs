//! Local configuration is distinct from a successful, explicit read. Never
//! expose private profile paths, server names or raw MCP errors in diagnostics.
use super::*;
use std::hash::{DefaultHasher, Hash, Hasher};

const BUSY: Error = (
    StatusCode::TOO_MANY_REQUESTS,
    "Дождитесь завершения чтения переписки.",
);

#[derive(Default)]
pub(super) struct Connections {
    checking: tokio::sync::Mutex<()>,
    recent: Mutex<HashMap<Source, Observation>>,
}

struct Observation {
    version: u64,
    fingerprint: Option<u64>,
    checked: Instant,
    error: Option<&'static str>,
}

impl Source {
    pub(super) fn label(self) -> String {
        match self {
            Self::Chat => incoming::label().unwrap_or_else(|| "Переписка".into()),
            Self::Tracker => crate::sources::tracker_label().unwrap_or_else(|| "Трекер".into()),
            Self::Mail => "Почта".into(),
            Self::Calendar => "Календарь".into(),
        }
    }

    pub(super) fn fingerprint(self) -> Option<u64> {
        let file = match self {
            Self::Chat => "history.json",
            Self::Mail => "mail.json",
            Self::Tracker => "tracker.json",
            Self::Calendar => "calendar.json",
        };
        let path = std::env::home_dir()?.join(".config/dispatcher").join(file);
        let meta = path.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > 8192 {
            return None;
        }
        let mut hash = DefaultHasher::new();
        std::fs::read(path).ok()?.hash(&mut hash);
        Some(hash.finish())
    }

    pub(super) fn configured(self) -> bool {
        match self {
            Self::Chat => incoming::label().is_some(),
            Self::Mail => mail::configured(),
            Self::Calendar => calendar::configured(),
            Self::Tracker => tracker::configured(),
        }
    }
    async fn probe(self, app: &App) -> Result<()> {
        match self {
            Self::Chat => {
                let _read = app.history.loading.try_lock().map_err(|_| BUSY)?;
                // The worker releases its read lock during a rate-limit pause.
                if reading_chat(app, &*app.live.lock().await) {
                    return Err(BUSY);
                }
                incoming::check(app).await.map(|_| ())
            }
            Self::Calendar => {
                let profile = {
                    let current = app.live.lock().await;
                    calendar::authorize(app, &current)?
                };
                profile.check().await
            }
            Self::Tracker => tracker::check().await,
            Self::Mail => mail::check().await,
        }
    }
}

impl Connections {
    fn list(&self, version: u64) -> Value {
        let recent = self.recent.lock().unwrap();
        json!(
            ALL.iter()
                .map(|&key| {
                    let configured = key.configured();
                    let mut item = json!({"key":key,"configured":configured,"label":key.label(),
                "mode":if key==Source::Mail&&mail::mailbox(){"mailbox"}else{"mcp"}});
                    if configured
                        && let Some(check) = recent.get(&key)
                        && check.version == version
                        && check.checked.elapsed() < Duration::from_secs(300)
                        && check.fingerprint == key.fingerprint()
                    {
                        if check.error == Some(incoming::RATE) {
                            item["paused"] = json!(true);
                        } else {
                            item["connected"] = json!(check.error.is_none());
                        }
                        if let Some(error) = check.error {
                            item["message"] = json!(error);
                        }
                    }
                    item
                })
                .collect::<Vec<_>>()
        )
    }

    pub(super) async fn check(
        &self,
        app: &App,
        request: &Request,
        sources: &[Source],
    ) -> Result<Value> {
        let _guard = self
            .checking
            .try_lock()
            .map_err(|_| (StatusCode::TOO_MANY_REQUESTS, "Уже проверяем подключения."))?;
        let check = |source: Source| async move {
            if !sources.contains(&source) || !source.configured() {
                return;
            }
            let fingerprint = source.fingerprint();
            let result = tokio::time::timeout(Duration::from_secs(65), source.probe(app)).await;
            let error = match result {
                Ok(Ok(())) => None,
                // A skipped probe says nothing about the connection. Keep
                // the previous observation, if any, without extending its TTL.
                Ok(Err(BUSY)) => return,
                Ok(Err((_, error))) => Some(error),
                Err(_) => Some("Проверка заняла слишком много времени. Повторите позже."),
            };
            self.recent.lock().unwrap().insert(
                source,
                Observation {
                    version: request.agent_version,
                    fingerprint,
                    checked: Instant::now(),
                    error,
                },
            );
        };
        tokio::join!(
            check(Source::Chat),
            check(Source::Mail),
            check(Source::Tracker),
            check(Source::Calendar)
        );
        drop(request.current(app).await?);
        Ok(json!({"sources":self.list(request.agent_version)}))
    }
}

pub(super) fn describe(app: &App) -> Value {
    app.history
        .batch
        .connections
        .list(app.agent.settings().version)
}
