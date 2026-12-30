// Optional DOM integration tests run in their own Node processes. jsdom can
// live outside the checkout (NODE_PATH). No browser profile is opened.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { journal } from "./request-fixture.mjs";

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)("jsdom");
const nativeFetch = globalThis.fetch;
const NativeAbort = globalThis.AbortController;
const $ = selector => document.querySelector(selector);

// Each simulated window needs a fresh app module, even across journals.
let attempt = 0;
export async function runDOM(tasks, scenario, {expectedTrace} = {}) {
  const cleanup = [], errors = [], posts = [];
  let dom;
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", error => errors.push(error));

  async function until(check, label) {
    const end = Date.now() + 8000;
    do {
      if (errors.length) throw errors[0];
      if (await check()) return;
      await delay(20);
    } while (Date.now() < end);
    const status = $(".failure, #cal-feedback, #cal-result, #welcome-message, #toast:not([hidden])");
    throw Error("Не дождались " + label + ". " + (status?.textContent || ""));
  }
  const enabled = el => el && !el.disabled && !el.closest("[inert], dialog:not([open])") &&
    !document.body.classList.contains("busy");
  const active = selector => until(() => enabled($(selector)), selector);
  function click(selector) {
    const el = $(selector);
    assert.ok(enabled(el), "Недоступна кнопка " + selector);
    el.click();
  }

  try {
    const server = await journal({after:fn => cleanup.push(fn)}, {
      binary:process.argv[2], data:{owner:"actor",tasks,meetings:[]},
      env:{PATH:dirname(process.execPath)},
    });
    const base = "http://127.0.0.1:" + server.port;
    globalThis.fetch = async (path, options = {}) => {
      const url = new URL(path, base);
      assert.equal(url.origin, base);
      if (options.body) posts.push({path:url.pathname, body:JSON.parse(options.body)});
      // Node fetch expects a native signal. Dialog listeners use the DOM one.
      let {signal} = options;
      if (signal && !(signal instanceof AbortSignal)) {
        const controller = new NativeAbort();
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", () => controller.abort(), {once:true});
        signal = controller.signal;
      }
      // A long poll from a closed window must not update its replacement.
      const owner = !options.body && url.pathname.includes("/chat/") && dom?.window;
      try {
        return await nativeFetch(url, {...options, signal, redirect:"error"});
      } finally {
        if (owner && !owner.document) await new Promise(() => {});
      }
    };

    // Node imports the local JS modules. Check that the server under test
    // embeds those exact sources, styles, icon and entry page.
    let markup;
    for (const name of await readdir("web")) {
      if (!/\.(js|css|html|svg)$/.test(name)) continue;
      const response = await fetch(name === "index.html" ? "/" : "/" + name);
      assert.ok(response.ok, name);
      const text = await response.text();
      assert.ok(text === await readFile(join("web", name), "utf8"), "Пересоберите сервер для " + name);
      if (name === "index.html") markup = text;
    }

    // A different server port starts with empty localStorage.
    async function launch({demo = false, readOnly = false, reopen = false, hash = reopen ? "" : "#hub"} = {}) {
      dom?.window.close();
      dom = new JSDOM(markup, {url:base + "/" + hash, pretendToBeVisual:true, virtualConsole});
      const {window} = dom;
      if (demo) window.localStorage.setItem("dispatcher-local-journal", JSON.stringify("demo"));
      for (const key of ["document","window","location","history","navigator","localStorage",
        "Event","HTMLElement","HTMLInputElement","Node","AbortController"]) {
        Object.defineProperty(globalThis, key, {value:window[key],configurable:true});
      }
      Object.assign(globalThis, {
        innerWidth:1230, innerHeight:860, CSS:{escape:String},
        requestAnimationFrame:window.requestAnimationFrame.bind(window),
        getComputedStyle:window.getComputedStyle.bind(window),
        ResizeObserver:class {observe(){} disconnect(){} unobserve(){}},
      });
      Object.assign(window.HTMLElement.prototype, {
        scrollTo(){}, scrollIntoView(){}, getAnimations(){return [];},
      });
      Object.assign(window.HTMLDialogElement.prototype, {
        showModal(){this.open = true;},
        close(){
          this.open = false;
          window.setTimeout(() => this.dispatchEvent(new window.Event("close")), 0);
        },
      });
      // Closing a simulated window also clears the app's polling intervals.
      const original = globalThis.setInterval;
      globalThis.setInterval = window.setInterval.bind(window);
      try { await import("../web/app.js?session=" + ++attempt); }
      finally { globalThis.setInterval = original; }
      await active(readOnly ? ".hub-read" : reopen ? "#hub-input, #msg" : "#hub-input");
    }
    async function profile(name, data) {
      const root = join(server.dir, ".config", "dispatcher");
      await mkdir(root, {mode:0o700,recursive:true});
      await writeFile(join(root, name + ".json"), JSON.stringify(data), {mode:0o600});
    }
    await scenario({...server, $, launch, active, until, click, posts, profile});
    assert.deepEqual(errors, []);
    assert.equal(server.sqlite("PRAGMA integrity_check")[0].integrity_check, "ok");
    assert.deepEqual(server.sqlite("PRAGMA foreign_key_check"), []);
    if (expectedTrace) assert.equal(await server.read("trace"), expectedTrace);
    else await assert.rejects(server.read("trace"), {code:"ENOENT"});
  } finally {
    dom?.window.close();
    for (const fn of cleanup.reverse()) await fn();
  }
}
