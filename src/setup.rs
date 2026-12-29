//! Local-only profile creation. Never accept a command from HTTP or execute it here.
use crate::{calendar, chat::changes::safe_patch, incoming, mail, platform, sources};
use serde_json::{Value, json};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::{
    env, fs,
    io::{self, BufRead, Read, Write},
    path::Path,
};

fn ask(prompt: &str) -> io::Result<String> {
    print!("{prompt} ");
    io::stdout().flush()?;
    let mut line = String::new();
    if io::stdin().lock().take(4097).read_line(&mut line)? == 0 {
        return Err(io::Error::other(
            "Ввод прерван. Текущий профиль не сохранён.",
        ));
    }
    if line.len() > 4096
        || line
            .trim_end_matches(['\n', '\r'])
            .chars()
            .any(char::is_control)
    {
        return Err(io::Error::other(
            "Слишком длинная строка или недопустимый символ.",
        ));
    }
    Ok(line.trim().to_owned())
}

fn yes(prompt: &str) -> io::Result<bool> {
    loop {
        match ask(prompt)?.to_lowercase().as_str() {
            "да" | "д" | "y" | "yes" => return Ok(true),
            "" | "нет" | "н" | "n" | "no" => return Ok(false),
            _ => println!("Введите «да» или нажмите Enter для отказа."),
        }
    }
}

fn endpoint() -> io::Result<Value> {
    program(
        "Абсолютный путь к доверенной программе MCP без кавычек",
        safe_patch,
    )
}

fn program(prompt: &str, valid_argument: fn(&str) -> bool) -> io::Result<Value> {
    let command = ask(prompt)?;
    let path = Path::new(&command);
    if !path.is_absolute() || !path.is_file() {
        return Err(io::Error::other(
            "Нужен полный путь к существующей программе.",
        ));
    }
    #[cfg(unix)]
    if !path.extension().is_some_and(|s| s == "mjs" || s == "js")
        && path.metadata()?.permissions().mode() & 0o111 == 0
    {
        return Err(io::Error::other("У программы нет права на выполнение."));
    }
    println!("Введите аргументы запуска по одному на строку. Пустая строка завершит список.");
    let mut args = Vec::new();
    loop {
        let arg = ask("Аргумент")?;
        if arg.is_empty() {
            break;
        }
        if args.len() == 16
            || !valid_argument(&arg)
            || sources::context::sensitive(&format!("{arg}="))
            || arg.contains(['&', '|', ';', '$', '`', '<', '>'])
        {
            return Err(io::Error::other(
                "Допустимо до 16 аргументов без секретов и команд оболочки.",
            ));
        }
        args.push(arg);
    }
    Ok(json!({"command":command, "args":args}))
}

fn label(default: &str) -> io::Result<String> {
    let s = ask(&format!("Название подключения [Enter — {default}]"))?;
    Ok(if s.is_empty() { default.into() } else { s })
}

fn messages() -> io::Result<Value> {
    let mut p = endpoint()?;
    p["label"] = json!(label("Чат")?);
    p["links"] = json!(ask("Начало HTTPS-ссылки на сообщение с / в конце")?);
    Ok(p)
}

fn email() -> io::Result<Value> {
    let driver = ask(
        "1 — Сервер MCP с whoami и list_messages\n2 — Локальный почтовый клиент с командами folders и list\nКак подключить почту?",
    )?;
    match driver.as_str() {
        "1" => {
            let mut p = endpoint()?;
            p["account"] = json!(ask(
                "Идентификатор учётной записи user.id из ответа whoami"
            )?);
            Ok(p)
        }
        "2" => {
            println!("Убедитесь, что при запуске клиент проверяет нужную учётную запись.");
            let mut p = program(
                "Абсолютный путь к почтовому клиенту или интерпретатору без кавычек",
                mail::valid_argument,
            )?;
            println!(
                "Введите от 1 до 16 названий папок с входящими письмами, по одному на строку. Пустая строка завершит список."
            );
            let mut folders = Vec::new();
            loop {
                let folder = ask("Папка")?;
                if folder.is_empty() {
                    break;
                }
                if folders.len() == 16 {
                    return Err(io::Error::other("Допустимо не более 16 почтовых папок."));
                }
                folders.push(folder);
            }
            p["driver"] = json!("mailbox");
            p["folders"] = json!(folders);
            Ok(p)
        }
        _ => Err(io::Error::other("Выберите 1 для MCP или 2 для клиента.")),
    }
}

fn meetings() -> io::Result<Value> {
    let mut p = endpoint()?;
    p["account"] = json!(ask(
        "Идентификатор учётной записи user.id из ответа whoami"
    )?);
    if yes("Для whoami нужен отдельный сервер MCP с той же учётной записью? [да/Нет]")?
    {
        p["identity"] = endpoint()?;
    }
    p["auto"] = json!(yes(
        "Обновлять открытый календарь при входе и каждую минуту? [да/Нет]"
    )?);
    Ok(p)
}

fn issues() -> io::Result<Value> {
    println!("Укажите подключение, уже доступное в o3 agent codex.");
    let server = ask("Имя сервера MCP")?;
    let tool = ask("Имя метода поиска с окончанием _search")?;
    let label = label("Трекер")?;
    let origin = ask("HTTPS-адрес трекера без пути или Enter, чтобы пропустить")?;
    Ok(json!({"server":server, "tool":tool, "label":label, "origin":origin}))
}

