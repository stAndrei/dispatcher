import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { diagnosticSummary, diagnosticButton, diagnosticPanel, bindDiagnostics, diagnosticText } from "../web/diagnostics.js";
import { journal } from "./request-fixture.mjs";

async function fixture(t, error = false) {
  const dir = await mkdtemp(join(tmpdir(), "probe-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const log = join(dir, "calls");
  await writeFile(log, "");
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> "$PROBE_LOG"
[ "$BROWSER" = false ] && [ "$O3_NONINTERACTIVE" = true ] || exit 2
[ -z "$DISPATCHER_DATA" ] && [ -z "$DISPATCHER_PORT" ] || exit 5
[ "$PROBE_ERROR" = no ] || { echo private-output; echo private-output >&2; exit 127; }
case "$*" in
  'agent claude --print '*)
    [ "$CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC" = 1 ] && [ "$CLAUDE_CODE_DISABLE_AUTO_MEMORY" = 1 ] || exit 6
    case "$*" in
      *'--model haiku '*) echo '{"type":"result","subtype":"success","is_error":false,"result":"OK","num_turns":1,"permission_denials":[{}]}' ;;
      *'--model sonnet '*) echo '{"type":"result","subtype":"success","is_error":false,"result":"private-output","num_turns":1,"permission_denials":[]}' ;;
      *'--model opus '*) echo '{"type":"result","subtype":"success","is_error":false,"result":"OK","num_turns":2,"permission_denials":[]}' ;;
      *) echo '{"type":"result","subtype":"success","is_error":false,"result":"OK","extra":"private-output","num_turns":1,"permission_denials":[]}' ;;
    esac ;;
  version) echo 'o3 3.4.5 private-output' ;;
  --version|'agent codex --version'|'agent claude --version') echo 'agent 1.2.3 private-output' ;;
  'debug models'|'agent codex debug models')
    echo '{"private":"private-output","models":[
        {"slug":"hidden","visibility":"hide"},
        {"slug":"inactive","visibility":"list","supported_in_api":false},
        {"slug":"-bad","visibility":"list"},
        {"slug":"../bad","visibility":"list"},
        {"slug":"<tag>","visibility":"list"},
        {"slug":"model-one","visibility":"list","display_name":"private-output",
         "supported_reasoning_levels":[{"effort":"high"},{"effort":"unknown"},{"effort":"high"}]},
        {"slug":"model-one","visibility":"list"}]}' ;;
  *) exit 3 ;;
