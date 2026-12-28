// One turn at a time. Never feed an answer back into the microphone.
const dialog = document.querySelector("#voice");
const field = (name) => dialog.querySelector("#voice-" + name);
const bridge = window.webkit?.messageHandlers?.dispatcherVoice;
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const lang = "ru-RU";
let send, speaker, operation, timer, sequence = 0;
let dictating = false;

const errors = {
  "not-allowed": bridge
    ? "Разрешите Диспетчеру доступ к микрофону и распознаванию речи в настройках конфиденциальности macOS."
    : "Разрешите доступ к микрофону в настройках сайта и системы.",
  "service-not-allowed": "Распознавание речи отключено в браузере. Проверьте настройки микрофона.",
  "audio-capture": "Не удалось включить микрофон. Проверьте устройство ввода.",
  "language-unavailable": "Установите русский язык для диктовки в настройках клавиатуры Mac.",
  "language-not-supported": "В этом браузере недоступно распознавание русской речи.",
  network: "Сервис распознавания речи недоступен. Проверьте подключение к сети.",
  "synthesis-failed": "Не удалось прочитать ответ вслух. Проверьте, установлен ли русский голос.",
  unavailable: "Не удалось распознать речь. Проверьте микрофон и настройки диктовки.",
};

function state(name, label, note, toggle = "") {
  dialog.dataset.state = name;
  field("state").textContent = label;
  field("note").textContent = note;
  field("start").hidden = name !== "intro";
  field("toggle").hidden = !toggle;
  field("toggle").textContent = toggle;
  field("end").textContent = name === "intro" ? "Отмена" : "Завершить";
}

function transcript(who, text) {
  field("speaker").textContent = who;
  field("text").textContent = text;
  const copy = dialog.querySelector(".voice-copy");
  copy.scrollTop = who === "Вы" ? copy.scrollHeight : 0;
}

function cancel() {
  clearTimeout(timer);
  const old = operation;
  operation = null;
  if (!old || old.action === "wait") return;
  if (bridge) bridge.postMessage({ action: "cancel", id: old.id });
  else if (old.recognition) old.recognition.abort();
  else if (old.action === "speak") speechSynthesis.cancel();
}

function fail(message) {
  cancel();
  state("error", "Разговор приостановлен", message, "Попробовать снова");
}

function pause(note = "Микрофон выключен. Незаконченная фраза не отправлена.") {
  cancel();
  state("paused", "Пауза", note, "Продолжить");
}

function listen() {
  cancel();
  if (!dialog.open || document.hidden) return closeVoice();
  const id = ++sequence;
  operation = { id, action: "listen" };
  state("starting", "Включаю микрофон…", "Если появится запрос, разрешите доступ к микрофону и распознаванию речи.", "Пауза");
  timer = setTimeout(() => fail(errors.unavailable), 45000);
  try {
    if (bridge) return bridge.postMessage({ action: "listen", id });
    const rec = operation.recognition = new Recognition();
    rec.lang = lang;
    rec.interimResults = true;
    rec.continuous = false;
    rec.onstart = () => receive({ id, type: "ready" });
    rec.onresult = ({ results }) => {
      const parts = Array.from(results);
      const text = parts.map((p) => p[0].transcript).join(" ").trim();
      receive({ id, type: parts.length && parts.every((p) => p.isFinal) ? "final" : "partial", text });
    };
    rec.onend = () => receive({ id, type: "end" });
    rec.onerror = (e) => receive({ id, type: "error", code: e.error });
    rec.start();
  } catch {
    fail(errors.unavailable);
  }
}

function finishPhrase() {
  const turn = operation;
  turn.stopping = true;
  timer = setTimeout(() => fail("Не удалось разобрать фразу. Задайте вопрос ещё раз."), 8000);
  try {
    if (bridge) bridge.postMessage({ id: turn.id, action: "stop" });
    else turn.recognition.stop();
  } catch {
    fail(errors.unavailable);
  }
}

