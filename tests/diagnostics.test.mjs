import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { diagnosticSummary, diagnosticButton } from "../web/diagnostics.js";
import { journal } from "./request-fixture.mjs";

async function fixture(t, error = false) {
  const dir = await mkdtemp(join(tmpdir(), "probe-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const log = join(dir, "calls");
  await writeFile(log, "");
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> "$PROBE_LOG"
[ "$BROWSER" = false ] && [ "$O3_NONINTERACTIVE" = true ] || exit 2
[ "$PROBE_ERROR" = no ] || { echo private-output; echo private-output >&2; exit 127; }
case "$*" in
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
  for(const name of ["history.json","calendar.json","tracker.json"]) assert.ok(help.includes(name));
  assert.match(help,/Не добавляйте токены/);
  assert.doesNotMatch(help,/<form|<script|data-do="(?:save|apply)/);
});
