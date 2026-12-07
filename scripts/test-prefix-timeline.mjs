// Event-driven real Chrome recorder: every event gets a fresh task and a membership reading.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ChromeDevToolsDriver } from '../packages/harness/dist/index.js';
import { resolveCollectionTarget } from '../packages/harness/dist/core/collection.js';
const scope = 'body:not(:has(> #switch.active)) > #ab, body:has(> #switch.active) > #cd';
const member = ':scope > a.card, :scope:has(+ .signal) > a.extra';
const anchor = (id, index) => `<a id="${id}" class="${id === 'X' ? 'extra' : 'card'}" href="/done/${id}" aria-posinset="${index}" aria-setsize="-1">${id}</a>`;
const html = kind => {
  const group = (id, ids) => (kind === 'role' || kind.startsWith('label-')) ? `<ul id="${id}" aria-labelledby="${id}-label">${ids.map((id, i) => `<li aria-posinset="${i + 1}" aria-setsize="-1">${anchor(id, i + 1)}</li>`).join('')}</ul>` :
    `<div id="${id}">${ids.map((id, i) => anchor(id, i + 1)).join('')}</div>`;
  if (kind.startsWith('label-')) {
    let ab = group('ab', ['A', 'B']), cd = group('cd', ['C', 'D']);
    let labels = '<div id="labels"><span id="ab-label">Feed</span><span id="cd-label">Other</span></div>';
    if (kind === 'label-direct')
      ab = ab.replace('aria-labelledby="ab-label"', 'aria-label="Feed"');
    if (kind === 'label-nested')
      labels = '<div id="labels"><span id="ab-label" aria-labelledby="ignored">Feed</span><span id="ignored">Ignored</span><span id="cd-label">Other</span></div>';
    if (kind === 'label-missing') {
      labels = '<div id="labels"><span id="cd-label">Other</span></div>';
      ab = ab.replace('aria-labelledby="ab-label"', 'aria-labelledby="missing-label" aria-label="Feed"');
    }
    if (kind === 'label-ancestor') {
      labels = '<div id="labels"><span id="cd-label">Other</span></div>';
      ab = '<section id="ab-label" aria-label="Feed">' + ab + '</section>';
    }
    return `<!doctype html><title>Role label timeline</title>${labels}${ab}${cd}<script>globalThis.clicks=[];document.addEventListener('click',e=>{const a=e.target.closest('a');if(a){e.preventDefault();clicks.push(a.id);}});</script>`;
  }
  return `<!doctype html><title>Prefix timeline</title><span id="ab-label">Feed</span><span id="cd-label">Other</span><span id="noise">Noise</span><span id="switch"></span>
 ${kind === 'signal' ? group('feed', ['A', 'X', 'B']).replace('aria-posinset="3"', 'aria-posinset="2"') : group('ab', ['A', 'B']) + group('cd', ['C', 'D'])}
 <script>globalThis.clicks=[];document.addEventListener('click',e=>{const a=e.target.closest('a');if(a){e.preventDefault();clicks.push(a.id);}});</script>`;
};
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(html(req.url.split('?')[0].slice(1))); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const flags = ['--isolated', '--headless', '--no-usage-statistics', '--no-page-id-routing'];
const transport = process.env.CAIRN_MCP_ENTRY
  ? { command: process.execPath, args: [process.env.CAIRN_MCP_ENTRY, ...flags] }
  : { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.8.0', ...flags] };
const driver = new ChromeDevToolsDriver({ ...transport, settle: { idleMs: 50, pollMs: 25, timeoutMs: 500 } });
const evaluate = async (source) => { const raw = await driver.call('evaluate_script', { function: `()=>{${source}}` }); return JSON.parse(raw.match(/```json\s*([\s\S]*?)\s*```/)[1]); };
const targets = { role: { root: { role: 'list', name: 'Feed' }, itemRole: 'listitem', target: { role: 'link' } }, scope: { links: { scope, member: ':scope > a' } }, signal: { links: { scope: '#feed', member } } };
const switchLabels = "document.querySelector('#ab-label').textContent='Other';document.querySelector('#cd-label').textContent='Feed';";
const restoreLabels = "document.querySelector('#ab-label').textContent='Feed';document.querySelector('#cd-label').textContent='Other';";
const on = "document.querySelector('#switch').className='active';", off = "document.querySelector('#switch').className='';";
const events = {
  role: [['switch', switchLabels], ['restore', restoreLabels]],
  scope: [['switch', on], ['restore', off]],
  signal: [['attach signal', "globalThis.signal=document.createElement('span');signal.className='signal';document.querySelector('#feed').after(signal);"],
  ['detach signal', 'signal.remove();'], ['edit detached', "signal.removeAttribute('class');"],
  ['reattach same bare node', "document.querySelector('#feed').after(signal);"], ['detach again', 'signal.remove();']],
};
const cases = [
  ...['role', 'scope', 'signal'].map(kind => ({ name: kind, kind, events: events[kind], expected: [], states: kind === 'signal' ? ['AB', 'AXB', 'AB', 'AB', 'AB', 'AB'] : ['AB', 'CD', 'AB'] })),
  ...['role', 'scope'].map(kind => ({ name: kind + '-fresh-middle', kind, events: events[kind].slice(0, 1), bindAt: 1, expected: ['D'], states: ['AB', 'CD'] })),
  { name: 'unrelated-label', kind: 'role', events: [['noise label', "document.querySelector('#noise').textContent='Changed';"]], expected: ['B'], states: ['AB', 'AB'] },
  { name: 'unrelated-class', kind: 'scope', events: [['noise class', "document.querySelector('#noise').className='changed';"]], expected: ['B'], states: ['AB', 'AB'] },
  ...['role', 'scope'].map(kind => ({ name: kind + '-append', kind, events: [['append C', `document.querySelector('#ab').insertAdjacentHTML('beforeend',${JSON.stringify(kind === 'role' ? `<li aria-posinset="3" aria-setsize="-1">${anchor('C', 3)}</li>` : anchor('C', 3))});`]], expected: ['B'], states: ['AB', 'ABC'] })),
];
cases.push({
  name: 'signal-inside-repeat', kind: 'signal', target: { links: { scope: '#feed', member: ':scope > a.card, :scope:has(> .signal) > a.extra' } },
  events: events.signal.map(([name, source]) => [name, source.replace('.after(signal)', '.append(signal)')]), expected: [], states: ['AB', 'AXB', 'AB', 'AB', 'AB', 'AB']
});
const missingOn = "document.querySelector('#labels').insertAdjacentHTML('beforeend','<span id=missing-label>Other</span>');document.querySelector('#cd-label').textContent='Feed';";
const missingOff = "document.querySelector('#missing-label').remove();document.querySelector('#cd-label').textContent='Other';";
const appendC = `document.querySelector('#ab').insertAdjacentHTML('beforeend',${JSON.stringify(`<li aria-posinset="3" aria-setsize="-1">${anchor('C', 3)}</li>`)});`;
for (const kind of ['label-nested', 'label-missing']) {
  const changes = kind === 'label-nested' ? [['switch', switchLabels], ['restore', restoreLabels]] : [['create missing label', missingOn], ['remove label', missingOff]];
  cases.push({ name: kind, kind, target: targets.role, events: changes, expected: [], states: ['AB', 'CD', 'AB'] });
  cases.push({ name: kind + '-fresh-middle', kind, target: targets.role, events: changes.slice(0, 1), bindAt: 1, expected: ['D'], states: ['AB', 'CD'] });
}
cases.push({ name: 'label-ancestor', kind: 'label-ancestor', target: targets.role, events: [['append C', appendC]], expected: ['B'], states: ['AB', 'ABC'] });
cases.push({ name: 'label-sibling', kind: 'label-sibling', target: targets.role, events: [['unrelated sibling', "document.querySelector('#ab-label').insertAdjacentHTML('afterend','<span>Unrelated</span>');"]], expected: ['B'], states: ['AB', 'AB'] });
cases.push({ name: 'label-plain-append', kind: 'label-plain', target: targets.role, events: [['append C', appendC]], expected: ['B'], states: ['AB', 'ABC'] });
cases.push({ name: 'label-direct-append', kind: 'label-direct', target: targets.role, events: [['append C', appendC]], expected: ['B'], states: ['AB', 'ABC'] });
// Read the browser's accessibility tree, never a homemade accessible-name calculation.
async function readRoleAX(event) {
  const raw = await driver.call('take_snapshot', { verbose: true });
  const roots = [], members = [];
  let activeDepth = -1;
  for (const line of raw.split('\n')) {
    const row = line.match(/^(\s*)uid=(\S+)\s+(\w+)(?: "([^"]*)")?/);
    if (!row)
      continue;
    const depth = row[1].length;
    if (depth <= activeDepth)
      activeDepth = -1;
    if (row[3] === 'list' && row[4] === 'Feed') {
      roots.push(row[2]);
      members.push([]);
      activeDepth = depth;
    }
    else if (activeDepth >= 0 && row[3] === 'link')
      members.at(-1).push(row[4]);
  }
  return { event, source: 'Chrome accessibility tree', roots, members };
}
async function runCase(testCase) {
  const { kind } = testCase;
  const declaration = testCase.target ?? targets[kind];
  await driver.goto(`${origin}/${kind}?case=${testCase.name}`);
  const read = async (event) => {
    if (!declaration.links)
      return readRoleAX(event);
    const { scope, member } = declaration.links;
    return {
      event, ...await evaluate(`const roots = [...document.querySelectorAll(${JSON.stringify(scope)})];
     return {roots: roots.map(el => el.id), members: roots.map(root =>
       [...root.querySelectorAll(${JSON.stringify(member)})].map(el => el.id))};`)
    };
  };
  const timeline = [await read('initial')];
  let bound;
  const bind = () => resolveCollectionTarget(driver, { collection: { ...declaration, order: 'dom', index: 1, minCount: 2 } });
  if (!testCase.bindAt)
    bound = await bind();
  for (let index = 0; index < testCase.events.length; index++) {
    const [event, source] = testCase.events[index];
    await evaluate(source + 'return true;');
    timeline.push(await read(event));
    if (testCase.bindAt === index + 1)
      bound = await bind();
  }
  if (testCase.expected.length)
    await driver.click(bound.target, bound.ref);
  else
    await assert.rejects(() => driver.click(bound.target, bound.ref), /expired|stale/i, testCase.name);
  const clicks = await evaluate('return clicks;');
  assert.deepEqual(timeline.map(state => state.members.flat().join('')), testCase.states);
  assert(timeline.every(state => state.roots.length === 1), 'every recorded state has one matching collection');
  assert.deepEqual(clicks, testCase.expected, testCase.name);
}
try {
  for (const testCase of cases)
    await runCase(testCase);
  console.log(`Passed ${cases.length} prefix timeline cases in Chrome.`);
}
finally {
  await driver.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