fn evidence() -> io::Result<Value> {
    let mut profiles = Vec::new();
    println!("Выберите, какие ссылки из карточки можно читать через MCP.");
    println!("При проверке дела выдержки из источников могут попасть в запрос к модели.");
    loop {
        let kind = match ask(
            "1 — Задача   2 — Страница   3 — Запрос на слияние   4 — Задания и конвейеры CI\nВид ссылки",
        )?
        .as_str()
        {
            "1" => "issue",
            "2" => "page",
            "3" => "merge",
            "4" => "ci",
            _ => return Err(io::Error::other("Введите номер вида ссылки от 1 до 4.")),
        };
        let host = ask("Имя хоста из HTTPS-ссылки без схемы и пути")?;
        let prefix = if kind == "page" {
            String::new()
        } else {
            ask("Префикс перед get_ в имени инструмента MCP или Enter, если его нет")?
        };
        if !safe_patch(&host) || !safe_patch(&prefix) {
            return Err(io::Error::other(
                "Проверьте имя хоста и префикс. Не вводите секреты.",
            ));
        }
        let mut profile = endpoint()?;
        profile["kind"] = json!(kind);
        profile["host"] = json!(host);
        if !prefix.is_empty() {
            profile["prefix"] = json!(prefix);
        }
        profiles.push(profile);
        if !yes("Добавить ещё один вид ссылки или хост? [да/Нет]")?
        {
            return Ok(Value::Array(profiles));
        }
    }
}

fn directory(path: &Path) -> io::Result<()> {
    let builder = &mut fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    if let Err(e) = builder.create(path)
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e);
    }
    let meta = path.symlink_metadata()?;
    if !meta.is_dir() {
        return Err(io::Error::other("Нужна обычная папка настроек без ссылок."));
    }
    #[cfg(unix)]
    if meta.permissions().mode() & 0o022 != 0 {
        return Err(io::Error::other(
            "Запретите другим пользователям менять папку настроек.",
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(io::Error::other("Папка настроек не должна быть ссылкой."));
        }
    }
    Ok(())
}

// A reader can see only a complete file. A concurrent writer or an existing
// symlink always wins, even if it appeared during interactive confirmation.
fn install(home: &Path, name: &str, raw: &[u8]) -> io::Result<()> {
    let base = home.join(".config");
    let root = base.join("dispatcher");
    directory(&base)?;
    directory(&root)?;
    let tmp = root.join(format!(".setup-{}.tmp", std::process::id()));
    let mut file = platform::private_file()
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let outcome = (|| {
        file.write_all(raw)?;
        file.sync_all()?;
        drop(file);
        fs::hard_link(&tmp, root.join(name))
    })();
    fs::remove_file(tmp)?;
    outcome
}

struct Source {
    name: &'static str,
    prompt: fn() -> io::Result<Value>,
    valid: fn(&[u8]) -> bool,
    hint: &'static str,
}

pub(crate) fn run() -> io::Result<()> {
    let home = env::home_dir().ok_or_else(|| io::Error::other("Нет домашней папки."))?;
    println!("Подключения MCP и почты · .config/dispatcher в домашней папке");
    println!("Войдите в нужный сервис заранее. Не вводите пароли, ключи и токены.");
    println!("Мастер только создаёт файлы. Он не запускает программы и не проверяет вход.");
    loop {
        let source = match ask(
            "\n1 — Переписка   2 — Календарь   3 — Трекер   4 — Проверка ссылок   5 — Почта\nEnter — Закончить\nВыберите источник",
        )?
        .as_str()
        {
            "" => return Ok(()),
            "1" => Source {
                name: "history.json",
                prompt: messages,
                valid: incoming::valid_profile,
                hint: "Проверьте название (до 32 знаков) и ссылку HTTPS с / в конце.",
            },
            "2" => Source {
                name: "calendar.json",
                prompt: meetings,
                valid: calendar::valid_profile,
                hint: "Для user.id введите до 128 латинских букв, цифр и знаков _ - .",
            },
            "3" => Source {
                name: "tracker.json",
                prompt: issues,
                valid: sources::valid_tracker,
                hint: "Проверьте имя сервера, метод *_search, название до 24 знаков и адрес HTTPS без пути.",
            },
            "4" => Source {
                name: "evidence.json",
                prompt: evidence,
                valid: sources::evidence::valid_profile,
                hint: "Проверьте хост, префикс до 32 знаков и отсутствие повторов одного вида ссылки на хосте. Размер файла до 32 КиБ.",
            },
            "5" => Source {
                name: "mail.json",
                prompt: email,
                valid: mail::valid_profile,
                hint: "Проверьте user.id для MCP или названия папок для клиента. Укажите от 1 до 16 разных папок. Размер файла до 8 КиБ.",
            },
            _ => continue,
        };
        let name = source.name;
        match home
            .join(".config/dispatcher")
            .join(name)
            .symlink_metadata()
        {
            Ok(_) => {
                println!("{name} уже существует. При необходимости измените его вручную.");
                continue;
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        let profile = (source.prompt)()?;
        let raw = serde_json::to_vec_pretty(&profile)?;
        if !(source.valid)(&raw)
            || ["label", "account", "links", "server", "tool", "origin"]
                .iter()
                .filter_map(|k| profile[*k].as_str())
                .any(|s| !safe_patch(s))
        {
            return Err(io::Error::other(source.hint));
        }
        if yes(&format!("Создать {name}? [да/Нет]"))? {
            install(&home, name, &raw)?;
            println!("{name} сохранён. Откройте настройку Диспетчера и проверьте подключение.");
        }
    }
}
