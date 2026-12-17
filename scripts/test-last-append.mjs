// Run after building. Exercise actual MCP snapshots and input, not a mocked transport.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import {
  ChromeDevToolsDriver,
  runScenario,
  discover,
  saveSkillFile,
  loadSkillFile,
} from "../packages/harness/dist/index.js";
import { extractFirstJsonObject } from "../packages/harness/dist/core/json.js";

const flags = ["--isolated", "--headless", "--no-page-id-routing", "--no-usage-statistics"];
const driver = new ChromeDevToolsDriver(
  process.env.CAIRN_MCP_ENTRY
    ? { command: process.execPath, args: [process.env.CAIRN_MCP_ENTRY, ...flags] }
    : { command: "npx", args: ["-y", "chrome-devtools-mcp@1.8.0", ...flags] },
);
const server = createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end(`<button onclick="load()">More</button><ul aria-label="Results"></ul>
    <div style="height:2500px"></div><script>
    let list=document.querySelector('ul');
    const add=s=>list.insertAdjacentHTML('beforeend',Array.from(s,c=>'<li><a href="#'+c+'">'+c+'</a></li>').join(''));
    add('ABC');
    window.clicks=[];
    document.onclick=e=>{if(e.target.tagName==='A'){e.preventDefault();clicks.push(e.target.textContent)}};
    function load(){
      if(location.search==='?twice'){
        if(list.children.length<7) add(list.children.length===3?'DE':'FG');
        return;
      }
      if(location.search==='?staged'){ add('D'); return; }
      if(location.search.startsWith('?busy')){
        list.setAttribute('aria-busy','true');
        add('D');
        return;
      }
      add('DEF');
      if(location.search==='?root') list.replaceWith(list.cloneNode(true));
      if(location.search==='?member') list.firstChild.replaceWith(list.firstChild.cloneNode(true));
      if(location.search==='?prepend') list.prepend(list.lastChild);
    }
    if(location.search==='?twice'){
      list.style.cssText='position:fixed;top:40px';
      document.querySelector('div').style.height='15000px';
      addEventListener('scroll',load);
    } else addEventListener('scroll',load,{once:true});
    </script>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = "http://127.0.0.1:" + server.address().port + "/";
const rule = {
  root: { role: "list", name: "Results" },
  itemRole: "listitem",
  target: { role: "link" },
  order: "dom",
  from: "last-append",
};
const clicks = async () =>
  extractFirstJsonObject(await driver.call("evaluate_script", { function: "()=>({clicks:window.clicks})" })).clicks;
async function learn(change, actions, beforeSelection) {
  const answers = [...actions, { action: "click", selection: "new" }, { action: "done" }];
  return discover("Load more and open the second new result", {
    driver,
    baseUrl: baseUrl + "?" + change,
    maxSteps: 6,
    selections: [{ version: 1, id: "new", target: { collection: { ...rule, index: 1, minCount: 2 } } }],
    llm: {
      id: "script",
      complete: async () => {
        const next = answers.shift();
        if (next?.selection) await beforeSelection?.();
        return JSON.stringify(next ?? { action: "done" });
      },
    },
  });
}

async function roundTrip(change, second, expected) {
  const scroll = { action: "scroll", direction: "down" };
  const learned = await learn(change, [scroll, second]);
  assert.deepEqual(await clicks(), [expected]);
  const dir = await mkdtemp(join(tmpdir(), "cairn-append-"));
  try {
    const path = join(dir, "results.skill.json");
    await saveSkillFile(path, learned);
    const saved = await loadSkillFile(path);
    assert.deepEqual(
      saved.steps.map((s) => s.kind),
      ["goto", "scroll", second.action, "click"],
    );
    assert.deepEqual(saved.steps.at(-1).target.collection, { ...rule, index: 1, minCount: 2 });
    const { result } = await runScenario(saved, {
      driver,
      reporter: { emit: async () => {} },
      llm: {
        id: "forbidden",
        complete: async () => {
          throw Error("model called on replay");
        },
      },
    });
    assert.equal(result.usage.llmCalls, 0);
    assert.deepEqual(
      result.evidence.execution.actions.map((a) => a.ok && !a.skipped),
      [true, true, true, true],
    );
    assert.deepEqual(await clicks(), [expected]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

try {
  for (const change of ["busy", "busy-replaced", "busy-still"]) {
    await learn(change, [{ action: "click", role: "button", text: "More" }], async () => {
      await driver.call("evaluate_script", {
        function: `() => {
        if(location.search==='?busy-replaced') list.firstChild.replaceWith(list.firstChild.cloneNode(true));
        if(location.search!=='?busy-still') list.removeAttribute('aria-busy');
        add('E');
      }`,
      });
    });
    assert.deepEqual(await clicks(), change === "busy" ? ["E"] : [], change);
  }
  await roundTrip("twice", { action: "scroll", direction: "down" }, "G");
  // Release the delayed render on the wait's text poll instead of a timer.
  // The real driver still reads every element and dispatches the click.
  const snapshot = driver.snapshot.bind(driver);
  let releases = 0;
  driver.snapshot = async (options) => {
    if (options === undefined) {
      const raw = await driver.call("evaluate_script", {
        function: `() => {
        if(location.search !== '?staged' || list.children.length !== 4) return {};
        add('EF');
        document.querySelector('button').textContent = 'Ready';
        return {released:true};
      }`,
      });
      if (extractFirstJsonObject(raw)?.released) releases++;
    }
    return snapshot(options);
  };
  try {
    await roundTrip("staged", { action: "waitFor", until: { text: "Ready" } }, "E");
    assert.equal(releases, 2);
  } finally {
    driver.snapshot = snapshot;
  }
  console.log("last-append: busy list, waitFor and two-scroll discovery, file save/load and replay passed");
  for (const load of [
    { kind: "click", target: { role: "button", text: "More" } },
    { kind: "scroll", direction: "down" },
  ]) {
    for (const [index, change] of [
      [0, ""],
      [1, ""],
      [0, "root"],
      [0, "member"],
      [0, "prepend"],
    ]) {
      const steps = [
        { kind: "goto", url: baseUrl + "?" + change },
        load,
        { kind: "click", target: { collection: { ...rule, index, minCount: index + 1 } } },
      ];
      const { result } = await runScenario(
        { name: "append", steps, assertions: [] },
        { driver, reporter: { emit: async () => {} } },
      );
      assert.deepEqual(
        await clicks(),
        change ? [] : [index ? "E" : "D"],
        JSON.stringify(result.evidence.execution.actions),
      );
      assert.equal(result.evidence.execution.actions[1]?.ok, true);
    }
  }
  const answers = [
    { action: "click", role: "button", text: "More" },
    { action: "click", selection: "new" },
    { action: "done" },
  ];
  const plan = await discover("Load more and open the first new result", {
    driver,
    baseUrl,
    selections: [{ version: 1, id: "new", target: { collection: { ...rule, index: 0, minCount: 1 } } }],
    llm: { id: "script", complete: async () => JSON.stringify(answers.shift() ?? { action: "done" }) },
  });
  assert.deepEqual(await clicks(), ["D"], JSON.stringify(plan));
  console.log("last-append: click, scroll, invalidation and discovery passed");
} finally {
  await driver.close();
  server.close();
}
