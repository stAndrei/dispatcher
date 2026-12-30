//! Mail IDs identify individual headers. A pending subject is one inbox item.
//! Neither a chat permalink nor a manually entered title is a mail thread.
use crate::{
    App, Data, Result, Task,
    mail::{self, RelatedHeader},
    model::Details,
    platform,
};
use rusqlite::params;
use std::{
    collections::{HashMap, HashSet},
    io,
};

fn topic(t: &Task) -> Option<String> {
    if t.status != 7
        || t.tag != "Почта"
        || !t.id.starts_with("mail-")
        || !t.source.is_empty()
        || !t.code.is_empty()
        || !t.project_id.is_empty()
        || !t.due.is_empty()
        || !t.thread.is_empty()
        || !t.thread_harness.is_default()
        || t.author.trim().is_empty()
        || t.mail_subject_partial
        || !t.messages.is_empty()
        || !t.reports.is_empty()
        || t.review_index.is_some()
        || !t.author_display.is_empty()
        || !t.chat_review.is_empty()
        || t.auto_due
        || t.auto_star
        || !t.excerpt.starts_with("Получено ")
        || t.title.chars().count() >= 160
        || t.details
            != (Details {
                star: t.details.star,
                ..Default::default()
            })
    {
        return None;
    }
    let text = t
        .title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    let mut key = text.as_str();
    while let Some(rest) = key.strip_prefix("re:") {
        key = rest.trim_start();
    }
    (!key.is_empty() && key != "письмо без доступной темы").then(|| key.to_owned())
}

fn untouched(t: &Task) -> bool {
    t.events.is_empty() && t.step == mail::STEP
}

fn attach(parent: &mut Task, t: Task, no: Option<usize>) {
    // A new urgent header can promote an unedited inbox item, never override
    // a manual decision. Keep the original time, sender and title of each mail.
    if untouched(parent) {
        parent.details.star |= t.details.star;
    }
    parent.mail_headers.push(RelatedHeader {
        id: t.id,
        title: t.title,
        author: t.author,
        edited: t.edited,
        excerpt: t.excerpt,
        star: t.details.star,
        no,
    });
}

// Called after ID checks, under the same live lock as the commit. Only incoming
// headers are consumed. No existing card is removed during a normal import.
pub(super) fn group_import(app: &App, next: &mut Data, tasks: &mut Vec<Task>) -> Result<()> {
    let protected = super::triage::protected(app, next, None)?;
    let mut targets = HashMap::new();
    for (index, t) in next.tasks.iter().enumerate() {
        if !protected.contains(&t.id)
            && untouched(t)
            && let Some(key) = topic(t)
        {
            targets.entry(key).or_insert(index);
        }
    }
    let mut fresh = HashMap::<String, usize>::new();
    for t in std::mem::take(tasks) {
        if let Some(key) = topic(&t) {
            if let Some(&index) = targets.get(&key) {
                attach(&mut next.tasks[index], t, None);
                continue;
            }
            if let Some(&index) = fresh.get(&key) {
                attach(&mut tasks[index], t, None);
                continue;
            }
            fresh.insert(key, tasks.len());
        }
        tasks.push(t);
    }
    Ok(())
}

#[derive(Default)]
struct Changes {
    removed: Vec<String>,
    updated: HashSet<String>,
}

fn consolidate(data: &mut Data, protected: &HashSet<String>) -> Changes {
    let mut groups = HashMap::<String, Vec<(usize, usize)>>::new();
    for (i, (no, t)) in data.numbered().enumerate() {
        if !protected.contains(&t.id)
            && let Some(key) = topic(t)
        {
            groups.entry(key).or_default().push((i, no));
        }
    }
    let mut changes = Changes::default();
    for rows in groups.values().filter(|group| group.len() > 1) {
        // Never discard a custom step, an event or another group. With two
        // independent changes the intended destination cannot be inferred.
        let mut edited = rows.iter().filter(|(i, _)| {
            let t = &data.tasks[*i];
            !untouched(t) || !t.mail_headers.is_empty()
        });
        let &(keep, _) = edited.next().unwrap_or(&rows[0]);
        if edited.next().is_some() {
            continue;
        }
        changes.updated.insert(data.tasks[keep].id.clone());
        for &(i, no) in rows {
            if i != keep {
                let other = std::mem::take(&mut data.tasks[i]);
                changes.removed.push(other.id.clone());
                attach(&mut data.tasks[keep], other, Some(no));
            }
        }
    }
    if !changes.removed.is_empty() {
        data.tasks.retain(|t| !t.id.is_empty());
    }
    changes
}

// At launch we hold the exclusive journal lock and have not started workers.
// A backup precedes any changes. Move only untouched rows, in one transaction.
pub(crate) async fn upgrade(app: &App) -> io::Result<()> {
    let mut live = app.live.lock().await;
    if app.agent.read_only()
        || app.db.with(|db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM preferences WHERE name='mail-topics-v1')",
                [],
                |r| r.get::<_, bool>(0),
            )
        })?
    {
        return Ok(());
    }
    const MARK: &str = "INSERT INTO preferences(name,body) VALUES('mail-topics-v1','true')";
    if !live.tasks.iter().any(|t| t.id.starts_with("mail-")) {
        app.db.with(|db| db.execute(MARK, []))?;
        return Ok(());
    }
    let protected =
        super::triage::protected(app, &live, None).map_err(|(_, msg)| io::Error::other(msg))?;
    let mut next = live.clone();
    let changes = consolidate(&mut next, &protected);
    if changes.removed.is_empty() {
        app.db.with(|db| db.execute(MARK, []))?;
        return Ok(());
    }
    let name = format!(
        "before-mail-{}-{}.sqlite3",
        live.rev,
        chrono::Utc::now().timestamp_micros()
    );
    let backup = app.dir.join(name);
    platform::private_file()
        .write(true)
        .create_new(true)
        .open(&backup)?;
    app.db
        .with(|db| db.execute("VACUUM INTO ?", [backup.to_string_lossy().as_ref()]))?;
    next.rev += 1;
    app.db.with(|db| {
        let tx = db.unchecked_transaction()?;
        let updated = tx.execute(
            "UPDATE journals SET rev=? WHERE mode='live' AND rev=? AND owner=?",
            params![next.rev, live.rev, live.owner],
        )?;
        if updated != 1 {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        for id in &changes.removed {
            let deleted = tx.execute(
                "DELETE FROM tasks WHERE mode='live' AND id=?1 AND NOT EXISTS
                (SELECT 1 FROM messages WHERE mode='live' AND task_id=?1)",
                [id],
            )?;
            if deleted != 1 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
        }
        // Compact physical positions without rewriting unrelated bodies,
        // invalidating approvals or changing the numbers shown to the user.
        for (i, t) in next.tasks.iter().rev().enumerate() {
            tx.prepare_cached(
                "UPDATE tasks SET position=?1 WHERE mode='live' AND id=?2 AND position<>?1",
            )?.execute(params![-(i as i64), t.id])?;
            if changes.updated.contains(&t.id) {
                let headers = serde_json::to_string(&t.mail_headers)
                    .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
                let updated = tx.execute(
                    "UPDATE tasks SET body=json_set(body,'$.mail_headers',json(?1),'$.details.star',json(?2))
                     WHERE mode='live' AND id=?3",
                    params![headers, t.details.star.to_string(), t.id],
                )?;
                if updated != 1 {
                    return Err(rusqlite::Error::QueryReturnedNoRows);
                }
            }
        }
        tx.execute(MARK, [])?;
        tx.commit()
    })?;
    *live = next;
    Ok(())
}
