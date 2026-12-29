//! Positive evidence of an obligation in a chat message. Review means that
//! the surrounding conversation is needed, not an automatic assignment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Intent {
    Request,
    Promise,
    Waiting,
    Review,
    Noise,
}

use Intent::*;

fn one_of(word: &str, choices: &str) -> bool {
    choices.split_whitespace().any(|v| word == v)
}

// Ignore pasted requests and examples, including a quote in the middle
// of a paragraph. Keep the owner's own words after a Markdown quotation.
pub(super) fn prose(text: &str) -> String {
    let mut out = String::new();
    let mut quote = None;
    for line in text.lines() {
        if line.trim_start().starts_with('>') {
            continue;
        }
        for c in line.chars() {
            if let Some(end) = quote {
                if c == end {
                    quote = None;
                }
                continue;
            }
            quote = match c {
                '«' => Some('»'),
                '“' => Some('”'),
                '„' => Some('“'),
                '"' | '`' => Some(c),
                _ => None,
            };
            out.push(if quote.is_none() { c } else { ' ' });
        }
        out.push('\n');
    }
    out.to_lowercase().replace('ё', "е").replace(". ", "\n")
}

fn imperative(word: &str) -> bool {
    let verb = word.strip_suffix("те").unwrap_or(word);
    one_of(
        verb,
        "проверь посмотри глянь прочитай изучи оцени разбери разберись выясни уточни
        подскажи скажи расскажи объясни ответь сообщи напиши отпишись подтверди реши согласуй
        утверди одобри подпиши прими подготовь собери сделай посчитай заполни пришли скинь дай
        отправь передай перешли покажи поделись добавь выдай открой предоставь оформи создай
        обнови поправь исправь подключи помоги назначь поставь запланируй организуй поручи
        делегируй заведи оплати найди сравни напомни разошли проведи свяжись позвони",
    )
}

fn infinitive(w: &str) -> bool {
    let w = w.strip_suffix("ся").unwrap_or(w);
    (w.chars().count() >= 5 || w == "дать")
        && !w.ends_with("ость")
        && ["ть", "ти", "чь"].iter().any(|s| w.ends_with(s))
}

fn date_word(w: &str) -> bool {
    one_of(
        w,
        "сегодня завтра послезавтра утром вечером днем ночью обеду",
    ) || [
        "понедельник",
        "вторник",
        "среду",
        "среды",
        "среде",
        "четверг",
        "пятниц",
        "суббот",
        "воскресень",
    ]
    .iter()
    .any(|day| w.starts_with(day))
        || w.chars().all(|c| c.is_ascii_digit() || c == '.')
}

// A date, a recipient or a courtesy word alone cannot identify the result.
fn subject(words: &[&str]) -> bool {
    words.iter().any(|w| {
        w.chars().any(char::is_alphabetic)
            && !w.starts_with('@')
            && !date_word(w)
            && !one_of(
                w,
                "я ты вы мне тебе вам нас вас тебя меня мы это его ее их для с до в во на
                по к ко за там тут туда ли бы потом позже сам сама скоро сейчас конца рабочего дня
                пожалуйста плиз спасибо да нет ок уже еще просто тогда срочно",
            )
    })
}

