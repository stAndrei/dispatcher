use chrono::{Days, FixedOffset, NaiveDate, Utc};
use serde::{Deserialize, Serialize};

pub(crate) fn local_time(at: chrono::DateTime<Utc>) -> chrono::DateTime<FixedOffset> {
    if let Some(zone) = std::env::var("DISPATCHER_TIMEZONE")
        .ok()
        .and_then(|name| name.parse::<chrono_tz::Tz>().ok())
    {
        at.with_timezone(&zone).fixed_offset()
    } else {
        at.with_timezone(&chrono::Local).fixed_offset()
    }
}

pub fn today() -> NaiveDate {
    local_time(Utc::now()).date_naive()
}

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Details {
    pub kind: String,
    pub manual_kind: bool,
    pub project: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub owner: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub follow_up: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub status_note: String,
    pub star: bool,
    pub snooze: String,
    pub clock: String,
    pub tier: u8,
    pub meeting: String,
    pub notes: String,
    pub checks: Vec<(String, bool)>,
    pub links: Vec<(String, String)>,
    pub fields: std::collections::BTreeMap<String, String>,
}
#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Task {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub mail_headers: Vec<crate::mail::RelatedHeader>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub mail_subject_partial: bool,
    // Only the chat connector and the explicit review action set this.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub chat_review: String,
    // Absent on older cards. Never infer provenance from the value alone.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub auto_due: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub auto_star: bool,
    pub project_id: String,
    pub code: String,
    pub details: Details,
    pub events: Vec<String>,
    pub edited: String,
    pub id: String,
    pub title: String,
    pub step: String,
    pub status: u8,
    pub due: String,
    pub author: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub author_display: String,
    pub tag: String,
    pub source: String,
    pub excerpt: String,
    pub thread: String,
    #[serde(skip_serializing_if = "crate::chat::selection::Harness::is_default")]
    pub thread_harness: crate::chat::selection::Harness,
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub reports: std::collections::BTreeMap<usize, crate::chat::workflow::Report>,
    pub messages: Vec<[String; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_index: Option<usize>,
}
#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq, Eq)]
#[serde(default)]
pub struct Meeting {
    pub id: String,
    pub title: String,
    pub start: String,
    pub end: String,
    pub organizer: String,
    pub notes: String,
    pub outcome: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub preparation: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub summary: String,
    pub briefing: String,
    pub report: String,
    pub hidden: bool,
}
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct Data {
    pub rev: u64,
    pub tasks: Vec<Task>,
    pub meetings: Vec<Meeting>,
    pub owner: String,
}
impl Task {
    pub fn record(&mut self, status: u8) {
        self.record_edit(status, None);
    }
    pub fn record_edit(&mut self, status: u8, details: Option<Details>) {
        let name = [
            "Мой ход",
            "В работе",
            "Жду других",
            "Готово",
            "Проверить",
            "Не моё",
            "Обещал",
            "Входящие",
        ][status as usize];
        let stamp = local_time(Utc::now());
        let mut changes = Vec::new();
        if self.status != status {
            changes.push(name.to_owned());
        }
        if let Some(info) = details {
            if info.clock != self.details.clock {
                self.auto_due = false;
            }
            if info.star != self.details.star {
                self.auto_star = false;
            }
            if self.details.owner != info.owner {
                changes.push(if info.owner.is_empty() {
                    "Исполнитель снят".into()
                } else {
                    format!("Исполнитель · {}", info.owner)
                });
            }
            if self.details.status_note != info.status_note && !info.status_note.is_empty() {
                changes.push(format!("1‑1 · {} · {}", info.owner, info.status_note));
            }
            if self.details.follow_up != info.follow_up && !info.follow_up.is_empty() {
                changes.push(format!("Спросить статус · {}", info.follow_up));
            }
            self.details = info;
        }
        if changes.is_empty() {
            changes.push("Карточка обновлена".into());
        }
        let what = changes.join(" / ");
        self.edited = stamp.to_rfc3339();
        self.events
            .push(format!("{} · {what}", stamp.format("%d.%m %H:%M")));
        if self.status != status {
            self.details.snooze.clear()
        }
        self.status = status;
    }
}
impl Data {
    // Former mail cards reserve their numbers. Never point a saved task number
    // or an agent's explicit instruction at a different card after grouping.
    pub fn numbered(&self) -> impl DoubleEndedIterator<Item = (usize, &Task)> + Clone {
        let reserved: std::collections::HashSet<_> = self
            .tasks
            .iter()
            .flat_map(|t| t.mail_headers.iter().filter_map(|h| h.no))
            .collect();
        let mut n = self.tasks.len() + reserved.len();
        let mut numbers = Vec::with_capacity(self.tasks.len());
        for t in &self.tasks {
            while n > 0 && reserved.contains(&n) {
                n -= 1;
            }
            numbers.push((n, t));
            n -= 1;
        }
        numbers.into_iter()
    }

    pub fn task(&mut self, id: &str) -> Result<&mut Task, &'static str> {
        self.tasks
            .iter_mut()
            .find(|t| t.id == id)
            .ok_or("Дело не найдено")
    }

    pub fn demo(day: NaiveDate) -> Self {
        let mut data = Self {
            owner: "demo".into(),
            ..Default::default()
        };
        for (i, (title, step, tag)) in [
            (
                "Подготовить прототип",
                "Сравнить два варианта главного экрана",
                "Сайт",
            ),
            (
                "Собрать обратную связь",
                "Сгруппировать замечания по темам",
                "Сайт",
            ),
            (
                "Написать план выпуска",
                "Определить критерии готовности",
                "Релиз",
            ),
        ]
        .into_iter()
        .enumerate()
        {
            data.tasks.push(Task {
                id: format!("demo-{}", i + 1),
                title: title.into(),
                step: step.into(),
                tag: tag.into(),
                author: "Я".into(),
                due: (day + Days::new(i as u64)).to_string(),
                ..Default::default()
            });
        }
        data
    }
}