esac
`;
  for (const file of ["o3","codex"]) await writeFile(join(dir,file), script, {mode:0o700});
  const cli = await journal(t, {codex:join(dir,"codex"),
    env:{PATH:dir,PROBE_LOG:log,PROBE_ERROR:error?"yes":"no"}});
  return {...cli, calls:() => readFile(log,"utf8")};
}

test("Проверка запускает только команды версий выбранного инструмента", async t => {
  const {api,calls} = await fixture(t);
  const before = await api();
  assert.equal(await calls(), "");
  for (const harness of ["codex","o3_codex","o3_claude"]) {
    const report = await api("diagnostics",{harness});
    assert.equal(report.harness,harness);
    assert.equal(report.cli.version,"1.2.3");
    if (harness === "codex") assert.equal(report.o3,null);
    else assert.equal(report.o3.version,"3.4.5");
    assert.doesNotMatch(JSON.stringify(report),/private-output/);
  }
  assert.deepEqual((await calls()).trim().split("\n").sort(),[
    "--version","agent codex --version","agent claude --version","version","version"
  ].sort());
  assert.deepEqual((await api()).data,before.data);
});

test("Диагностика видит четыре локальных профиля и не запускает источники", async t => {
  const {dir, api, calls} = await fixture(t);
  const root = join(dir, ".config", "dispatcher");
  await mkdir(root, {recursive:true});
  const command = join(dir, "probe");
  await writeFile(command, '#!/bin/sh\necho source >> "$PROBE_LOG"\n', {mode:0o700});
  const profiles = {
    history:{command,label:"Чат",links:"https://localhost/pl/"},
    mail:{command,account:"private-reader"},
    tracker:{server:"issues",tool:"issues_search",label:"Задачи",origin:"https://localhost"},
    calendar:{command,account:"private-reader"},
  };
  const inspect = () => api("diagnostics",{harness:"codex"});
  const before = await inspect();
  for (const [key, value] of Object.entries(profiles)) {
    assert.equal(before[key],false);
    await writeFile(join(root,key + ".json"),JSON.stringify(value),{mode:0o600});
  }
  const report = await inspect();
  for (const key of Object.keys(profiles)) assert.equal(report[key],true,key);
  assert.doesNotMatch(JSON.stringify(report),/private-reader|localhost|issues_search|probe-/);
  const summary = diagnosticSummary(report);
  for (const title of ["Переписка","Почта","Трекер","Календарь"]) assert.ok(summary.includes(title));
  assert.equal(summary.match(/Есть профиль/g).length,4);
  assert.match(summary,/Вход в источники не проверялся/);
  assert.doesNotMatch(summary,/Подключено|Доступ есть/);
  assert.equal(await calls(),"--version\n--version\n");
});

test("Каталог двух CLI фильтрует скрытые записи, дубликаты и посторонние ответы", async t => {
  const {api,calls} = await fixture(t);
  for (const harness of ["codex","o3_codex"]) {
    assert.deepEqual(await api("models",{harness}), {
      source:"cli", models:[{id:"model-one",efforts:["high"]}]
    });
  }
  const claude = await api("models",{harness:"o3_claude"});
  assert.equal(claude.source,"aliases");
  assert.deepEqual(claude.models.map(m=>m.id),["opus","sonnet","haiku"]);
  await api("models",{harness:"other"},422);
  await api("diagnostics",{harness:"codex",command:"other"},422);
  assert.equal(await calls(), "debug models\nagent codex debug models\n");
});

test("При ошибке нет автоматического перехода на другой CLI или публикации вывода", async t => {
  const {api,calls}=await fixture(t,true);
  const report=await api("diagnostics",{harness:"codex"});
  assert.equal(report.cli.ok,false);
  assert.doesNotMatch(JSON.stringify(report),/private-output/);
  await api("models",{harness:"o3_codex"},502);
  assert.equal(await calls(), "--version\nagent codex debug models\n");
});

test("В инструкции для WSL экранируются имена и ошибки", () => {
  assert.match(diagnosticButton(),/data-do="diagnostics"/);
  const result=diagnosticSummary({harness:"codex",os:"windows",
    wsl:{selected:"<test>",available:["<name>"]},cli:{ok:false,error:"<fail>",elapsed_ms:8}});
  assert.doesNotMatch(result,/<test>|<name>|<fail>/);
  assert.match(result,/DISPATCHER_WSL_DISTRO/);
});

test("Обёртка WSL сохраняет аргументы и изолирует консультацию", async t => {
  const home = await mkdtemp(join(tmpdir(), "launcher-"));
  t.after(() => rm(home, {recursive:true, force:true}));
  const bin = join(home,".local","bin");
  await mkdir(bin,{recursive:true});
  const stub = '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@"\n';
  await writeFile(join(bin,"codex"),stub,{mode:0o700});
  await writeFile(join(bin,"o3"),stub,{mode:0o700});
  const run = (...args)=>execFileSync("/bin/bash",["windows/launch.sh",...args],
    {env:{HOME:home},encoding:"utf8"}).trim().split("\n");
  assert.deepEqual(run("codex","debug","models").slice(1),["debug","models"]);
  assert.deepEqual(run("o3","agent","claude","--model","a; b").slice(1),["agent","claude","--model","a; b"]);
  const args=["agent","codex","exec","--sandbox","read-only"];
  const [cwd,...actual]=run("o3",...args);
  assert.match(cwd,/\/tmp\/dispatcher\./);
  assert.deepEqual(actual,args);
});

test("Обновление Windows открывает только выбранный вручную файл официального выпуска",async()=>{
  const {windowsSummary}=await import("../web/diagnostics.js");
  const version={current:"1.8.0",latest:"1.10.0",newer:true};
  const summary=windowsSummary({...version, files:[{
    name:"Dispatcher-1.10.0-windows-x64.zip",checksum:true,digest:"a".repeat(64),url:"https://localhost/file"
  }]});
  assert.match(summary,/Доступно обновление/);
  assert.match(summary,/Dispatcher-1\.10\.0-windows-x64\.zip\.sha256/);
  assert.doesNotMatch(summary,/localhost/);
  assert.doesNotMatch(windowsSummary({...version, files:[]}),/Скачать/);
});

test("Инструкции подключения раскрываются локально и не выдают прав на запуск",()=>{
  const help=diagnosticButton();
  for(const name of ["history.json","mail.json","calendar.json","tracker.json"]) assert.ok(help.includes(name));
  assert.match(help,/list_messages/);
  assert.match(help,/mailbox/);
  assert.match(help,/Проверить подключения/);
  assert.match(help,/Не добавляйте токены/);
  assert.doesNotMatch(help,/<form|<script|data-do="(?:save|apply)/);
});

test("Проверка модели строго отделена от чтения журнала и диагностики CLI", async t => {
  const {api,calls,pending} = await fixture(t);
  const selection = await api("chat-selection");
  await api("chat-selection",{...selection,harness:"codex",model:"model-one",effort:""});
  const before = await api(), saved = await api("chat-selection");
  for (const field of ["prompt","model","command","args","thread","history"]) {
    await api("diagnostics/model",{harness:"codex",[field]:"private-output"},422);
  }
  await api("diagnostics/model",{harness:"other"},422);
  assert.equal(await calls(),"");
  for (const harness of ["codex","o3_codex","o3_claude"]) {
    const result = await api("diagnostics/model",{harness});
    const claude = harness === "o3_claude";
    assert.deepEqual(result,{harness,default_model:harness!=="codex",ok:true,elapsed_ms:result.elapsed_ms,
      kind:claude?"response":"catalog",count:claude?null:1});
    assert.ok(Number.isInteger(result.elapsed_ms));
  }
  const args = (await calls()).trim().split("\n");
  assert.equal(args.length,3);
  assert.deepEqual(args.slice(0,2),["debug models","agent codex debug models"]);
  assert.match(args[2],/^agent claude --print .* Reply with exactly OK$/);
  assert.doesNotMatch(args[2],/resume|private-output|Проверить сборку|review|actor/);
  for (const flag of ["--bare","--strict-mcp-config",'--mcp-config {"mcpServers":{}}',
    "--no-session-persistence","--tools  --","--permission-mode dontAsk","--max-turns 1"]) {
    assert.ok(args[2].includes(flag),flag);
  }
  assert.deepEqual((await api()).data,before.data);
  assert.deepEqual(await api("chat-selection"),saved);
  assert.deepEqual(pending(),[]);
});

test("Отсутствие в каталоге, попытка доступа и неверный ответ модели видны при проверке", async t => {
  const {api,calls} = await fixture(t);
  for (const [harness,model] of [["codex","not-listed"],["o3_codex","not-listed"],
      ["o3_claude","sonnet"],["o3_claude","haiku"],["o3_claude","opus"]]) {
    await api("chat-selection",{...await api("chat-selection"),harness,model,effort:""});
    const result = await api("diagnostics/model",{harness});
    assert.equal(result.ok,false);
    assert.doesNotMatch(JSON.stringify(result),/private-output/);
  }
  assert.equal((await calls()).trim().split("\n").length,5);
  const failed = await fixture(t,true);
  await failed.api("diagnostics/model",{harness:"o3_codex"},502);
  const result = await failed.api("diagnostics/model",{harness:"o3_claude"});
  assert.equal(result.ok,false);
  assert.doesNotMatch(JSON.stringify(result),/private-output/);
  assert.equal((await failed.calls()).trim().split("\n").length,2);
});

test("Копирование отчёта не включает имена, учётные записи, произвольные ошибки и внутренние данные",()=>{
  const report={app:"0.4.1",os:"windows",build:"12abcd3456ef7890",harness:"o3_claude",
    cli:{version:"1.2.3",ok:true,elapsed_ms:23,stderr:"private-output"},
    o3:{version:"private-output",ok:false,error:"private-output",elapsed_ms:19},
    wsl:{selected:"private-output",available:["private-output"]},history:"private-output",
    calendar:"private-output",tracker:"private-output",journal:"private-output",token:null};
  const text=diagnosticText(report,{harness:"o3_claude",ok:true,elapsed_ms:134,result:"private-output"});
  assert.doesNotMatch(text,/private-output|history|calendar|tracker|journal|token|stderr/);
  const {checks,wsl}=JSON.parse(text);
  assert.equal(wsl,true);
  assert.deepEqual(checks.map(c=>[c.command,c.ok,c.elapsed_ms]),[
    ["o3 agent claude --version",true,23],["o3 version",false,19],["model",true,134]
  ]);
});

test("Мастер не запускает модель автоматически и позволяет повторить проверку отдельно",async t=>{
  const html=diagnosticPanel("o3_claude"), controls={}, calls=[], copies=[];
  const root={querySelector(selector){
    assert.ok(html.includes('id="'+selector.slice(1)+'"'));
    return controls[selector]??={isConnected:true};
  }};
  assert.match(html,/расходует лимит/);
  for (const harness of ["codex","o3_codex"]) {
    const panel = diagnosticPanel(harness);
    assert.match(panel,/Проверить каталог/);
    assert.match(panel,/Вход и ответ модели она не проверяет/);
    assert.doesNotMatch(panel,/Проверить модель/);
  }
  assert.match(html,/o3 agent --menu/);
  const original=Object.getOwnPropertyDescriptor(globalThis,"navigator");
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{clipboard:{writeText:s=>copies.push(s)}}});
  t.after(()=> original ? Object.defineProperty(globalThis,"navigator",original) : delete globalThis.navigator);
  const controller=new AbortController();
  bindDiagnostics({root,apiRequest:async(path,{harness})=>{
    calls.push(path);
    return path==="diagnostics" ? {harness,cli:{ok:true,elapsed_ms:1}}
      : {harness,ok:calls.length>2,elapsed_ms:30,default_model:true};
  },harness:"o3_claude",signal:controller.signal});
  assert.deepEqual(calls,[]);
  const get=id=>controls["#diagnostic-"+id];
  await get("check").onclick();
  assert.deepEqual(calls,["diagnostics"]);
  assert.equal(get("support").hidden,false);
  await Promise.all([get("model").onclick(),get("model").onclick()]);
  assert.match(get("answer").textContent,/нет подтверждения/);
  await get("model").onclick();
  assert.match(get("answer").textContent,/OK/);
  assert.equal(copies.length,0);
  await get("copy").onclick();
  assert.equal(copies.length,1);
  assert.equal(JSON.parse(copies[0]).checks[1].ok,true);
  navigator.clipboard.writeText = async () => { throw Error("denied"); };
  await get("copy").onclick();
  assert.match(get("copied").textContent,/Не удалось скопировать/);
  controller.abort();
  await get("model").onclick();
  assert.deepEqual(calls,["diagnostics","diagnostics/model","diagnostics/model"]);
});
