import {esc, I} from "./actions.js";
import {harnessName, harnessOptions} from "./workflow.js";
import {bindDiagnostics, diagnosticPanel} from "./diagnostics.js";

const steps = [
  ["agent","Агент","Sparkles"], ["sources","Источники","Radio"], ["history","История","History"],
  ["calendar","Календарь","CalendarDays"], ["priorities","Важное","Star"],
];
const setupCommand = () => /^Win/i.test(navigator.platform) ? '.\\Dispatcher.exe setup'
  : /^Mac/i.test(navigator.platform) ? '/Applications/Dispatcher.app/Contents/MacOS/dispatcher setup'
  : 'dispatcher setup';

export function candidates(tasks, pinned, projects) {
  const open = tasks.filter(t => ![3,5].includes(t.status));
  const names = new Map([...pinned, ...projects.map(p => p.name)].map(name => [name, 0]));
  for (const t of open) {
    if (t.details.project || t.project_id || t.tag) names.set(t.project, (names.get(t.project) || 0) + 1);
  }
  const selected = new Set(pinned);
  const compare = (a,b) => Number(selected.has(b)) - Number(selected.has(a));
  const labels = [...names].sort(([a, x],[b, y]) => compare(a,b) || y - x || a.localeCompare(b,"ru"));
  open.sort((a,b) => Number(!!b.star) - Number(!!a.star) || compare(a.project,b.project) ||
    (a.due || "z").localeCompare(b.due || "z") || (a.tier || 4) - (b.tier || 4));
  return {labels, open};
}

