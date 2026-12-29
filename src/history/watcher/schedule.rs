//! One daily timetable in the user's timezone. All persisted bounds are UTC.
use super::*;
use chrono::{Datelike, Timelike};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Schedule {
    pub start: String,
    pub end: String,
    pub interval: u32,
    pub days: i64,
    #[serde(default)]
    pub goal: String,
}
fn minute(s: &str) -> Option<u32> {
    let time = chrono::NaiveTime::parse_from_str(s, "%H:%M").ok()?;
    (time.format("%H:%M").to_string() == s).then(|| time.hour() * 60 + time.minute())
}
impl Schedule {
    pub fn validate(&self) -> Result<()> {
        if !matches!(self.interval, 5 | 10 | 15 | 30 | 60 | 120)
            || !matches!(self.days, 7 | 14 | 30)
            || !matches!((minute(&self.start), minute(&self.end)), (Some(a),Some(b)) if a<=b && (b-a)%self.interval==0)
            || self.goal.chars().count() > 240
            || self.goal.chars().any(char::is_control)
            || (!self.goal.is_empty()
                && (!crate::chat::changes::safe_patch(&self.goal) || self.goal.contains("://")))
        {
            return Err(invalid(
                "Проверьте часы сбора, интервал и цель без ссылок. Конец должен попадать в расписание.",
            ));
        }
        Ok(())
    }
    // Use local date and wall time so a repeated hour never starts a slot twice.
    fn slot(&self, at: DateTime<Utc>) -> Option<i64> {
        let t = crate::model::local_time(at);
        let (start, end) = (minute(&self.start)?, minute(&self.end)?);
        let m = t.hour() * 60 + t.minute();
        if m < start || m > end || self.interval == 0 {
            return None;
        }
        Some(
            i64::from(t.num_days_from_ce()) * 1440
                + i64::from(start + (m - start) / self.interval * self.interval),
        )
    }
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub(super) struct Progress {
    pub slot: i64,
    pub next: i64,
    pub latest: i64,
    pub live_pending: bool,
    pub backlog_pending: bool,
    pub from: i64,
    pub to: i64,
    pub current: Value,
    pub history: Value,
    pub last: Value,
    pub gaps: Vec<Value>,
    pub gap_count: usize,
    pub auto_at: i64,
}

impl Watch {
    pub(super) fn work(&self, at: DateTime<Utc>) -> Option<bool> {
        if !self.enabled || self.paused || at.timestamp() < self.progress.next {
            return None;
        }
        let Some(schedule) = &self.schedule else {
            return Some(false);
        };
        let slot = schedule.slot(at)?;
        let p = &self.progress;
        if p.slot < slot || p.live_pending {
            return Some(false);
        }
        (p.backlog_pending || p.from < p.to).then_some(true)
    }
    pub(super) fn record(
        &mut self,
        coverage: &incoming::Coverage,
        backlog: bool,
        now: i64,
        automatic: bool,
        partial: bool,
    ) {
        let Some(s) = &self.schedule else { return };
        let p = &mut self.progress;
        let at = DateTime::from_timestamp(now, 0).unwrap_or_default();
        if automatic {
            p.auto_at = now;
        }
        let pause = coverage.retry_after.min(i64::MAX as u64) as i64;
        p.next = Utc::now().timestamp().saturating_add(pause.max(5));
        if backlog {
            p.history = json!(coverage);
            p.backlog_pending = !coverage.done;
            if coverage.done {
                p.to = coverage.since;
            }
        } else {
            p.current = json!(coverage);
            p.live_pending = !coverage.done;
            if let Some(slot) = s.slot(at) {
                p.slot = slot;
            }
            if coverage.done {
                p.latest = coverage.started;
                if !partial && coverage.since <= self.cursor {
                    self.cursor = coverage.started;
                }
            }
        }
        if coverage.done && partial {
            p.gap_count += 1;
            p.gaps.push(
                json!({"since":coverage.since,"until":coverage.started,"reasons":coverage.gaps}),
            );
            if p.gaps.len() > 40 {
                p.gaps.remove(0);
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn config() -> Schedule {
        Schedule {
            start: "09:00".into(),
            end: "21:00".into(),
            interval: 30,
            days: 14,
            goal: String::new(),
        }
    }
    #[test]
    fn daily_slots_include_end_and_survive_restart() {
        let s = config();
        let day = chrono::NaiveDate::from_ymd_opt(2026, 11, 16)
            .unwrap()
            .and_hms_opt(12, 0, 0)
            .unwrap()
            .and_utc();
        let first = day
            - chrono::Duration::minutes(
                i64::from(crate::model::local_time(day).hour()) * 60
                    + i64::from(crate::model::local_time(day).minute()),
            );
        let moments = (0..1440)
            .map(|i| first + chrono::Duration::minutes(i))
            .collect::<Vec<_>>();
        let slots = moments
            .iter()
            .filter_map(|at| s.slot(*at))
            .collect::<HashSet<_>>();
        assert_eq!(slots.len(), 25);
        assert!(
            s.slot(moments[539]).is_none()
                && s.slot(moments[1260]).is_some()
                && s.slot(moments[1261]).is_none()
        );
        let mut cfg = Watch {
            enabled: true,
            schedule: Some(s),
            ..Default::default()
        };
        assert_eq!(cfg.work(moments[540]), Some(false));
        cfg.progress.slot = cfg.schedule.as_ref().unwrap().slot(moments[540]).unwrap();
        let cfg: Watch = serde_json::from_value(json!(cfg)).unwrap();
        assert_eq!(cfg.work(moments[569]), None);
        assert_eq!(cfg.work(moments[570]), Some(false));
    }
}