fn commitment(words: &[&str], mine: bool) -> Option<Intent> {
    const DELIVERY: &str =
        "пришлю скину вышлю перешлю отправлю передам дам покажу предоставлю сообщу напишу";
    let i = words.iter().position(|w| {
        one_of(w,DELIVERY) || one_of(w,
        "сделаю проверю посмотрю узнаю подготовлю соберу согласую подпишу создам обновлю исправлю
        организую назначу поставлю отвечу уточню заведу добавлю выложу оформлю")
    })?;
    let lead = &words[..i];
    if !lead.iter().all(|w| {
        date_word(w) || one_of(w,
        "я сам сама обещаю точно обязательно позже до в к ко на тогда тебе вам еще чуть хорошо ок да ага")
    }) {
        return None;
    }
    if !subject(&words[i + 1..]) || words.contains(&"если") {
        return Some(Review);
    }
    // A colleague promising something to a third party is not my task.
    if mine {
        return Some(Promise);
    }
    if (lead.iter().any(|w| matches!(*w, "тебе" | "вам"))
        || matches!(words.get(i + 1), Some(&"тебе" | &"вам")))
        && one_of(words[i], DELIVERY)
    {
        return Some(Waiting);
    }
    Some(Review)
}

fn ask<'a>(words: &'a [&'a str]) -> Option<&'a [&'a str]> {
    match words {
        [
            "не",
            "мог" | "могла" | "могли" | "смог" | "смогли",
            "бы",
            rest @ ..,
        ]
        | ["мог" | "могла" | "могли", "бы", rest @ ..]
        | ["не", "можешь" | "можете", rest @ ..]
        | [
            "можешь" | "можете" | "сможешь" | "сможете" | "прошу" | "просим" | "просьба",
            rest @ ..,
        ]
        | ["можно", "попросить", rest @ ..]
        | ["есть", "просьба", rest @ ..]
        | ["тебе" | "вам", "нужно" | "надо", rest @ ..] => Some(rest),
        _ => None,
    }
}

// A question mark does not make a greeting or a quick coordination
// message a task. Keep the patterns short so work details still count.
fn social(words: &[&str]) -> bool {
    matches!(
        words,
        ["как", "дела" | "ты" | "вы" | "настроение" | "погода"]
            | ["как", "у", "тебя" | "вас", "дела"]
            | ["где", "ты" | "вы"]
            | ["где", "ты" | "вы", "сейчас"]
            | ["в", "офисе" | "пути"]
            | ["дома" | "тут" | "здесь" | "свободен" | "свободна"]
            | ["на", "месте" | "обед" | "связи"]
            | ["что", "на", "обед" | "ужин" | "завтрак"]
            | [
                "пойдем" | "идем" | "пойдешь" | "идешь",
                "на",
                "обед" | "кофе"
            ]
            | ["когда", "в", "офисе"]
    )
}

fn clause(words: &[&str], mine: bool, question: bool) -> Intent {
    let Some((&head, tail)) = words.split_first() else {
        return Noise;
    };
    let specific = || if subject(tail) { Request } else { Review };
    if !question && let Some(intent) = commitment(words, mine) {
        return intent;
    }
    if mine || matches!(words, ["не", "нужно" | "надо" | "стоит", ..]) {
        return Noise;
    }
    if social(words) {
        return Noise;
    }
    if imperative(head) {
        return specific();
    }
    if let Some(rest) = ask(words) {
        for (idx, word) in rest.iter().enumerate() {
            if *word == "не" || word.starts_with('@') {
                return Noise;
            }
            if infinitive(word) || imperative(word) {
                return if subject(&rest[..idx]) || subject(&rest[idx + 1..]) {
                    Request
                } else {
                    Review
                };
            }
        }
        return Review;
    }
    if matches!(
        words,
        ["нужен" | "можно", "доступ", ..]
            | ["давай" | "давайте", "созвонимся" | "встретимся", ..]
            | ["нужна", "помощь", "с", _, ..]
            | ["нужна", "твоя" | "ваша", "помощь", "с" | "в", _, ..]
    ) {
        return Request;
    }
    if one_of(head, "нужен нужна нужны") {
        return if subject(tail) && tail.iter().any(|w| date_word(w)) {
            Request
        } else {
            Review
        };
    }
    if question {
        if matches!(words, ["кто" | "кто-нибудь", "может", ..]) || !subject(words)
        {
            return Noise;
        }
        if one_of(
            head,
            "где когда почему зачем сколько какой какая какие какое кто что как куда чей чья чем кому кого насколько",
        ) {
            return specific();
        }
    }
    let asks = words.strip_prefix(&["не"]).unwrap_or(words);
    if let Some((verb, rest)) = asks.split_first()
        && one_of(
            verb,
            "пришлешь скинешь проверишь посмотришь подскажешь уточнишь поможешь согласуешь сделаешь отправишь успеешь",
        )
    {
        return if subject(rest) { Request } else { Review };
    }
    if question
        || !words.contains(&"не")
            && words
                .iter()
                .any(|w| imperative(w) || one_of(w, "можешь можете сможешь подскажешь"))
        || one_of(head, "давай давайте предлагаю") && tail.iter().any(|w| infinitive(w))
        || one_of(head, "нужно надо обсудим") && subject(tail)
        || words.contains(&"пожалуйста") && subject(words)
    {
        return Review;
    }
    Noise
}

fn tokens(text: &str) -> Vec<&str> {
    text.split(|c: char| c.is_whitespace() || ",:;!?()".contains(c))
        .map(|s| s.trim_matches(|c: char| !c.is_alphanumeric() && !"@_-".contains(c)))
        .filter(|s| !s.is_empty())
        .collect()
}

// Treat a name as a salutation only next to an actual greeting in a DM.
// Do not drop an explicit handle, a negation or the start of a request.
fn greeting<'a>(words: &'a [&'a str], direct: bool) -> &'a [&'a str] {
    let name = |w: &str| {
        direct
            && w.chars().all(char::is_alphabetic)
            && !one_of(
                w,
                "не мне я ты вы мы уже прошу просьба можете можешь когда как где",
            )
            && !imperative(w)
    };
    match words {
        [w, "привет" | "здравствуйте", rest @ ..] if name(w) => rest,
        ["привет" | "здравствуйте", w, rest @ ..] | ["добрый", "день" | "вечер", w, rest @ ..]
            if name(w)
                && !rest.is_empty()
                && (imperative(rest[0])
                    || ask(rest).is_some()
                    || one_of(rest[0], "нужен нужна нужны")) =>
        {
            rest
        }
        _ => words,
    }
}

fn without_time<'a>(mut words: &'a [&'a str]) -> &'a [&'a str] {
    loop {
        words = match words {
            [w, rest @ ..] if date_word(w) => rest,
            ["к" | "ко" | "до" | "в", w, rest @ ..] if date_word(w) => rest,
            _ => return words,
        }
    }
}

pub(crate) fn classify(text: &str, login: &str, mine: bool, direct: bool) -> Intent {
    classify_message(text, login, mine, direct, false)
}

pub(super) fn classify_message(
    text: &str,
    login: &str,
    mine: bool,
    direct: bool,
    sort_inbox: bool,
) -> Intent {
    let login = login.to_lowercase();
    let mut addressed = direct || mine;
    let mut answer = Noise;
    for sentence in prose(text).split_inclusive(['\n', '!', '?', ';']) {
        let words = tokens(sentence);
        let mut part = greeting(&words, direct);
        let mut target = None;
        while let Some((&w, rest)) = part.split_first() {
            if let Some(name) = w.strip_prefix('@') {
                if !mine {
                    target = Some(
                        target.is_none()
                            && !one_of(name, "all here channel everyone")
                            && (name == login || direct && login.is_empty()),
                    );
                }
            } else if matches!(part, ["вопрос" | "просьба", "к", person, ..] if person.starts_with('@'))
            {
                part = &part[2..];
                continue;
            } else if !one_of(
                w,
                "привет здравствуйте приветствую добрый доброе утро день вечер пожалуйста плиз спасибо срочно а и ну ты вы",
            ) {
                break;
            }
            part = rest;
        }
        if let Some(owner) = target {
            addressed = owner;
        }
        if matches!(
            part,
            ["fyi" | "cc" | "копия", ..] | ["для", "информации" | "сведения", ..]
        ) {
            addressed = false;
            continue;
        }
        if !addressed || part.is_empty() {
            continue;
        }
        let part = match part {
            ["мне", "нужен" | "нужна" | "нужны", ..] => &part[1..],
            _ => part,
        };
        let part = without_time(part);
        match clause(part, mine, sentence.ends_with('?')) {
            Request => return Request,
            i @ (Promise | Waiting) => answer = i,
            Review if answer == Noise => answer = Review,
            // The agent can recognise an implicit request. Keep the same
            // addressing and quotation boundaries as the local classifier.
            Noise if sort_inbox && !mine && answer == Noise && !social(part) && subject(part) => {
                answer = Review
            }
            _ => {}
        }
    }
    answer
}

// Matching is deliberately narrower than classification. A yes/no answer to
// a factual question cannot turn it into a promise. An explicit promise must
// refer to the same action and the entire object, including any qualifiers.
pub(super) fn accepts(request: &str, reply: &str) -> bool {
    if reply.contains('?') || reply.trim_start().starts_with('>') {
        return false;
    }
    let normalized = prose(request);
    let words = tokens(&normalized);
    let mut ask_words = greeting(&words, true);
    while let Some((w, tail)) = ask_words.split_first() {
        if !w.starts_with('@')
            && !one_of(
                w,
                "привет здравствуйте добрый день вечер пожалуйста ты вы срочно",
            )
        {
            break;
        }
        ask_words = tail;
    }
    let mut action = without_time(ask_words);
    if let Some(rest) = ask(action) {
        action = rest;
        while let ["ты" | "вы" | "пожалуйста" | "ли", tail @ ..] = action {
            action = tail;
        }
    }
    let Some((&verb, object)) = action.split_first() else {
        return false;
    };
    if !subject(object)
        || object
            .iter()
            .any(|w| one_of(w, "и или если не") || imperative(w))
    {
        return false;
    }
    // Acknowledgements are only meaningful for an identifiable action.
    let verb = verb.strip_suffix("те").unwrap_or(verb);
    let expected = match verb {
        "пришли" | "прислать" | "пришлешь" => "пришлю",
        "отправь" | "отправить" | "отправишь" => "отправлю",
        "скинь" | "скинуть" | "скинешь" => "скину",
        "подпиши" | "подписать" | "подпишешь" => "подпишу",
        "согласуй" | "согласовать" | "согласуешь" => "согласую",
        "проверь" | "проверить" | "проверишь" => "проверю",
        "посмотри" | "посмотреть" | "посмотришь" => "посмотрю",
        "подготовь" | "подготовить" | "подготовишь" => "подготовлю",
        "сделай" | "сделать" | "сделаешь" => "сделаю",
        "дай" | "дать" | "дашь" => "дам",
        "скажи" | "подскажи" | "ответь" | "расскажи" | "объясни" =>
        {
            return false;
        }
        _ if imperative(verb) => "",
        _ => return false,
    };
    let reply = reply.trim().to_lowercase().replace('ё', "е");
    let words = tokens(&reply);
    let mut rest = words.as_slice();
    if let [
        "да" | "хорошо" | "ок" | "окей" | "принял" | "приняла",
        tail @ ..,
    ] = rest
    {
        if tail.is_empty() {
            return true;
        }
        rest = tail;
    }
    rest = rest.strip_prefix(&["я"]).unwrap_or(rest);
    if rest == ["сделаю"] {
        return true;
    }
    let Some((&verb, given)) = rest.split_first() else {
        return false;
    };
    if verb != expected {
        return false;
    }
    if given.is_empty() {
        return true;
    }
    // A date preceding the verb cannot be silently replaced by another one.
    if ask_words.len() != without_time(ask_words).len() || reply.contains("://") {
        return false;
    }
    object
        .iter()
        .filter(|w| !matches!(**w, "мне" | "пожалуйста"))
        .eq(given.iter().filter(|w| !matches!(**w, "тебе" | "вам")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dm(text: &str) -> Intent {
        classify(text, "owner", false, true)
    }

    #[test]
    fn ordinary_chat_has_no_obligation() {
        for text in [
            "Привет!",
            "Угу, пасиб!",
            "Окей, принято",
            "Можно, конечно",
            "Да, верно",
            "Спасибо 🙏",
            "Уже неактуально, спасибо!",
            "Сегодня работаю из дома",
            "Буду свободен в 14:15",
            "К вам уже выехали",
            "15:45",
            "Немного задерживаемся",
            "Давайте! Я назначил на 12:00",
            "Уже заказал подарок",
            "Сегодня на выходном",
            "Кажется, есть проблема",
            "Уже отправил отчёт",
            "Над этим работаем",
            "Не надо проверять договор",
            "Я попросил коллегу проверить расчёт",
            "Срочно! До 17:00",
            "?",
            "Как дела?",
            "Как у вас дела?",
            "Что на обед?",
            "Привет, ты сегодня в офисе?",
            "Где ты сейчас?",
            "Пойдём на кофе?",
            "https://localhost/",
            "Я не пришлю тебе расчёт",
            "Можешь не присылать файл",
            "Я бы хотел узнать об этом больше",
        ] {
            assert_eq!(dm(text), Noise, "{text}");
        }
    }

    #[test]
    fn direct_requests_and_questions() {
        for text in [
            "Добрый день! Проверь, пожалуйста, смету",
            "Привет, не мог бы ты прислать макет?",
            "Можешь узнать, почему не пришёл расчёт?",
            "Привет. Мне нужен доступ к отчётам",
            "Можете, пожалуйста, посмотреть задачу?",
            "Ты сможешь сверить остатки?",
            "Пожалуйста, согласуйте бюджет",
            "Уточни, как идёт проверка",
            "Не подскажешь, где отчёт?",
            "Срочно! Прошу проверить платёж сегодня до 17:00",
            "Север, привет, посмотри список",
            "Привет, Космос, можешь проверить заявку?",
            "Нужна твоя помощь с отчётом",
            "Сегодня пришли расчёт",
            "До пятницы согласуй договор",
            "Нужен отчёт завтра к 9:00",
            "Когда выйдет релиз?",
            "Где инструкция?",
            "Нужен доступ к отчётам",
            "Давай созвонимся завтра",
            "Поручи это коллеге",
            "Пришлите ссылку на документ",
            "Глянь https://localhost/project",
            "Есть проблема. Помоги с запуском!",
        ] {
            assert_eq!(dm(text), Request, "{text}");
        }
    }

    #[test]
    fn mention_must_address_the_owner() {
        for text in [
            "@owner, проверь смету",
            "Вопрос к @owner, когда будет отчёт?",
            "Добрый день @Owner! Пришли счёт",
            "@owner, передай @peer отчёт",
            "@owner подскажи, где отчёт",
        ] {
            assert_eq!(classify(text, "owner", false, false), Request, "{text}");
        }
        for text in [
            "@owner, FYI",
            "Пришлите отчёт",
            "@other, проверь смету, @owner для информации",
            "@owner, для сведения. Проверьте договор",
            "@all @owner проверьте отчёт",
            "@owner.other подскажи, где документ?",
            "Спросил @owner, когда будет отчёт?",
            "Скинь отчёт @owner",
            "Коллеги, кто может проверить расчёты? @owner",
        ] {
            assert_eq!(classify(text, "owner", false, false), Noise, "{text}");
        }
        assert_eq!(
            classify("@owner, проверь договор", "", false, true),
            Request
        );
        assert_eq!(dm("@other, согласуй документ"), Noise);
    }

    #[test]
    fn quoted_text_must_not_create_a_request() {
        for text in [
            "> Проверь смету",
            "  > @owner пришли расчёты\nСпасибо",
            "«Проверь смету»",
            "Он написал: «Привет! Проверь расчёт?»",
            "```\nСогласуй поставку\n```",
        ] {
            assert_eq!(dm(text), Noise, "{text}");
        }
        assert_eq!(dm("> Отчёт готов\nПроверь расчёты"), Request);
    }

    #[test]
    fn issuer_and_recipient_of_commitment_matter() {
        let mine = |text| classify(text, "owner", true, true);
        assert_eq!(mine("Завтра до 15:00 я пришлю отчёт"), Promise);
        assert_eq!(mine("Хорошо, я подготовлю смету"), Promise);
        assert_eq!(mine("Проверь смету"), Noise);
        assert_eq!(mine("Я не обещал, что пришлю смету"), Noise);
        assert_eq!(mine("Я пришлю смету, если успею"), Review);
        assert_eq!(mine("Я уже выслал смету"), Noise);
        assert_eq!(mine("Я буду в офисе в 13:30"), Noise);
        assert_eq!(dm("Я пришлю тебе смету"), Waiting);
        assert_eq!(dm("Вам завтра передам документ"), Waiting);
        assert_eq!(dm("Я пришлю смету коллеге"), Review);
        assert_eq!(dm("Пришлю тебе завтра"), Review);
    }

    #[test]
    fn insufficient_context_is_not_an_assignment() {
        for text in [
            "Готово?",
            "Можешь?",
            "Можешь проверить?",
            "Можешь проверить завтра?",
            "Согласуй до пятницы",
            "Прошу проверить сегодня до 17:00",
            "Проверь",
            "Надо сверить остатки",
            "Обсудим ошибку",
            "Север, проверь расчёт",
        ] {
            assert_eq!(dm(text), Review, "{text}");
        }
    }

    #[test]
    fn acknowledgements_only_accept_an_action() {
        for answer in [
            "ок",
            "Хорошо!",
            "хорошо, пришлю",
            "Пришлю смету",
            "Я пришлю тебе смету",
        ] {
            assert!(accepts("Пришли смету", answer), "{answer}");
        }
        assert!(accepts("@owner, можешь проверить смету?", "Проверю смету"));
        assert!(accepts("Проверь расчёт", "Да, сделаю"));
        for request in [
            "Где отчёт?",
            "Ты уже подписал?",
            "Подскажи, это твой отчёт?",
            "Проверь",
            "Не отправляй письмо",
        ] {
            assert!(!accepts(request, "да"), "{request}");
        }
    }

    #[test]
    fn unrelated_or_ambiguous_promises_stay_separate() {
        for (request, reply) in [
            ("Пришли смету", "Проверю смету"),
            ("Пришли смету", "Пришлю расчёт"),
            ("Пришли смету цеха", "Пришлю смету склада"),
            ("Пришли смету", "Не пришлю смету"),
            ("Пришли смету", "Пришлю смету?"),
            ("Пришли смету", "Хорошо, если успею"),
            ("Пришли смету и проверь платеж", "Ок"),
            ("Пришли смету завтра", "Пришлю смету сегодня"),
            ("Проверь смету до 12:00", "Проверю смету до 16:00"),
            ("До пятницы согласуй договор", "Согласую договор в субботу"),
            ("Подпиши договор 12", "Подпишу договор 21"),
        ] {
            assert!(!accepts(request, reply), "{request}: {reply}");
        }
    }
}