export function onboarding({setup, nav, button, get, show, waiting, announce, active, signal,
  apiRequest, envelope, leave, history, tracker, reload}) {
  let step, panel, changed = false;
  const next = text => button("continue",text,"ArrowRight","primary");
  const skip = () => button("skip","Пропустить","","quiet");
  const heading = title => '<h3 tabindex="-1">' + title + '</h3>';
  function navigation(id) {
    step = id;
    nav.hidden = false;
    nav.innerHTML = steps.map(([key,name,icon]) =>
      `<button type="button" data-step="${key}" ${id===key?'aria-current="step"':""}>${I(icon)}${name}</button>`).join("");
    for (const el of nav.querySelectorAll("button")) el.onclick = () => open(el.dataset.step);
  }
  function page(body, footer, to) {
    show(body, footer);
    navigation(step);
    if (get("skip")) get("skip").onclick = () => leave();
    if (get("continue")) get("continue").onclick = () => open(to);
  }
  function open(id) {
    if (!active() || nav.inert || id === step) return;
    if (changed && !confirm("Перейти к другому шагу без сохранения выбора?")) return;
    changed = false;
    panel?.abort();
    step = id;
    if (setup.readOnly && id !== "agent") {
      page(heading("Включён режим «Только чтение»") +
        "<p>Для импорта, подключения источников и выбора важных дел откройте «Настройки → Доступ» и выберите «Действия». При смене режима временный чат закроется.</p>",
        skip()+button("access","Открыть настройки","Radio","primary"));
      get("access").onclick = () => leave("health");
      return;
    }
    if (id === "history") return history();
    if (id === "agent") return agent();
    if (id === "sources") return sources();
    if (id === "calendar") return calendar();
    return priorities();
  }
  // A change of step never repeats a remote call or an unconfirmed write.
  async function run(text, work, write = false) {
    if (!active() || nav.inert) return;
    waiting(true, write);
    announce(text);
    try {
      const message = await work();
      if (active()) announce(message);
    } catch (error) {
      if (!active()) return;
      announce(error.message || "Проверьте соединение.", true);
      if (write && !error.status) {
        announce("Не удалось подтвердить запись. Закройте мастер и обновите журнал перед повтором.", true);
        get("stage").querySelectorAll("button").forEach(el => el.disabled = true);
        for (const id of ["save", "continue"]) get(id)?.setAttribute("data-uncertain", "");
      }
    } finally {
      if (active()) {
        waiting(false);
        if (get("save") && !get("save").onclick) get("save").disabled = true;
      }
    }
  }

  function agent() {
    const current = setup.snapshot().selection;
    const selected = current.harness || "codex";
    page(heading("Кому поручать работу?") +
      `<p>Можно вести журнал без агента. Выбор действует для следующих поручений.</p>
      ${setup.readOnly ? '<small class="welcome-warning">Режим «Только чтение». Для загрузки истории потребуются «Действия».</small>' : ""}
      <div class="welcome-source">
        <label>Способ запуска<select id="welcome-harness">${harnessOptions(selected)}</select></label>
        <div class="row between wrap"><small id="welcome-agent-state"></small>
          ${button("use","Выбрать агента","Check","smallbtn")}</div>
      </div><section id="welcome-diagnostics"></section>`,
      skip()+next("К источникам"), "sources");
    const select = get("harness"), use = get("use"), root = get("diagnostics");
    function update() {
      panel?.abort();
      panel = new AbortController();
      const harness = select.value;
      use.disabled = harness === selected;
      changed = !use.disabled;
      get("continue").textContent = changed ? "Выбрать и продолжить" : "К источникам";
      get("agent-state").textContent = use.disabled
        ? "Выбран " + harnessName(current) + " · " + (current.model || "модель CLI")
        : "Сейчас выбран " + harnessName(current) + ". После смены будет выбрана модель CLI.";
      root.innerHTML = diagnosticPanel(harness);
      bindDiagnostics({root, apiRequest, harness, signal:panel.signal});
    }
    select.onchange = update;
    const save = async (advance) => {
      await run("Сохраняю выбор…", async () => {
        await setup.select(select.value, current.version);
        if (active()) agent();
        return "Способ запуска сохранён. Теперь можно проверить подключение.";
      }, true);
      if (advance && !changed) open("sources");
    };
    use.onclick = () => save(false);
    get("continue").onclick = () => changed ? save(true) : open("sources");
    update();
  }

  function sourceHelp() {
    return `<details class="setup-help"><summary>Как создать профили MCP</summary>
      <p>Войдите в нужные сервисы. В терминале запустите мастер из установленной версии. В Windows перейдите в папку с Dispatcher.exe.</p>
      <code>${esc(setupCommand())}</code>
      <p>Для выпуска 0.4.2 и при запуске из исходников выполните <code>cargo run --locked -- setup</code> в папке проекта.</p>
      <ol><li>Для переписки укажите путь к программе MCP, аргументы, название и начало ссылки на сообщение.</li>
      <li>Для календаря нужны путь, аргументы и идентификатор <code>user.id</code> из <code>whoami</code>.</li>
      <li>Для трекера укажите имя сервера в O3 · Codex и метод поиска с окончанием <code>_search</code>.</li>
      <li>Для сверки ссылок выберите вид источника, укажите хост, путь и аргументы сервера MCP. Профиль <code>evidence.json</code> используется при проверке дел.</li></ol>
      <p>Подтвердите создание нужных файлов и нажмите «Обновить профили». Существующие профили можно изменить в домашней папке <code>.config/dispatcher</code>. Пароли и токены сюда не вводите.</p>
    </details>`;
  }
  function sources() {
    const {label, trackerLabel, evidenceProfiles} = setup.snapshot();
    const missing = file => "Проверьте " + file + ".json";
    page(heading("Что подключить?") +
      `<p>Профили читаются с этого компьютера. Проверяйте нужные подключения по одному. Без MCP можно загрузить файл и вести календарь вручную.</p>
      <div class="setup-list">
        <div><span><b>Переписка</b><small>${label ? esc(label)+" · профиль найден" : missing("history")}</small></span>
          ${button("check-login","Проверить вход","Radio","smallbtn")}</div>
        <div><span><b>Трекер задач</b><small>${trackerLabel ? esc(trackerLabel)+" · профиль найден" : missing("tracker")}</small></span>
          ${button("issues","Выбрать задачи","Ticket","smallbtn")}</div>
        <div><span><b>Календарь</b><small id="welcome-calendar-state">Читаю профиль…</small></span>
          ${button("meetings","К расписанию","CalendarDays","smallbtn")}</div>
        <div><span><b>Проверка ссылок</b><small>${evidenceProfiles ? "Подключений в профиле · "+evidenceProfiles : missing("evidence")}</small></span>
          <small>В карточке нажмите «Проверить»</small></div>
      </div>${sourceHelp()}`,
      button("refresh","Обновить профили","RefreshCw")+next("К истории"), "history");
    const state = get("calendar-state");
    apiRequest("calendar",undefined,signal).then(info => {
      state.textContent = info.configured ? "Профиль найден" : missing("calendar");
      if (state.isConnected && !label && !trackerLabel && !info.configured) get("stage").querySelector("details").open = true;
    }).catch(error => { state.textContent = error.message; });
    get("check-login").onclick = () => run("Проверяю вход без загрузки сообщений…", async () => {
      const info = await apiRequest("history/check",envelope,signal);
      return "Вход подтверждён · " + info.account + ". Во вкладке «История» выберите «Из переписки».";
    });
    get("issues").onclick = () => leave(undefined,tracker);
    get("meetings").onclick = () => open("calendar");
    get("refresh").onclick = () => run("Читаю локальные профили…", async () => {
      await reload();
      if (active()) sources();
      return "Профили обновлены. Проверьте вход отдельно.";
    });
  }

  function calendar() {
    const {day} = setup.snapshot();
    page(heading("Расписание на день") +
      `<p>Для загрузки встреч нужен профиль calendar.json. Диспетчер сверит владельца календаря, затем обновит выбранный день в журнале. Приглашения не отправляются.</p>
      <div class="welcome-source">
        <small id="welcome-calendar-state">Читаю профиль…</small>
        <label>Дата по Москве<input type="date" id="welcome-day" required min="1900-01-01" max="2200-12-31" value="${esc(day)}"></label>
        <div class="row wrap">${button("sync","Загрузить день","RefreshCw")}
        ${button("local","Открыть календарь","CalendarDays","smallbtn")}</div>
      </div>${button("profiles","Настроить источники","Radio","smallbtn")}`,
      skip()+next("Выбрать важное"), "priorities");
    const state = get("calendar-state"), sync = get("sync"), date = get("day");
    sync.disabled = true;
    apiRequest("calendar",undefined,signal).then(info => {
      sync.disabled = !info.configured;
      state.textContent = !info.configured ? "Профиль не найден. Доступен местный календарь." :
        "Профиль найден · " + (info.auto ? "открытый календарь обновляется раз в минуту" : "обновление по кнопке");
    }).catch(error => { state.textContent = error.message; });
    get("profiles").onclick = () => open("sources");
    get("local").onclick = () => { if (date.reportValidity()) leave("calendar/"+date.value); };
    sync.onclick = () => {
      if (!date.reportValidity()) return;
      const day = date.value;
      return run("Сверяю учётную запись и загружаю встречи…", async () => {
        await apiRequest("calendar",{scope:envelope,operation:{action:"sync",day,automatic:false}},signal);
        await reload();
        return "Расписание обновлено за " + day.split("-").reverse().join(".") + ".";
      }, true);
    };
  }

  function priorities() {
    page(heading("Важные проекты и дела") +
      `<p>Закрепите проекты в начале раздела «Проекты». Отметьте отдельные дела звёздочкой для списка «Сегодня → Важные».</p>
      <div id="welcome-focus"></div>`, skip()+button("save","Сохранить и закончить","Check","primary"));
    const area = get("focus"), save = get("save");
    save.disabled = true;
    run("Открываю проекты…",async () => {
      const {projects,version} = await apiRequest("projects",undefined,signal);
      if (!active()) return;
      const snapshot = setup.snapshot();
      const pinned = new Set(snapshot.pinned);
      const {labels,open} = candidates(snapshot.tasks,pinned,projects);
      const stars = new Map();
      area.innerHTML = `<strong>Проекты</strong>
        <div class="setup-options">${labels.map(([name,n],i) =>
          `<label><input type="checkbox" data-pin="${i}" ${pinned.has(name)?"checked":""}>
            <span><bdi>${esc(name)}</bdi> · ${n}</span></label>`).join("") ||
          "<small>Добавьте проект Git в настройках или укажите проект в карточке дела.</small>"}</div>
        <div class="row between wrap"><strong>Открытые дела · ${open.length}</strong><small id="welcome-total"></small></div>
        ${open.length ? `<input type="search" id="welcome-query" aria-label="Найти дело или проект" placeholder="Название, номер или проект">
        <div class="setup-options" id="welcome-options"></div>` :
          "<small>Загрузите историю или создайте дело в журнале. Выбрать важное можно в любой момент.</small>"}
        <small>В начале списка — важные дела, затем дела закреплённых проектов и ближайшие сроки. Статусы и отсрочки сохранятся.</small>
        ${button("project-settings","Добавить проект Git в настройках","Folders","smallbtn")}`;
      const options = get("options");
      const starred = t => stars.get(t.id) ?? t.star;
      const count = () => {
        get("total").textContent = "Отмечено · " + open.filter(starred).length;
        changed = stars.size > 0 || pinned.size !== snapshot.pinned.length || snapshot.pinned.some(name => !pinned.has(name));
        get("project-settings").textContent = changed ? "Сохранить и перейти к проектам Git" : "Добавить проект Git в настройках";
      };
      const draw = () => {
        count();
        if (!options) return;
        const q = get("query").value.trim().toLowerCase();
        const sorted = open.map((t,i) => ({t,i})).filter(({t}) =>
          [t.title,t.code,t.project,t.no].some(value => String(value || "").toLowerCase().includes(q)));
        sorted.sort(({t:a},{t:b}) => Number(!!b.star)-Number(!!a.star) ||
          Number(pinned.has(b.project))-Number(pinned.has(a.project)));
        options.innerHTML = sorted.map(({t,i}) =>
          `<label><input type="checkbox" data-star="${i}" ${starred(t)?"checked":""}>
          <span><bdi>${esc(t.title)}</bdi><small>№ ${esc(t.no)} · ${esc(t.project)}${t.due?" · "+esc(t.due):""}${t.snooze?" · отложено":""}</small></span></label>`).join("") ||
          "<small>Нет совпадений</small>";
      };
      if (options) get("query").oninput = draw;
      area.onchange = ({target}) => {
        const {star,pin} = target.dataset;
        if (pin != null) {
          const [label] = labels[pin];
          if (target.checked) pinned.add(label); else pinned.delete(label);
          draw();
        }
        if (star != null) {
          const t = open[star];
          if (target.checked === t.star) stars.delete(t.id); else stars.set(t.id,target.checked);
          count();
        }
      };
      draw();
      save.disabled = false;
      async function finish(to) {
        if (!changed) return leave(to);
        let saved = false;
        await run("Сохраняю выбор…",async () => {
          await apiRequest("priorities", {journal_key:envelope.journal_key, agent_version:envelope.agent_version,
            rev:envelope.rev, project_version:version, projects:[...pinned], stars:Object.fromEntries(stars)},signal);
          saved = true;
        },true);
        if (saved) leave(to || (open.some(starred) ? "important" : "projects"));
      }
      save.onclick = () => finish();
      get("project-settings").onclick = () => finish("health");
    });
  }

  signal.addEventListener("abort", () => panel?.abort(), {once:true});
  return {open,navigation};
}
