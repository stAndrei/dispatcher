//! One SQLite transaction per validated page. Never keep the journal lock
//! across MCP calls. Stop, logout and expiry invalidate outstanding pages.
use super::*;

struct Reader {
    app: App,
    id: String,
    key: Source,
}

impl Reader {
    fn progress(&self, update: impl FnOnce(&mut Row)) {
        let mut slot = self.app.history.batch.job.lock().unwrap();
        if let Some(job) = slot.as_mut().filter(|j| j.id == self.id && j.direct)
            && let Some(row) = job
                .rows
                .iter_mut()
                .find(|r| r.key == self.key && r.running())
        {
            job.expires = Instant::now() + TTL;
            update(row);
        }
    }

    async fn page(&self, mut payload: Payload) -> Result<()> {
        let app = &self.app;
        payload.sort(app, true).await?;
        let mut live = app.live.lock().await;
        app.refresh("live", &mut live)?;
        let mut slot = app.history.batch.job.lock().unwrap();
        let job = get(&mut slot, app, &live, &self.id, Some(1))?;
        let row = job
            .rows
            .iter_mut()
            .find(|r| r.key == self.key && r.running())
            .ok_or(STALE)?;
        if !job.direct || row.profile != self.key.fingerprint() {
            return Err(STALE);
        }
        let account = match &payload {
            Payload::Chat(b) => Some(b.uid.as_str()),
            Payload::Calendar(b) => Some(b.account()),
            _ => None,
        }
        .map(str::to_owned);
        if let (Some(old), Some(uid)) = (&job.account, &account)
            && old != uid
        {
            return Err((StatusCode::CONFLICT, incoming::CHANGED));
        }
        // Use the same duplicate, reviewed-message and owner rules as a
        // preview. The page never comes from a request body.
        let mut page = Row::new(self.key);
        page.profile = row.profile;
        page.data = Some(payload);
        let selected = page.select(app, &live, job.account.as_deref())?;
        let review = selected
            .tasks
            .iter()
            .filter(|t| t.chat_review == "review")
            .count();
        let count = selected.tasks.len() + selected.meetings.len();
        if count > 0 {
            let mut next = live.clone();
            let mut tasks = selected.tasks.into_iter().cloned().collect();
            if self.key == Source::Mail {
                super::super::mail_topics::group_import(app, &mut next, &mut tasks)?;
            }
            next.tasks.splice(0..0, tasks);
            next.meetings.extend(selected.meetings.into_iter().cloned());
            match &page.data {
                Some(Payload::Chat(b)) => commit_incoming(app, &mut live, next, &b.uid)?,
                _ => commit(app, "live", &mut live, next)?,
            }
            if job.account.is_none() {
                job.account = account;
            }
        }
        row.review += review;
        row.saved += count - review;
        row.skipped += selected.existing;
        job.expires = Instant::now() + TTL;
        Ok(())
    }

    fn waiting(&self, until: Option<Instant>) {
        self.progress(|row| {
            row.state = if until.is_some() {
                "waiting"
            } else {
                "loading"
            };
            row.retry_at = until;
        });
    }

    async fn read(&self, days: u8) -> Result<bool> {
        let app = &self.app;
        match self.key {
            Source::Chat => {
                let _read = app.history.loading.lock().await;
                let expected = incoming::binding(app)?;
                incoming::history_pages(
                    days,
                    expected.as_deref(),
                    |page| self.page(Payload::Chat(Box::new(page))),
                    |until| self.waiting(until),
                    app.agent.settings().sort_inbox,
                )
                .await
            }
            Source::Mail => mail::history_pages(days, |page| self.page(Payload::Mail(page))).await,
            Source::Tracker => {
                tracker::history_pages(days, |page| self.page(Payload::Tracker(Arc::new(page))))
                    .await
            }
            Source::Calendar => {
                let profile = {
                    let current = app.live.lock().await;
                    calendar::authorize(app, &current)?
                };
                profile
                    .history_pages(
                        days,
                        |page| self.page(Payload::Calendar(page)),
                        |until| self.waiting(until),
                    )
                    .await
            }
        }
    }
}

pub(super) async fn run(app: App, id: String, key: Source, days: u8) {
    let reader = Reader { app, id, key };
    let minutes = if key == Source::Chat { 60 } else { 15 };
    let result = tokio::time::timeout(Duration::from_secs(minutes * 60), reader.read(days))
        .await
        .unwrap_or_else(|_| {
            Err(upstream(
                "Время ожидания истекло. Уже добавленные записи сохранены.",
            ))
        });
    reader.progress(|row| {
        row.retry_at = None;
        row.state = match result {
            Ok(false) => "ready",
            Ok(true) => "partial",
            Err((_, message)) => {
                row.message = Some(message);
                if row.saved + row.review > 0 {
                    "partial"
                } else {
                    "error"
                }
            }
        };
    });
}
