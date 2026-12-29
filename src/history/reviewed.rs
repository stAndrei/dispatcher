//! Imported exclusions are passive. Never set incoming-uid from an archive.
//! A connector must identify itself before its own exclusions can be applied.
use super::*;
use rusqlite::OptionalExtension;
use std::collections::BTreeSet;

pub(super) type Posts = BTreeSet<String>;
const ERROR: &str = "Не удалось прочитать или сохранить отметки разобранных сообщений.";

fn key(uid: &str) -> String {
    format!("reviewed-posts:{uid}")
}

pub(super) fn stored(app: &App, uid: &str) -> Result<Posts> {
    let body: Option<String> = app
        .db
        .with(|db| {
            db.query_row(
                "SELECT body FROM preferences WHERE name=?",
                [key(uid)],
                |r| r.get(0),
            )
            .optional()
        })
        .map_err(|_| upstream(ERROR))?;
    body.map(|body| serde_json::from_str(&body))
        .transpose()
        .map(|items| items.unwrap_or_default())
        .map_err(|_| upstream(ERROR))
}

pub(super) fn normalize(items: &mut Archive) {
    let raw = std::mem::take(&mut items.reviewed_posts);
    if raw.is_empty()
        || !(1..=80).contains(&items.owner.len())
        || !items
            .owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        || !crate::chat::changes::safe_patch(&items.owner)
    {
        return;
    }
    for key in raw {
        let Some(id) = key
            .strip_prefix("cz-")
            .or_else(|| key.strip_prefix("post-"))
        else {
            continue;
        };
        // The old service has fixed-length alphanumeric post IDs. Never
        // preserve arbitrary text, URLs or query strings from the exclusion list.
        if id.len() == 26 && id.bytes().all(|c| c.is_ascii_alphanumeric()) {
            items.reviewed_posts.insert(format!("post-{id}"));
        }
    }
}

pub(super) fn stage(app: &App, items: &mut Archive) -> Result<usize> {
    if items.reviewed_posts.is_empty() {
        return Ok(0);
    }
    if incoming::binding(app)?.is_some_and(|uid| uid != items.owner) {
        items.reviewed_posts.clear();
        return Ok(0);
    }
    let mut known = stored(app, &items.owner)?;
    let before = known.len();
    known.append(&mut items.reviewed_posts);
    let added = known.len() - before;
    if added > 0 {
        items.reviewed_posts = known;
    }
    Ok(added)
}

pub(super) fn filter(app: &App, uid: &str, tasks: &mut Vec<Task>) -> Result<usize> {
    let ids = stored(app, uid)?;
    let initial = tasks.len();
    tasks.retain(|t| !ids.contains(incoming::post_key(&t.id)));
    Ok(initial - tasks.len())
}

pub(super) fn commit(
    app: &App,
    live: &mut Data,
    mut next: Data,
    uid: &str,
    ids: &Posts,
) -> Result<()> {
    let body = serde_json::to_string(ids).map_err(|_| upstream(ERROR))?;
    next.rev += 1;
    app.db
        .with(|db| {
            let tx = db.unchecked_transaction()?;
            crate::storage::Store::persist_cards(&tx, "live", live, &next)
                .map_err(|_| rusqlite::Error::InvalidQuery)?;
            tx.execute(
                "INSERT INTO preferences(name,body) VALUES(?,?)
            ON CONFLICT(name) DO UPDATE SET body=excluded.body",
                [key(uid), body],
            )?;
            tx.commit()
        })
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, ERROR))?;
    crate::retro::changes(&app.db, live, &next);
    *live = next;
    Ok(())
}
