import { b, esc, I } from "./actions.js";
import { harnessName, harnessOptions } from "./workflow.js";

const versionCommand = {
  codex: "codex --version",
  o3_codex: "o3 agent codex --version",
  o3_claude: "o3 agent claude --version",
};

function sourceHints() {
  const profiles = [
    ["Переписка", "history.json",
      {label:"Чат",command:"/opt/bin/messages-mcp",args:["serve","messages"],links:"https://localhost/pl/"},
      "Выполните вход в программе MCP. Замените command на её абсолютный путь, args на параметры запуска, links на начало HTTPS-ссылки с завершающим слешем. Затем выберите «Загрузить историю → Из переписки»."],
    ["Календарь", "calendar.json",
      {command:"/opt/bin/calendar-mcp",args:["serve"],account:"example",auto:false},
      "Укажите путь к MCP календаря, аргументы и идентификатор пользователя из ответа whoami. Для ручной загрузки оставьте auto выключенным. Проверяйте встречи в разделе «Календарь»."],
    ["Трекер задач", "tracker.json",
      {server:"issues",tool:"issues_search",label:"Задачи",origin:""},
      "Подключите сервер MCP с поиском по JQL в O3 · Codex. Укажите его имя и метод поиска с окончанием _search. Для origin используйте HTTPS-адрес без пути или оставьте поле пустым. Выберите трекер в «Загрузить историю»."],
  ];
  return `<details data-panel="source-guide"><summary>Как подключить источники</summary>
    <p>В домашней папке создайте каталог <code>.config/dispatcher</code>. Выберите источник ниже.
      Сохраните его настройки в отдельном файле UTF-8 в этом каталоге. Используйте доверенные программы.
      Вход выполняйте отдельно в терминале. Не добавляйте токены и пароли в файл.</p>
    ${profiles.map(([title,file,example,help])=>`<details name="source-help">
      <summary>${esc(title)} · ${esc(file)}</summary><p>${esc(help)}</p>
      <small>Пример файла с условными значениями</small>
      <pre style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(JSON.stringify(example,null,2))}</pre>
      </details>`).join("")}
    <p>На Mac ограничьте доступ к файлу своим пользователем. Обновите журнал после сохранения.
      Для переноса из старого <code>live.json</code> подключать источники не требуется.</p>
    </details>`;
}

export const diagnosticButton = () => b("diagnostics", "Проверить подключение", "Radio") +
  (/^Win/i.test(globalThis.navigator?.platform) ? " " + b("windows-update", "Проверить обновления", "History") : "") + sourceHints();

function instructions(harness) {
  const codex = harness === "codex";
  const signIn = !codex ? "o3 agent --menu" : "codex login";
  return `<p>В терминале выполните <code>${versionCommand[harness]}</code>. Если команда недоступна,
    ${codex ? "установите Codex CLI и проверьте PATH или путь DISPATCHER_CODEX" :
      "проверьте установку командой <code>o3 version</code> и доступность O3 в PATH"}.
    Для входа используйте <code>${signIn}</code>.</p>
    <small>Проверка CLI покажет версии программ. ${harness === "o3_claude"
      ? "Для проверки модели Диспетчер отправит один запрос «Reply with exactly OK». Он расходует лимит. Дела и история не передаются. Инструменты отключены."
      : "Проверка каталога запросит список моделей у CLI. Вход и ответ модели она не проверяет."}</small>`;
}

function checkRow(name, result) {
  const text = result.ok ? "Запускается" + (result.version ? " · " + result.version : "") : result.error;
  return `<div class="row wrap between">
    <b>${I(result.ok ? "Check" : "ClockAlert")} ${esc(name)}</b>
    <span>${esc(text)} · ${esc(result.elapsed_ms)} мс</span></div>`;
}

export function diagnosticSummary(report) {
  const {cli, o3, os, app, build, wsl, history, tracker} = report;
  const rows = [[versionCommand[report.harness], cli]];
  if (o3) rows.push(["o3 version", o3]);
  const distro = wsl?.selected;
  const environment = wsl ? (distro ? "WSL · " + distro : "Windows") : os;
  return `<h3>${esc(environment)} · ${esc(app)}</h3>
    ${rows.sort((a, b) => Number(a[1].ok) - Number(b[1].ok)).map(row => checkRow(...row)).join("")}
    <p>Локальные настройки источников</p>
    <small>Переписка · ${history ? "настроена" : "не настроена"}.
      Трекер · ${tracker ? "настроен" : "не настроен"}. Вход в источники не проверялся.</small>
    ${wsl ? `<details><summary>Windows и WSL</summary>
      <p>Доступные дистрибутивы · ${wsl.available.map(esc).join(", ") || "список недоступен"}.</p>
      <p>Для запуска агентов в WSL задайте в PowerShell
      <code>$env:DISPATCHER_WSL_DISTRO = '&lt;имя дистрибутива&gt;'</code> и запустите
      <code>.\\Dispatcher.exe</code> в этом окне. Для возврата задайте значение <code>windows</code>.
      Перед сменой среды остановите Диспетчер. Вход выполняется в выбранной среде.</p></details>` : ""}
    <p><small>Сборка ${esc(build)} · ${new Date().toLocaleTimeString("ru-RU")}</small></p>`;
}