async function ask(text) {
  if ([...text].length > 3000) return fail("Вопрос длиннее 3000 символов. Сформулируйте его короче.");
  const turn = operation = { id: ++sequence, action: "wait" };
  state("waiting", speaker + " готовит ответ…", "Микрофон выключен. Если завершить разговор, ответ появится в чате.");
  let result;
  try {
    result = await send(text);
  } catch {
    if (operation === turn) fail("Проверьте состояние запроса в чате дела.");
    return;
  }
  if (operation !== turn || !dialog.open) return;
  operation = null;
  if (!result?.answer) return fail(result?.error || "Проверьте состояние запроса в чате дела.");
  transcript(speaker, result.answer);
  state("speaking", speaker + " отвечает", "Чтобы задать следующий вопрос, дождитесь конца ответа или нажмите «Перебить».", "Перебить");
  // Read labels instead of URLs. Keep the full, unmodified answer in the chat.
  const spoken = result.answer.replace(/`{3}[\s\S]*?`{3}/g, " Код в чате. ")
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "ссылка в чате")
    .replace(/^[\s#>*-]+(?=\S)/gm, "").replace(/[*`]/g, "").trim();
  speak(spoken || "Ответ в чате.");
}

function speak(text) {
  const id = ++sequence;
  operation = { id, action: "speak" };
  timer = setTimeout(() => fail(errors["synthesis-failed"]), 15000 + text.length * 200);
  try {
    if (bridge) return bridge.postMessage({ id, action: "speak", text });
    // Short utterances avoid Chrome cutting off long answers mid-sentence.
    const chunks = text.match(/.{1,160}(?:\s+|$)|.{1,160}/gs);
    const voice = speechSynthesis.getVoices().find((v) => v.localService && /^ru\b/i.test(v.lang));
    function next() {
      if (operation?.id !== id) return;
      if (!chunks.length) return receive({ id, type: "end" });
      const utterance = new SpeechSynthesisUtterance(chunks.shift());
      utterance.lang = lang;
      if (voice) utterance.voice = voice;
      utterance.onend = next;
      utterance.onerror = () => receive({ id, type: "error", code: "synthesis-failed" });
      speechSynthesis.speak(utterance);
    }
    next();
  } catch {
    fail(errors["synthesis-failed"]);
  }
}

function receive({ id, type, text = "", code }) {
  const turn = operation;
  if (!turn || turn.id !== id || !dialog.open || turn.action === "wait") return;
  if (document.hidden) return closeVoice();
  if (type === "error" && code !== "no-speech") return fail(text || errors[code] || errors.unavailable);
  if (turn.action === "speak") {
    if (type === "end") {
      clearTimeout(timer);
      operation = null;
      listen();
    }
    return;
  }
  if (type === "ready") {
    state("listening", "Слушаю", dictating
      ? "Когда закончите, сделайте паузу. Текст появится в общем поле."
      : "Сделайте паузу в конце вопроса. Фраза отправится автоматически.", "Пауза");
    clearTimeout(timer);
    timer = setTimeout(() => pause("Речи не слышно. Микрофон выключен."), 20000);
  } else if (type === "partial") {
    if (!text.trim()) return;
    transcript("Вы", text);
    if (!turn.stopping) {
      clearTimeout(timer);
      timer = setTimeout(finishPhrase, 1600);
    }
  } else if (type === "final" && text.trim()) {
    cancel();
    transcript("Вы", text.trim());
    if (dictating) {
      const write = send;
      closeVoice();
      write(text.trim());
    } else void ask(text.trim());
  } else {
    pause("Не расслышал вопрос. Микрофон выключен.");
  }
}

export function openVoice(title, onQuestion, assistantName, dictate = false) {
  if (dialog.open) return;
  dictating = dictate;
  send = onQuestion;
  speaker = assistantName;
  field("task").textContent = title;
  transcript("", "");
  const notice = bridge
    ? "Если Mac не поддерживает локальное распознавание речи, звук может обрабатывать Apple."
    : "Браузер может передавать звук и текст ответа в свои речевые сервисы.";
  if (!bridge && !(Recognition && (dictating || window.speechSynthesis && window.SpeechSynthesisUtterance)))
    state("error", "Голосовой режим недоступен", "Откройте обновлённое приложение для macOS или Google Chrome с поддержкой речи.");
  else if (dictating)
    state("intro", "Продиктуйте поручение", "Фраза дополнит черновик. Вы сможете проверить текст перед отправкой. " + notice);
  else
    state("intro", "Задайте вопрос голосом", "После паузы текст вопроса и данные дела получит " + speaker + ". Ответ прозвучит вслух. " + notice);
  dialog.showModal();
}

export function closeVoice() {
  if (!dialog.open) return;
  cancel();
  send = null;
  dialog.close();
  transcript("", "");
  field("task").textContent = "";
}

field("start").onclick = listen;
field("toggle").onclick = () => {
  if (operation?.action === "listen") pause();
  else listen();
};
field("end").onclick = closeVoice;
dialog.addEventListener("cancel", (e) => {
  e.preventDefault();
  closeVoice();
});
window.addEventListener("dispatcher-voice", (event) => receive(event.detail));
window.addEventListener("dispatcher-voice-hide", closeVoice);
window.addEventListener("pagehide", closeVoice);
window.addEventListener("hashchange", closeVoice);
document.addEventListener("visibilitychange", () => { if (document.hidden) closeVoice(); });
