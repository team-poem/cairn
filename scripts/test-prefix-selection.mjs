// Real MCP accessibility output, prefix continuity and zero-model replay. Build first.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChromeDevToolsDriver, runScenario, saveSkillFile, loadSkillFile } from '../packages/harness/dist/index.js';
import { resolveCollectionTarget } from '../packages/harness/dist/core/collection.js';

let ids = ['alpha', 'bravo'];
let form = 'links';
const member = (id, position) => {
  const metadata = `aria-posinset="${position}" aria-setsize="-1"`;
  const link = `<a id="${id}" href="/done/${id}" ${form === 'links' ? metadata : ''}>${id}</a>`;
  return form === 'links' ? link : `<li ${metadata}>${link}</li>`;
};
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  if (req.url.startsWith('/done/')) { res.end('<!doctype html><title>Done</title><h1>Details</h1>'); return; }
  const content = ids.map((id, index) => member(id, index + 1)).join('');
  res.end(`<!doctype html><title>Feed</title>${form === 'links' ? `<div id="feed">${content}</div>`
    : `<ul id="feed" aria-label="Feed">${content}</ul>`}<script>globalThis.clicks = []; document.addEventListener('click', e => {
      const link = e.target.closest('a'); if (link) { clicks.push(link.id); if (location.pathname === '/probe') e.preventDefault(); }
    });</script>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const flags = ['--isolated', '--headless', '--viewport=1280x800', '--no-page-id-routing', '--no-usage-statistics'];
const transport = process.env.CAIRN_MCP_ENTRY
  ? { command: process.execPath, args: [process.env.CAIRN_MCP_ENTRY, ...flags] }
  : { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.8.0', ...flags] };
const driver = new ChromeDevToolsDriver({ ...transport, settle: { idleMs: 50, pollMs: 25, timeoutMs: 500 } });
const evaluate = source => driver.call('evaluate_script', { function: `() => { ${source} }` });
const directory = await mkdtemp(join(tmpdir(), 'cairn-prefix-'));
let modelCalls = 0;
try {
  for (form of ['links', 'roles']) {
    const collection = { ...(form === 'links' ? { links: { scope: '#feed', member: ':scope > a' } }
      : { root: { role: 'list', name: 'Feed' }, itemRole: 'listitem', target: { role: 'link' } }), order: 'dom', index: 1, minCount: 2 };
    const target = { collection };
    ids = ['alpha', 'bravo'];
    await driver.goto(`${origin}/probe`);
    const bound = await resolveCollectionTarget(driver, target);
    await evaluate(`document.querySelector('#feed').insertAdjacentHTML('beforeend', ${JSON.stringify(member('charlie', 3))});`);
    await driver.click(bound.target, bound.ref);
    assert.match(await evaluate('return clicks;'), /\["bravo"\]/, `${form}: append preserves B and dispatches once`);
    for (const mutation of [
      "root.prepend(root.firstElementChild.cloneNode(true))",
      "root.firstElementChild.remove()",
      "root.firstElementChild.replaceWith(root.firstElementChild.cloneNode(true))",
      "root.prepend(root.lastElementChild)",
    ]) {
      await driver.goto(`${origin}/probe`);
      const stale = await resolveCollectionTarget(driver, target);
      await evaluate(`const root = document.querySelector('#feed'); ${mutation};`);
      await assert.rejects(driver.click(stale.target, stale.ref));
      assert.match(await evaluate('return clicks;'), /\[\]/, `${form}: refused before dispatch`);
    }
    await driver.goto(`${origin}/probe`);
    await evaluate("[...document.querySelector('#feed').children].forEach((el, i) => el.setAttribute('aria-posinset', String(i + 41)));");
    await assert.rejects(resolveCollectionTarget(driver, target));
    assert.match(await evaluate('return clicks;'), /\[\]/);
    const path = join(directory, `${form}.skill.json`);
    await saveSkillFile(path, { name: 'Second feed item', wildcards: true,
      steps: [{ kind: 'goto', url: `${origin}/replay` }, { kind: 'click', target }],
      assertions: [{ kind: 'navigated', to: `${origin}/done/*` }] });
    const loaded = await loadSkillFile(path);
    assert.deepEqual(loaded.steps[1].target, target);
    ids = ['charlie', 'alpha', 'bravo'];
    const { result } = await runScenario(loaded, { driver, reporter: { async emit() {} },
      llm: { id: 'forbidden', async complete() { modelCalls++; throw new Error('Replay called a model'); } } });
    assert.equal(result.verdict.passed, true, JSON.stringify(result));
    assert.equal((await driver.observe()).execution.finalUrl, `${origin}/done/alpha`);
  }
  assert.equal(modelCalls, 0);
  console.log(JSON.stringify({ forms: ['links', 'roles'], appendClicksBOnce: true, prefixChangesRefused: true,
    virtualWindowRefused: true, freshReplayOpensA: true, modelCalls }));
} finally {
  await driver.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