// Construct the clipboard text from a narrow allowlist. Never copy raw JSON,
// command output, errors, account names, WSL distribution names or model IDs.
export function diagnosticText(report, probe) {
  const version = v => /^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(v) ? v : "";
  const check = (command, result) => ({
    command, ok:result.ok === true, version:version(result.version),
    elapsed_ms:Number.isSafeInteger(result.elapsed_ms) ? result.elapsed_ms : null,
  });
  const text = {
    app:version(report.app),
    build:/^[a-f0-9]{16}$/.test(report.build) ? report.build : "",
    os:["windows","macos","linux"].includes(report.os) ? report.os : "",
    wsl:!!report.wsl?.selected,
    checks:[check(versionCommand[report.harness], report.cli)],
  };
  if (report.o3) text.checks.push(check("o3 version", report.o3));
  if (probe?.harness === report.harness) {
    const command = probe.kind === "catalog" ? versionCommand[report.harness].replace("--version","debug models") : "model";
    text.checks.push(check(command, probe));
  }
  return JSON.stringify(text,null,2);
}

export function diagnosticPanel(harness) {
  return `<div id="diagnostic-help">${instructions(harness)}</div>
    <div class="row wrap">
      <button type="button" class="btn" id="diagnostic-check">${I("Radio")}Проверить CLI</button>
      <button type="button" class="btn" id="diagnostic-model">Проверить ${harness === "o3_claude" ? "модель" : "каталог"}</button>
    </div>
    <p id="diagnostic-answer" role="status"></p>
    <div id="diagnostic-result" role="status"></div>
    <div id="diagnostic-support" hidden>
      <button type="button" class="btn smallbtn" id="diagnostic-copy">${I("Copy")}Скопировать отчёт</button>
      <small id="diagnostic-copied" role="status">Только версии, среда, команды, результат и длительность.</small>
    </div>`;
}

export function bindDiagnostics({root, apiRequest, harness, signal}) {
  const get = id => root.querySelector("#diagnostic-" + id);
  const check = get("check"), model = get("model"), copy = get("copy");
  const cli = get("result"), answer = get("answer"), support = get("support"), copied = get("copied");
  let report, probe;
  const name = harnessName({harness});
  const run = async isModel => {
    if (check.disabled || signal?.aborted) return;
    check.disabled = model.disabled = copy.disabled = true;
    const output = isModel ? answer : cli;
    const wait = harness === "o3_claude" ? "Жду ответа модели · до 45 с…" : "Запрашиваю каталог CLI…";
    output.textContent = isModel ? wait : "Проверяю " + name + "…";
    if (isModel) probe = undefined;
    else {
      report = undefined;
      support.hidden = true;
    }
    try {
      const result = await apiRequest(isModel ? "diagnostics/model" : "diagnostics", {harness}, signal);
      if (signal?.aborted || !output.isConnected) return;
      if (isModel) {
        probe = result;
        if (result.kind === "catalog") {
          const selection = result.default_model ? "Выбор модели оставлен за CLI." : result.ok
            ? "Сохранённая модель есть в списке." : "Сохранённой модели нет в списке. Проверьте выбор в настройках модели.";
          output.textContent = `Моделей в каталоге · ${result.count}. ${selection} Запрос модели не отправлялся.`;
        } else {
          const which = result.default_model ? "Модель CLI по умолчанию" : "Сохранённая модель";
          output.textContent = result.ok
            ? `${which} вернула OK за ${result.elapsed_ms} мс. Доступ к источникам проверяется отдельно.`
            : `${which} · нет подтверждения от ${name}. Проверьте CLI, вход и доступ к модели. Если профиль не поддерживает проверку без инструментов, можно продолжить без неё.`;
        }
      } else {
        report = result;
        output.innerHTML = diagnosticSummary(report);
        support.hidden = false;
      }
      copied.textContent = "Только версии, среда, команды, результат и длительность.";
    } catch (error) {
      if (!signal?.aborted) output.textContent = error.message;
    } finally {
      check.disabled = model.disabled = copy.disabled = false;
    }
  };
  check.onclick = () => run(false);
  model.onclick = () => run(true);
  copy.onclick = async () => {
    if (!report || copy.disabled || signal?.aborted) return;
    try {
      await navigator.clipboard.writeText(diagnosticText(report, probe));
      copied.textContent = "Отчёт скопирован.";
    } catch {
      copied.textContent = "Не удалось скопировать отчёт. Проверьте доступ к буферу обмена.";
    }
  };
}

