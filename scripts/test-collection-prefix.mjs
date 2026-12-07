// Exercise the built-in driver's real Chrome/MCP observation, guard and click.
// Build first. CAIRN_MCP_ENTRY can point to an installed 1.8.0 entry for offline runs.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChromeDevToolsDriver, discover, loadSkillFile, runScenario, saveSkillFile, selectedItemEquals } from '../packages/harness/dist/index.js';
import { resolveCollectionTarget } from '../packages/harness/dist/core/collection.js';
import { extractFirstJsonObject } from '../packages/harness/dist/core/json.js';
import { checkContinuity } from './collection-prefix-continuity.mjs';

const flags = ['--isolated', '--headless', '--viewport=1280x800', '--no-page-id-routing', '--no-usage-statistics'];
const transport = process.env.CAIRN_MCP_ENTRY
  ? { command: process.execPath, args: [process.env.CAIRN_MCP_ENTRY, ...flags] }
  : { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.8.0', ...flags] };
const driver = new ChromeDevToolsDriver(transport);
const evaluate = source => driver.call('evaluate_script', { function: `() => { ${source} }` });
const link = id => `<a href="#${id}">${id}</a>`;
const card = (id, position) => `<li aria-posinset="${position}" aria-setsize="-1">${link(id)}</li>`;
const list = (a = 1, b = 2) => `<ul id="feed" aria-label="Feed">${card('A', a)}${card('B', b)}</ul>`;
const links = { links: { scope: '#feed', member: ':scope > li', action: 'a[href]' } };
const roles = { root: { role: 'list', name: 'Feed' }, itemRole: 'listitem', target: { role: 'link' } };
const direct = { links: { scope: '#feed', member: ':scope > a[href]' } };
const target = form => ({ collection: { ...form, order: 'dom', index: 1, minCount: 2 } });
const bind = form => resolveCollectionTarget(driver, target(form));
const noPrefix = error => ['incomplete', 'unsupported', 'missing'].includes(error?.code);

async function reset(markup) {
  await driver.goto('about:blank');
  await evaluate(`document.body.innerHTML = ${JSON.stringify(markup)};
    window.clicked = [];
    document.body.onclick = event => {
      event.preventDefault();
      window.clicked.push(event.target.textContent);
    };`);
}
async function readClicks() {
  const raw = await evaluate('return {clicked: window.clicked};');
  return extractFirstJsonObject(raw)?.clicked;
}
async function clicks(expected, description) {
  assert.deepEqual(await readClicks(), expected, description);
}
const appendC = `document.querySelector('#feed').insertAdjacentHTML('beforeend', '${card('C', 3)}')`;

// The saved rule belongs to the feed, not the card that occupied its second position.
async function replayAfterPrepend(form) {
  const sameDocument = form === roles;
  const learningDriver = sameDocument ? new ChromeDevToolsDriver(transport) : driver;
  let names = ['alpha', 'bravo'];
  const opened = [];
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    res.setHeader('Content-Type', 'text/html');
    if (req.url.startsWith('/card/')) {
      opened.push(req.url.slice('/card/'.length));
      res.end('<!doctype html><title>Card</title><h1>Card details</h1>');
    } else {
      res.end(`<!doctype html><title>Feed</title><ul id="feed" aria-label="Feed">${names.map((id, i) =>
        `<li data-resource="${id}" aria-posinset="${i + 1}" aria-setsize="-1"><a href="/card/${id}">${id}</a></li>`).join('')}</ul>${sameDocument ? `<script>
        window.cardClicks = [];
        document.querySelector('#feed').addEventListener('click', event => {
          const link = event.target.closest('a');
          if (!link) return;
          event.preventDefault();
          const detail = document.createElement('h1');
          detail.dataset.resource = link.closest('li').dataset.resource;
          detail.textContent = 'Card details';
          document.body.append(detail);
          window.cardClicks.push(detail.dataset.resource);
          history.pushState({}, '', link.href);
        });
      </script>` : ''}`);
    }
  });
  const directory = await mkdtemp(join(tmpdir(), 'cairn-feed-'));
  let replayDriver;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const baseUrl = `http://127.0.0.1:${server.address().port}/feed`;
    const selection = { version: 1, id: 'second-card', target: target(form),
      verify: sameDocument ? {
        source: { kind: 'attribute', scope: 'item', attribute: 'data-resource' },
        destination: { kind: 'attribute', selector: 'h1', attribute: 'data-resource' },
      } : { source: { kind: 'href' }, destination: { kind: 'location' } } };
    async function assertOpened(browser, expected) {
      if (sameDocument) {
        const raw = await browser.call('evaluate_script', { function: '() => ({ clicks: window.cardClicks, path: location.pathname })' });
        assert.deepEqual(extractFirstJsonObject(raw), { clicks: [expected], path: '/card/' + expected });
        assert.deepEqual(opened, [], 'pushState must not load a detail document');
      } else {
        assert.deepEqual(opened, expected === 'bravo' ? ['bravo'] : ['bravo', 'alpha']);
      }
    }
    const replies = [JSON.stringify({ action: 'click', selection: selection.id, reason: 'open the second card' }), '{"action":"done"}'];
    const scenario = await discover('Open the second card', { driver: learningDriver, baseUrl, selections: [selection],
      llm: { id: 'scripted', complete: async () => replies.shift() ?? '[]' } });
    assert.equal(scenario.truncated, undefined, scenario.truncationReason);
    await assertOpened(learningDriver, 'bravo');
    const file = join(directory, 'second-card.skill.json');
    await saveSkillFile(file, scenario);
    // End discovery's Chrome process, not just its page. Replay cannot retain an old ref or browser session.
    await learningDriver.close();
    const loaded = await loadSkillFile(file);
    assert.deepEqual(loaded.steps.find(step => step.kind === 'click')?.target, selection.target);
    assert.doesNotMatch(JSON.stringify(loaded), /bravo|cairn-collection:/i);
    names = ['charlie', 'alpha', 'bravo'];
    let modelCalls = 0;
    replayDriver = new ChromeDevToolsDriver(transport);
    const { result } = await runScenario(loaded, { driver: replayDriver,
      llm: { id: 'forbidden', complete: async () => { modelCalls++; throw Error('Model called on replay'); } },
      reporter: { emit: async () => {} }, judgmentKey: 'feed',
      selectedItemEvidence: { bindings: loaded.assertions.filter(a => a.kind === 'custom').map(a => a.params), timeoutMs: 15_000 },
      custom: { [selection.id]: selectedItemEquals } });
    assert.equal(result.verdict.passed, true, result.verdict.detail);
    await assertOpened(replayDriver, 'alpha');
    assert.equal(modelCalls, 0);
    assert.equal(result.usage.llmCalls, 0);
  } finally {
    await replayDriver?.close();
    await learningDriver.close();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}

