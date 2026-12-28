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
    <small>Диспетчер проверит версии локальных программ. Вход, соединение с моделью и доступ к данным проверяются отдельно.</small>`;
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

export function showDiagnostics({modal, apiRequest, harness}) {
  modal("Проверить подключение", `<label>Инструмент
    <select id="diagnostic-harness">${harnessOptions(harness)}</select></label>
    <div id="diagnostic-help">${instructions(harness)}</div>
    <div id="diagnostic-result" role="status"></div>`,
    '<button type="button" class="btn primary" id="diagnostic-check">Проверить</button>');
  const dialog = document.getElementById("modal");
  const select = dialog.querySelector("#diagnostic-harness");
  const output = dialog.querySelector("#diagnostic-result");
  const button = dialog.querySelector("#diagnostic-check");
  const controller = new AbortController();
  dialog.addEventListener("close", () => controller.abort(), {once:true});
  select.onchange = () => {
    output.textContent = "";
    dialog.querySelector("#diagnostic-help").innerHTML = instructions(select.value);
  };
  button.onclick = async () => {
    const selected = select.value;
    select.disabled = button.disabled = true;
    output.textContent = "Проверяю " + harnessName({harness:selected}) + "…";
    try {
      const report = await apiRequest("diagnostics", {harness:selected}, controller.signal);
      if (output.isConnected) output.innerHTML = diagnosticSummary(report);
    } catch (error) {
      output.textContent = error.message;
    } finally {
      select.disabled = button.disabled = false;
      button.textContent = "Проверить ещё раз";
    }
  };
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