export function showDiagnostics({modal, apiRequest, harness}) {
  modal("Проверить подключение", `<label>Инструмент
    <select id="diagnostic-harness">${harnessOptions(harness)}</select></label>
    <div id="diagnostic-panel"></div>`);
  const dialog = document.getElementById("modal");
  const root = dialog.querySelector("#diagnostic-panel");
  const select = dialog.querySelector("#diagnostic-harness");
  const controller = new AbortController();
  dialog.addEventListener("close", () => controller.abort(), {once:true});
  select.onchange = () => {
    root.innerHTML = diagnosticPanel(select.value);
    bindDiagnostics({root,apiRequest,harness:select.value,signal:controller.signal});
  };
  select.onchange();
}

// Loading a catalog is explicit. Preserve the typed model, including when
// the CLI no longer lists it or belongs to a different account.
export function attachModels({apiRequest, harness}) {
  const dialog = document.getElementById("modal");
  const model = dialog.querySelector("#model-name");
  const level = dialog.querySelector("#model-effort");
  if (!model || !level) return;
  const area = document.createElement("div");
  model.closest("label").after(area);
  if (harness === "o3_claude") {
    area.innerHTML = "<small>Это имена семейств Claude. Конкретную версию определяет выбранный CLI.</small>";
    return;
  }
  area.innerHTML = `<div class="row wrap"><button type="button" class="btn smallbtn">
    ${I("Radio")}Показать модели CLI</button><small role="status"></small></div>`;
  const button = area.querySelector("button");
  const status = area.querySelector("small");
  const picker = document.createElement("select");
  picker.setAttribute("aria-label", "Каталог CLI");
  picker.hidden = true;
  area.append(picker);
  const controller = new AbortController();
  dialog.addEventListener("close", () => controller.abort(), {once:true});
  let models = [];
  const update = () => {
    const entry = models.find(row => row.id === model.value.trim());
    picker.value = entry?.id || "";
    for (const option of level.options) {
      option.disabled = !!(option.value && entry?.efforts.length && !entry.efforts.includes(option.value));
    }
    if (level.selectedOptions[0]?.disabled) level.value = "";
  };
  picker.onchange = () => {
    model.value = picker.value;
    update();
  };
  model.addEventListener("input", update);
  button.onclick = async () => {
    button.disabled = true;
    status.textContent = "Запрашиваю список…";
    try {
      const data = await apiRequest("models", {harness}, controller.signal);
      if (!area.isConnected) return;
      models = data.models;
      picker.replaceChildren(new Option("По умолчанию", ""), ...models.map(row => new Option(row.id, row.id)));
      picker.hidden = false;
      button.textContent = "Обновить";
      status.textContent = "Моделей · " + models.length;
      update();
    } catch (error) {
      status.textContent = error.message + " Можно указать имя вручную.";
    } finally {
      button.disabled = false;
    }
  };
}

const releases = "https://github.com/stAndrei/dispatcher/releases";

export function windowsSummary({current, latest, newer, files}) {
  const available = newer && files.length > 0;
  return `<h3>${available ? "Доступно обновление" : newer ? "Выпуск Windows пока недоступен" :
    "Новых версий нет"}</h3>
    <p>Установлено · ${esc(current)}. Последний выпуск · ${esc(latest)}.</p>
    ${available ? files.map(file => {
      const url = releases + "/download/v" + encodeURIComponent(latest) + "/" + encodeURIComponent(file.name);
      const label = file.name.endsWith(".zip") ? "Скачать ZIP" : "Скачать установщик";
      return `<p><a class="btn" href="${esc(url)}" rel="noreferrer">${label}</a>
        ${file.checksum ? `<a class="btn" href="${esc(url)}.sha256" rel="noreferrer">SHA-256</a>` : ""}</p>
        ${file.digest ? `<code style="overflow-wrap:anywhere">${esc(file.digest)}</code>` : ""}`;
    }).join("") +
    `<p>Перед запуском сверьте SHA-256 командой <code>Get-FileHash -Algorithm SHA256</code>
      с путём к скачанному файлу. Дождитесь завершения поручений, нажмите Ctrl+C в консоли и
      запустите установщик или распакуйте ZIP в новую папку. Журнал SQLite сохранится.</p>` : ""}
    <a href="${releases}" target="_blank" rel="noreferrer">Все выпуски на GitHub ↗</a>`;
}

export async function checkWindows({modal, apiRequest}) {
  modal("Обновление Диспетчера", '<div id="windows-update" role="status">Проверяю выпуск на GitHub…</div>');
  const output = document.getElementById("windows-update");
  const controller = new AbortController();
  document.getElementById("modal").addEventListener("close", () => controller.abort(), {once:true});
  try {
    const data = await apiRequest("windows/update", {}, controller.signal);
    if (output.isConnected) output.innerHTML = windowsSummary(data);
  } catch (error) {
    output.innerHTML = `<p>${esc(error.message)}</p>
      <a href="${releases}" target="_blank" rel="noreferrer">Проверить на GitHub ↗</a>`;
  }
}
