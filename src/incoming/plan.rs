//! Suggestions for new inbox cards only. Never change ownership or take a task into work.
use super::Task;
use chrono::{DateTime, Datelike, Days, FixedOffset, NaiveDate, NaiveTime};

pub(super) fn suggest(
    task: &mut Task,
    source: &str,
    created: DateTime<FixedOffset>,
    today: NaiveDate,
) {
    let sent = crate::model::local_time(created.to_utc()).date_naive();
    suggest_on(task, source, sent, today);
    // A later promise can add a deadline to the original request while
    // preserving the star already inferred from that request.
    task.auto_due = !task.due.is_empty();
    task.auto_star |= task.details.star;
}

fn suggest_on(task: &mut Task, source: &str, sent: NaiveDate, today: NaiveDate) {
    let text = super::intent::prose(source);
    let tokens: Vec<_> = text
        .split_whitespace()
        .map(|s| {
            (
                s.trim_matches(|c: char| !(c.is_alphanumeric() || c == '@')),
                s,
            )
        })
        .filter(|(word, _)| !word.is_empty())
        .collect();
    let words: Vec<_> = tokens.iter().map(|(word, _)| *word).collect();
    task.details.star = words.iter().enumerate().any(|(i, word)| {
        matches!(
            *word,
            "важно"
                | "важный"
                | "важная"
                | "срочно"
                | "срочный"
                | "срочная"
                | "критично"
                | "блокер"
                | "asap"
        ) && !tokens[i].1.contains('?')
            && !words[..i].ends_with(&["не"])
            && !matches!(words.get(i + 1), Some(&"не" | &"снят" | &"ли"))
            && !words[i.saturating_sub(4)..i]
                .iter()
                .any(|w| matches!(*w, "насколько" | "сколь" | "как"))
    });
    // An action in one sentence does not make the date of a meeting in
    // another sentence its deadline. Only explicit deadline markers can
    // stand on their own. Do not guess between two different suggestions.
    let mut candidate = None;
    for sentence in text.split(['\n', '!', '?', ';']) {
        let words: Vec<_> = sentence
            .split_whitespace()
            .map(|w| w.trim_matches(|c: char| !(c.is_alphanumeric() || c == '@')))
            .filter(|w| !w.is_empty())
            .collect();
        if let Some(date) = deadline(&words, sent) {
            if candidate.as_ref().is_some_and(|old| old != &date) {
                return;
            }
            candidate = Some(date);
        }
    }
    if let Some((due, clock)) = candidate {
        task.due = due.to_string();
        task.details.clock = clock;
        task.details.star |= due <= today;
    }
}

fn request_word(word: &str) -> bool {
    super::intent::promise_word(word)
        || matches!(
            word,
            "прошу"
                | "нужно"
                | "нужен"
                | "нужна"
                | "надо"
                | "можешь"
                | "можете"
                | "жду"
        )
        || matches!(
            word.strip_suffix("те").unwrap_or(word),
            "пришли"
                | "ответь"
                | "проверь"
                | "сделай"
                | "согласуй"
                | "подготовь"
                | "отправь"
                | "дай"
                | "скинь"
                | "подтверди"
                | "посмотри"
                | "напиши"
                | "добавь"
                | "заполни"
                | "обнови"
                | "подпиши"
        )
}

fn deadline(words: &[&str], sent: NaiveDate) -> Option<(NaiveDate, String)> {
    let mut request = false;
    for (i, w) in words.iter().enumerate() {
        if request_word(w) {
            if words[..i].ends_with(&["не"]) {
                return None;
            }
            request = true;
        }
    }
    let mut found = None;
    let mut tail = &words[..0];
    for (i, word) in words.iter().enumerate() {
        let before = &words[..i];
        let after = &words[i + 1..];
        let by = matches!(before.last(), Some(&"до" | &"к" | &"ко"));
        let marker = matches!(
            before,
            [.., "дедлайн" | "срок"]
                | [
                    ..,
                    "дедлайн" | "срок" | "отчёт" | "отчет" | "ответ",
                    "до" | "к" | "ко"
                ]
                | [.., "не", "позднее" | "позже"]
        );
        let relative = matches!(*word, "сегодня" | "завтра" | "послезавтра");
        let (due, rest) = match *word {
            "сегодня" => (sent, after),
            "завтра" => (sent.succ_opt()?, after),
            "послезавтра" => (sent.checked_add_days(Days::new(2))?, after),
            "конца" | "концу" if by && after.starts_with(&["дня"]) => {
                (sent, &after[1..])
            }
            "конца" | "концу" if by && after.starts_with(&["рабочего", "дня"]) => {
                (sent, &after[2..])
            }
            _ => {
                let Some(date) = calendar_date(word, after, sent) else {
                    continue;
                };
                date
            }
        };
        // Do not infer a deadline from a report date, a negation, or multiple dates.
        if found.is_some_and(|date| date != due)
            || matches!(before.last(), Some(&"не" | &"после" | &"с" | &"за" | &"от"))
            || before.ends_with(&["не", "до"])
            || !(marker || request && (by || relative))
            || !(1900..=2200).contains(&due.year())
        {
            return None;
        }
        found = Some(due);
        tail = rest;
    }
    Some((found?, deadline_time(words, tail).unwrap_or_default()))
}

