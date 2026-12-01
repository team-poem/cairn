// Build first. Exercises production MCP snapshots and browser dispatch for both collection forms.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChromeDevToolsDriver, discover, saveSkillFile, loadSkillFile, runScenario, selectedItemEquals } from '../packages/harness/dist/index.js';
import { resolveCollectionTarget } from '../packages/harness/dist/core/collection.js';

let ids = ['alpha', 'bravo'];
const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  res.setHeader('Content-Type', 'text/html');
  if (req.url.startsWith('/post/')) {
    res.end(`<!doctype html><title>Post</title><h1>Post</h1><main id="post" data-id="${req.url.split('/').pop()}"></main>`);
    return;
  }
  const role = req.url.startsWith('/role');
  const members = ids.map((id, i) => role
    ? `<li data-id="${id}" aria-posinset="${i + 1}" aria-setsize="-1"><a href="/post/${id}" onclick="event.preventDefault(); history.pushState({}, '', this.href); document.body.innerHTML='<h1>Post</h1><main id=post data-id=${id}></main>'">${id}</a></li>`
    : `<a data-id="${id}" aria-posinset="${i + 1}" aria-setsize="-1" href="/post/${id}">${id}</a>`).join('');
  res.end(`<!doctype html><title>Feed</title>${role ? '<ul id="feed" aria-label="Feed">' : '<div id="feed">'}${members}${role ? '</ul>' : '</div>'}`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const flags = ['--isolated', '--headless', '--viewport=1280x800', '--no-page-id-routing', '--no-usage-statistics'];
const transport = process.env.CAIRN_MCP_ENTRY
  ? { command: process.execPath, args: [process.env.CAIRN_MCP_ENTRY, ...flags] }
  : { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.8.0', ...flags] };
const driver = new ChromeDevToolsDriver({ ...transport, settle: { idleMs: 50, pollMs: 25, timeoutMs: 1500 } });
const directory = await mkdtemp(join(tmpdir(), 'cairn-prefix-'));
let clicks = 0, modelCalls = 0;
const originalCall = driver.call;
driver.call = async function (name, ...args) {
  if (name === 'click') clicks++;
  return originalCall.call(this, name, ...args);
};
const evaluate = source => driver.call('evaluate_script', { function: `() => { ${source} }` });
const noModel = { id: 'forbidden', complete: async () => { modelCalls++; throw new Error('replay called a model'); } };
try {
  for (const form of ['role', 'links']) {
    const collection = form === 'role'
      ? { root: { role: 'list', name: 'Feed' }, itemRole: 'listitem', target: { role: 'link' }, order: 'dom', index: 1, minCount: 2 }
      : { links: { scope: '#feed', member: ':scope > a' }, order: 'dom', index: 1, minCount: 2 };
    const target = { collection };
    const fresh = async () => { ids = ['alpha', 'bravo']; clicks = 0; await driver.goto(`${origin}/${form}`); };
    await fresh();
    const bound = await resolveCollectionTarget(driver, target);
    await evaluate(`const root = document.querySelector('#feed'); const tail = root.lastElementChild.cloneNode(true); tail.removeAttribute('aria-posinset'); tail.setAttribute('data-id','charlie'); const link = tail.matches('a') ? tail : tail.querySelector('a'); link.textContent = 'charlie'; link.href = '/post/charlie'; root.append(tail);`);
    await driver.click(bound.target, bound.ref);
    assert.equal(clicks, 1, `${form}: append dispatches once`);
    assert.match(await evaluate('return location.pathname;'), /post\/bravo/);

    for (const change of [
      'root.prepend(first.cloneNode(true));',
      'first.remove();',
      'first.replaceWith(first.cloneNode(true));',
      'root.prepend(root.lastElementChild);',
      'first.remove(); root.prepend(first);',
    ]) {
      await fresh();
      const stale = await resolveCollectionTarget(driver, target);
      await evaluate(`const root = document.querySelector('#feed'), first = root.firstElementChild; ${change}`);
      await assert.rejects(driver.click(stale.target, stale.ref));
      assert.equal(clicks, 0, `${form}: changed prefix dispatches nothing`);
    }
    await fresh();
    await evaluate("[...document.querySelector('#feed').children].forEach((el,i) => el.setAttribute('aria-posinset', String(41+i)));");
    await assert.rejects(resolveCollectionTarget(driver, target));
    assert.equal(clicks, 0);

    await fresh();
    const verify = form === 'links'
      ? { source: { kind: 'href' }, destination: { kind: 'location' } }
      : { source: { kind: 'attribute', scope: 'item', attribute: 'data-id' }, destination: { kind: 'attribute', selector: '#post', attribute: 'data-id' } };
    const replies = [JSON.stringify({ action: 'click', selection: 'second', reason: 'Open the declared member' }), JSON.stringify({ action: 'done' })];
    const scenario = await discover('Open the second member', { driver, baseUrl: `${origin}/${form}`,
      llm: { id: 'scripted', complete: async () => replies.shift() ?? '[]' },
      selections: [{ version: 1, id: 'second', target, verify }] });
    assert.equal(scenario.truncated, undefined, scenario.truncationReason);
    const path = join(directory, `${form}.skill.json`);
    await saveSkillFile(path, scenario);
    assert.doesNotMatch(await readFile(path, 'utf8'), /bravo|cairn-collection:/);
    const loaded = await loadSkillFile(path);
    assert.deepEqual(loaded.steps.find(step => step.kind === 'click').target, target);
    ids = ['charlie', 'alpha', 'bravo']; clicks = 0;
    const bindings = loaded.assertions.filter(assertion => assertion.kind === 'custom').map(assertion => assertion.params);
    const { result } = await runScenario(loaded, { driver, llm: noModel, reporter: { emit: async () => {} }, judgmentKey: 'prefix-v1',
      selectedItemEvidence: { bindings }, custom: { second: selectedItemEquals } });
    assert.equal(result.verdict.passed, true, JSON.stringify(result.verdict));
    assert.equal(clicks, 1);
    assert.equal(modelCalls, 0);
    assert.match(await evaluate('return location.pathname;'), /post\/alpha/);
    console.log(`${form}: append, stale prefix, virtualized window, discovery/save/load and fresh zero-model replay passed`);
  }
} finally {
  await driver.close();
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
