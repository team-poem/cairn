// Real MCP accessibility output, prefix continuity and zero-model replay. Build first.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChromeDevToolsDriver, discover, selectedItemEquals, runScenario, saveSkillFile, loadSkillFile } from '../packages/harness/dist/index.js';
import { resolveCollectionTarget } from '../packages/harness/dist/core/collection.js';

let ids = ['alpha', 'bravo'];
let form = 'links';
const member = (id, position) => {
  const metadata = `aria-posinset="${position}" aria-setsize="-1"`;
  const link = `<a id="${id}" href="/done/${id}" ${form === 'links' ? metadata : ''}>${id}</a>`;
  return form === 'links' ? link : `<li data-resource="${id}" ${metadata}>${link}</li>`;
};
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  if (req.url.startsWith('/done/')) { res.end(`<!doctype html><title>Done</title><h1 data-resource="${req.url.split('/').pop()}">Details</h1>`); return; }
  const content = ids.map((id, index) => member(id, index + 1)).join('');
  res.end(`<!doctype html><title>Feed</title>${form === 'links' ? `<div id="feed">${content}</div>`
    : `<ul id="feed" aria-label="Feed">${content}</ul>`}<script>globalThis.clicks = []; document.addEventListener('click', e => {
      const link = e.target.closest('a'); if (link) { clicks.push(link.id); const clickHistory = JSON.parse(sessionStorage.getItem('prefixClicks') || '[]'); clickHistory.push(link.id); sessionStorage.setItem('prefixClicks', JSON.stringify(clickHistory)); if (location.pathname === '/probe') e.preventDefault();
        else if (${JSON.stringify(form)} === 'roles') {
          e.preventDefault();
          const detail = document.createElement('h1'); detail.textContent = 'Details'; detail.dataset.resource = link.id;
          document.body.append(detail); history.pushState({}, '', link.href);
        } }
    });</script>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const flags = ['--isolated', '--headless', '--viewport=1280x800', '--no-page-id-routing', '--no-usage-statistics'];
const transport = process.env.CAIRN_MCP_ENTRY
  ? { command: process.execPath, args: [process.env.CAIRN_MCP_ENTRY, ...flags] }
  : { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.8.0', ...flags] };
const newDriver = () => new ChromeDevToolsDriver({ ...transport, settle: { idleMs: 50, pollMs: 25, timeoutMs: 500 } });
let driver = newDriver();
const evaluate = source => driver.call('evaluate_script', { function: `() => { ${source} }` });
const directory = await mkdtemp(join(tmpdir(), 'cairn-prefix-'));
let modelCalls = 0;
const mutationClicks = [];
const replayClicks = [];
const savedClicks = async () => JSON.parse((await evaluate("return JSON.parse(sessionStorage.getItem('prefixClicks') || '[]');")).match(/```json\s*([\s\S]*?)\s*```/)[1]);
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
    // Exercise actual dispatch counts, not only an adapter's refusal result.
    for (const update of ['attribute', 'text', 'both', 'transient-prefix']) {
      await driver.goto(`${origin}/probe`);
      const selected = await resolveCollectionTarget(driver, target);
      if (update === 'transient-prefix') {
        await evaluate(`const root = document.querySelector('#feed'), x = root.firstElementChild.cloneNode(true);
          root.insertBefore(x, root.lastElementChild); x.remove();`);
        await assert.rejects(driver.click(selected.target, selected.ref));
      } else {
        await evaluate(`const root = document.querySelector('#feed');
          root.insertAdjacentHTML('beforeend', ${JSON.stringify(member('charlie', 3))});
          const tail = root.lastElementChild;
          if (${JSON.stringify(update)} !== 'text') tail.setAttribute('data-loaded', 'true');
          if (${JSON.stringify(update)} !== 'attribute') document.querySelector('#charlie').firstChild.data = 'Updated C';`);
        await driver.click(selected.target, selected.ref);
      }
      const raw = await evaluate('return clicks;');
      const clicks = JSON.parse(raw.match(/```json\s*([\s\S]*?)\s*```/)[1]);
      assert.deepEqual(clicks, update === 'transient-prefix' ? [] : ['bravo']);
      mutationClicks.push({ form, update, clicks });
    }
    for (const update of ['loading', 'setsize', 'duplicate-initial', 'duplicate-later',
      ...(form === 'links' ? ['relational-class', 'relational-child', 'unrelated'] : [])]) {
      ids = update.startsWith('duplicate') || update.startsWith('relational') || update === 'unrelated'
        ? ['alpha', 'bravo', 'charlie'] : ['alpha', 'bravo'];
      await driver.goto(`${origin}/probe`);
      const declaration = structuredClone(target);
      if (update.startsWith('relational') || update === 'unrelated') {
        await evaluate(`document.querySelector('#feed').insertAdjacentHTML('afterbegin', ${JSON.stringify(member('extra', 1))});`);
        declaration.collection.links.member = ':scope > a:not(#extra), :scope:has(#charlie.active, #charlie > span) > #extra';
      }
      if (update === 'setsize') await evaluate(`[...document.querySelector('#feed').children].forEach(el => el.setAttribute('aria-setsize', '2'));`);
      const duplicate = `document.querySelector('#feed').lastElementChild.setAttribute('aria-posinset', '2');`;
      if (update === 'duplicate-initial') {
        await evaluate(duplicate);
        await assert.rejects(resolveCollectionTarget(driver, declaration));
      } else {
        const bound = await resolveCollectionTarget(driver, declaration);
        if (update === 'duplicate-later') await evaluate(duplicate);
        else if (update === 'loading' || update === 'setsize') await evaluate(`
          const root = document.querySelector('#feed');
          if (${JSON.stringify(update)} === 'loading') root.insertAdjacentHTML('beforeend', '<span id="loading">Loading</span>');
          const marker = document.querySelector('#loading');
          if (marker) { marker.insertAdjacentHTML('beforebegin', ${JSON.stringify(member('charlie', 3))}); marker.remove(); }
          else { root.insertAdjacentHTML('beforeend', ${JSON.stringify(member('charlie', 3))}); [...root.children].forEach(el => el.setAttribute('aria-setsize', '3')); }
        `);
        else await evaluate(`
          const tail = document.querySelector('#charlie');
          if (${JSON.stringify(update)} === 'relational-class') { tail.classList.add('active'); tail.classList.remove('active'); }
          if (${JSON.stringify(update)} === 'relational-child') { const span = document.createElement('span'); tail.append(span); span.remove(); }
          if (${JSON.stringify(update)} === 'unrelated') tail.setAttribute('data-loaded', 'true');
        `);
        if (update.startsWith('duplicate') || update.startsWith('relational')) await assert.rejects(driver.click(bound.target, bound.ref));
        else await driver.click(bound.target, bound.ref);
      }
      const clicks = JSON.parse((await evaluate('return clicks;')).match(/```json\s*([\s\S]*?)\s*```/)[1]);
      assert.deepEqual(clicks, update.startsWith('duplicate') || update.startsWith('relational') ? [] : ['bravo']);
      mutationClicks.push({ form, update, clicks });
    }
    ids = ['alpha', 'bravo'];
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
    const replies = [JSON.stringify({ action: 'click', selection: 'second', reason: 'open the declared second item' }), JSON.stringify({ action: 'done' })];
    await evaluate("sessionStorage.setItem('prefixClicks', '[]');");
    const scenario = await discover('Open the second feed item', { driver, baseUrl: `${origin}/replay`,
      llm: { id: 'scripted', async complete() { return replies.shift() ?? '[]'; } },
      selections: [{ version: 1, id: 'second', target, verify: form === 'links' ? { source: { kind: 'href' }, destination: { kind: 'location' } } : { source: { kind: 'attribute', scope: 'item', attribute: 'data-resource' }, destination: { kind: 'attribute', selector: 'h1', attribute: 'data-resource' } } }] });
    assert.equal(scenario.truncated, undefined, scenario.truncationReason);
    assert.equal((await driver.observe()).execution.finalUrl, `${origin}/done/bravo`);
    assert.deepEqual(await savedClicks(), ['bravo']);
    await saveSkillFile(path, scenario);
    const loaded = await loadSkillFile(path);
    assert.deepEqual(loaded.steps[1].target, target);
    ids = ['charlie', 'alpha', 'bravo'];
    await driver.close();
    driver = newDriver();
    await driver.goto(`${origin}/replay`);
    const bindings = loaded.assertions.filter(assertion => assertion.kind === 'custom').map(assertion => assertion.params);
    await evaluate("sessionStorage.setItem('prefixClicks', '[]');");
    const { result } = await runScenario(loaded, { driver, judgmentKey: 'prefix-fixture', selectedItemEvidence: { bindings }, custom: { second: selectedItemEquals }, reporter: { async emit() {} },
      llm: { id: 'forbidden', async complete() { modelCalls++; throw new Error('Replay called a model'); } } });
    assert.equal(result.verdict.passed, true, JSON.stringify(result));
    assert.equal((await driver.observe()).execution.finalUrl, `${origin}/done/alpha`);
    const clicks = await savedClicks(); assert.deepEqual(clicks, ['alpha']); replayClicks.push({ form, clicks, freshChrome: true });
  }
  assert.equal(modelCalls, 0);
  console.log(JSON.stringify({ forms: ['links', 'roles'], appendClicksBOnce: true, prefixChangesRefused: true,
    virtualWindowRefused: true, freshReplayOpensA: true, modelCalls, mutationClicks, replayClicks }));
} finally {
  await driver.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