// Time is optional. Reject competing times and explicit foreign time zones.
fn deadline_time(words: &[&str], after_date: &[&str]) -> Option<String> {
    let mut times = words.iter().enumerate().filter_map(|(i, w)| {
        NaiveTime::parse_from_str(w, "%H:%M")
            .ok()
            .map(|time| (i, time))
    });
    let (i, time) = times.next()?;
    if times.next().is_some()
        || words
            .iter()
            .any(|w| w.starts_with("utc") || w.starts_with("gmt"))
    {
        return None;
    }
    (matches!(&words[..i], [.., "к" | "до"])
        || matches!(after_date, ["в", t, ..] | [t, ..] if *t == words[i]))
    .then(|| time.format("%H:%M").to_string())
}

fn calendar_date<'a>(
    word: &str,
    after: &'a [&str],
    sent: NaiveDate,
) -> Option<(NaiveDate, &'a [&'a str])> {
    if !word.starts_with(|c: char| c.is_ascii_digit()) {
        let weekday = match word {
            "понедельнику" | "понедельника" => 0,
            "вторнику" | "вторника" => 1,
            "среде" | "среды" => 2,
            "четвергу" | "четверга" => 3,
            "пятнице" | "пятницы" => 4,
            "субботе" | "субботы" => 5,
            "воскресенью" | "воскресенья" => 6,
            _ => return None,
        };
        let days = (weekday + 7 - sent.weekday().num_days_from_monday()) % 7;
        if days == 0 {
            return None; // This week or next week?
        }
        return Some((sent.checked_add_days(Days::new(days.into()))?, after));
    }
    if word.contains('-') || word.matches('.').count() == 2 {
        let date = NaiveDate::parse_from_str(word, "%Y-%m-%d")
            .or_else(|_| NaiveDate::parse_from_str(word, "%d.%m.%Y"))
            .ok()?;
        return Some((date, after));
    }
    const MONTHS: [&str; 12] = [
        "января",
        "февраля",
        "марта",
        "апреля",
        "мая",
        "июня",
        "июля",
        "августа",
        "сентября",
        "октября",
        "ноября",
        "декабря",
    ];
    let (day, month, rest) = if let Some((d, m)) = word.split_once('.') {
        if d.len() > 2 || m.len() != 2 {
            return None;
        }
        (d, m.parse().ok()?, after)
    } else {
        let month = MONTHS.iter().position(|m| Some(m) == after.first())? as u32 + 1;
        (word, month, &after[1..])
    };
    let day = day.parse().ok()?;
    if let [year, tail @ ..] = rest
        && year.len() == 4
        && year.bytes().all(|b| b.is_ascii_digit())
    {
        return Some((
            NaiveDate::from_ymd_opt(year.parse().ok()?, month, day)?,
            tail,
        ));
    }
    // With no year, only roll over an unambiguous December-to-January deadline.
    let year = sent.year() + i32::from(sent.month() == 12 && month == 1);
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    (date >= sent).then_some((date, rest))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(message: &str) -> Task {
        let sent = NaiveDate::from_ymd_opt(2026, 12, 22).unwrap();
        let mut task = Task {
            excerpt: message.to_owned(),
            ..Task::default()
        };
        suggest_on(
            &mut task,
            message,
            sent,
            NaiveDate::from_ymd_opt(2026, 12, 24).unwrap(),
        );
        task
    }

    #[test]
    fn message_date_in_tokyo() {
        // Time zone changes must stay inside isolated processes. In the
        // second case local time and an explicit setting deliberately differ.
        if std::env::var_os("DISPATCHER_DATE_TEST_CHILD").is_none() {
            for explicit in [false, true] {
                let mut child = std::process::Command::new(std::env::current_exe().unwrap());
                child
                    .args(["--exact", "incoming::plan::tests::message_date_in_tokyo"])
                    .env("DISPATCHER_DATE_TEST_CHILD", "1")
                    .env_remove("DISPATCHER_TIMEZONE")
                    .env("TZ", if explicit { "UTC" } else { "Asia/Tokyo" });
                if explicit || cfg!(windows) {
                    child.env("DISPATCHER_TIMEZONE", "Asia/Tokyo");
                }
                assert!(child.status().unwrap().success());
            }
            return;
        }
        for time in ["2026-11-16T16:30:00Z", "2026-11-16T23:30:00Z"] {
            let mut task = Task::default();
            let sent = DateTime::parse_from_rfc3339(time).unwrap();
            suggest(&mut task, "Я пришлю отчёт завтра", sent, sent.date_naive());
            assert_eq!(task.due, "2026-11-18");
            assert!(task.details.clock.is_empty());
        }
    }

    #[test]
    fn dates_are_relative_to_the_local_message_date() {
        for (message, due, clock, star) in [
            ("Я пришлю смету завтра", "2026-12-23", "", true),
            (
                "Завтра до 15:00 я пришлю отчёт",
                "2026-12-23",
                "15:00",
                true,
            ),
            ("Сделаю завтра", "2026-12-23", "", true),
            ("Согласую документ до 2026-11-17", "2026-11-17", "", true),
            ("Сегодня пришли расчёт", "2026-12-22", "", true),
            (
                "Сегодня пришли расчёт до 17:00",
                "2026-12-22",
                "17:00",
                true,
            ),
            ("Нужен отчёт до 18:30 завтра", "2026-12-23", "18:30", true),
            ("Сделай к пятнице", "2026-12-25", "", false),
            ("Согласуйте до четверга", "2026-12-24", "", true),
            ("Дедлайн завтра в 10:00 UTC", "2026-12-23", "", true),
            ("Нужно сегодня до 14:00 или 15:00", "2026-12-22", "", true),
            ("Отправьте до конца рабочего дня", "2026-12-22", "", true),
            ("Нужен отчёт завтра к 9:00", "2026-12-23", "09:00", true),
            ("Проверь послезавтра до 18:30", "2026-12-24", "18:30", true),
            ("Дедлайн — 2027-01-03", "2027-01-03", "", false),
            ("Срок до 24.12.2026", "2026-12-24", "", true),
            ("Жду до 02.01", "2027-01-02", "", false),
            ("Важно! Отчёт до 25 декабря", "2026-12-25", "", true),
            ("Жду не позднее 1 марта 2027", "2027-03-01", "", false),
            ("Срочно! Проверь расчёт", "", "", true),
        ] {
            let t = card(message);
            assert_eq!(
                (t.due.as_str(), t.details.clock.as_str(), t.details.star),
                (due, clock, star),
                "{message}"
            );
        }
    }

    #[test]
    fn no_deadline_for_ambiguous_dates_or_routine_conversation() {
        for message in [
            "Не срочно, спасибо!",
            "Это не важно",
            "А насколько критично перенести встречу? Сегодня последний день.",
            "Насколько это для тебя важно?",
            "Срочно ли менять дату?",
            "Как срочно нужен ответ?",
            "Это критично?",
            "В отпуске до 25.12",
            "До завтра!",
            "Пришли протокол. Завтра встреча",
            "Завтра встреча. Пришли протокол",
            "Пришли протокол; завтра встреча в 13:00",
            "Пришли протокол сегодня. Срок завтра",
            "Я пришлю расчёт. Завтра меня нет",
            "Сегодня отправил отчёт",
            "Проверь отчёт за 22.12.2026",
            "Ответь сегодня или завтра",
            "Нужно не сегодня",
            "Не надо отвечать завтра",
            "Срок до 31.02.2027",
            "Проверь ко вторнику",
            "Нужно к 18:00",
        ] {
            let t = card(message);
            assert!(
                !t.details.star && t.due.is_empty() && t.details.clock.is_empty(),
                "{message}"
            );
        }
    }
}