async function originalCases() {
  const cases = [];
  for (const [kind, form] of [['roles', roles], ['links', links]]) {
    await reset(list());
    await evaluate("document.head.innerHTML = '<base href=\"http://127.0.0.1/first/\">'");
    const relative = await bind(form);
    await evaluate("document.querySelector('base').href = 'http://127.0.0.1/second/'");
    await assert.rejects(driver.click(relative.target, relative.ref), /stale|expired|changed/i);
    await clicks([], kind + ': changed resolved href must dispatch nothing');
    cases.push(kind + ': changed resolved href');

    await reset(list());
    const bound = await bind(form);
    await evaluate(appendC);
    await driver.click(bound.target, bound.ref);
    await clicks(['B'], kind + ': appending C must leave exactly one click on B');
    cases.push(kind + ': append');

    await reset(list().replace('</ul>', card('C', 3) + '</ul>'));
    const wider = { collection: { ...target(form).collection, minCount: 3 } };
    const three = await resolveCollectionTarget(driver, wider);
    await evaluate('const third = document.querySelector("#feed").lastElementChild; third.replaceWith(third.cloneNode(true))');
    await assert.rejects(driver.click(three.target, three.ref), /stale|expired|changed/i);
    await clicks([], kind + ': minCount also protects required members beyond the target');
    cases.push(kind + ': required third member changed');

    for (const [name, mutation] of [
      ['insert', `feed.firstElementChild.insertAdjacentHTML('afterend', '${card('X', 2)}');
          feed.lastElementChild.setAttribute('aria-posinset', '3')`],
      ['remove', 'feed.firstElementChild.remove()'],
      ['replace', 'feed.firstElementChild.replaceWith(feed.firstElementChild.cloneNode(true))'],
      ['reorder', `feed.prepend(feed.lastElementChild);
          [...feed.children].forEach((el, i) => el.setAttribute('aria-posinset', String(i + 1)))`],
      ['replace selected link', 'feed.lastElementChild.replaceChildren(feed.lastElementChild.firstElementChild.cloneNode(true))'],
    ]) {
      await reset(list());
      const selected = await bind(form);
      await evaluate(`const feed = document.querySelector('#feed'); ${mutation};`);
      await assert.rejects(driver.click(selected.target, selected.ref), /stale|expired|changed/i, kind + ': ' + name);
      await clicks([], kind + ': ' + name + ' must dispatch nothing');
      cases.push(kind + ': ' + name);
    }

    for (const [name, markup] of [
      ['window starts at 41', list(41, 42)],
      ['gap', list(1, 3)],
      ['set smaller than position', list().replaceAll('aria-setsize="-1"', 'aria-setsize="1"')],
      ['inconsistent totals', list().replace('aria-setsize="-1"', 'aria-setsize="10"').replace('aria-setsize="-1"', 'aria-setsize="20"')],
      ['too few members', `<ul id="feed" aria-label="Feed">${card('A', 1)}</ul>`],
    ]) {
      await reset(markup);
      await assert.rejects(bind(form), noPrefix, name);
      await clicks([], name + ' must dispatch nothing');
      cases.push(kind + ': ' + name);
    }
  }
  for (const name of ['unmarked links', 'position attributes on link roles']) {
    const attrs = i => name === 'unmarked links' ? '' : `aria-posinset="${i}" aria-setsize="-1"`;
    await reset(`<div id="feed"><a href="#A" ${attrs(1)}>A</a><a href="#B" ${attrs(2)}>B</a></div>`);
    await assert.rejects(bind(direct), noPrefix, name);
    await clicks([], name + ' must dispatch nothing');
    cases.push(name);
  }
  const divMembers = { links: { ...links.links, member: ':scope > div' } };
  await reset(`<div id="feed" role="list">
    <div role="listitem" aria-posinset="1">${link('A')}</div>
    <div role="listitem" aria-posinset="2">${link('B')}</div></div>`);
  const explicit = await bind(divMembers);
  await driver.click(explicit.target, explicit.ref);
  await clicks(['B'], 'explicit listitem roles work without a known total');
  cases.push('listitem role on non-li members');

  const option = (id, pos) => `<div role="option" aria-posinset="${pos}" aria-setsize="-1">${id}</div>`;
  await reset(`<div id="feed" role="listbox" aria-label="Feed">${option('A', 1)}${option('B', 2)}</div>`);
  const secondOption = await bind({ root: { role: 'listbox', name: 'Feed' }, itemRole: 'option', target: { role: 'option' } });
  await evaluate(`document.querySelector('#feed').insertAdjacentHTML('beforeend', '${option('C', 3)}')`);
  await driver.click(secondOption.target, secondOption.ref);
  await clicks(['B'], 'listbox option roles retain the second option after append');
  cases.push('listbox option append');

  await reset(list().replaceAll('<li ', '<li role="none" '));
  await assert.rejects(bind(links), noPrefix);
  await clicks([], 'li tags whose roles are removed do not prove positions');
  cases.push('li without listitem roles');

  await reset(`<section id="feed"><ul>${card('A', 1)}</ul><ul>${card('B', 2)}</ul></section>`);
  await assert.rejects(bind({ links: { ...links.links, member: ':scope > ul > li' } }), noPrefix);
  await clicks([], 'positions in two different lists cannot prove one prefix');
  cases.push('different ARIA sets');

  for (const [kind, form] of [['links', links], ['roles', roles]]) {
    await replayAfterPrepend(form);
    cases.push(kind + ': discovery: bravo; fresh replay: alpha; zero replay model calls');
  }
  console.log(`Chrome/MCP: ${cases.length} verified-prefix cases passed: ${cases.join('; ')}`);
}
try {
  if (process.argv.includes('--replay-only')) {
    for (const form of [links, roles]) await replayAfterPrepend(form);
    console.log('Chrome/MCP: links and roles each opened bravo in discovery and alpha in a new Chrome process with zero replay model calls.');
  } else {
    await checkContinuity({ driver, bind, evaluate, reset, readClicks, card, list, roles, links });
    if (!process.argv.includes('--continuity-only')) await originalCases();
  }
} finally {
  await driver.close();
}
