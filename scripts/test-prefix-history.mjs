// Actual Chrome/MCP counts for detached history and explicitly unsupported prefix CSS state.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ChromeDevToolsDriver } from '../packages/harness/dist/index.js';
import { resolveCollectionTarget } from '../packages/harness/dist/core/collection.js';
let form = 'links';
const member = (id, position) => {
  const attrs = `aria-posinset="${position}" aria-setsize="-1"`;
  const anchor = `<a id="${id}" class="${id === 'extra' ? 'extra' : 'card'}" href="/done/${id}" ${form === 'links' ? attrs : ''}>${id}</a>`;
  return form === 'links' ? anchor : `<li ${attrs}>${anchor}</li>`;
};
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.setHeader('Content-Language', 'en');
  const state = req.url.startsWith('/state');
  const content = member('alpha', 1) + (state ? member('extra', 1) : '') + member('bravo', 2);
  res.end(`<!doctype html><title>History fixture</title>${form === 'links' ? '<div id="feed">' : '<ul id="feed" aria-label="Feed">'}
    <input>${content}<span id="flag"></span>${form === 'links' ? '</div>' : '</ul>'}
    <script>globalThis.clicks=[];document.addEventListener('click',e=>{const a=e.target.closest('a');if(a){e.preventDefault();clicks.push(a.id);}});</script>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const flags = ['--isolated', '--headless', '--viewport=1280x800', '--no-page-id-routing', '--no-usage-statistics'];
const transport = process.env.CAIRN_MCP_ENTRY
  ? { command: process.execPath, args: [process.env.CAIRN_MCP_ENTRY, ...flags] }
  : { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.8.0', ...flags] };
const driver = new ChromeDevToolsDriver({ ...transport, settle: { idleMs: 50, pollMs: 25, timeoutMs: 500 } });
const evaluate = async (source) => {
  const raw = await driver.call('evaluate_script', { function: `() => { ${source} }` });
  return JSON.parse(raw.match(/```json\s*([\s\S]*?)\s*```/)[1]);
};
try {
  for (form of ['links', 'roles'])
    for (const position of ['tail', 'prefix']) {
      await driver.goto(origin + '/probe');
      await evaluate('globalThis.clicks=[];return true;');
      const collection = {
        ...(form === 'links' ? { links: { scope: '#feed', member: ':scope > a[href]' } } :
          { root: { role: 'list', name: 'Feed' }, itemRole: 'listitem', target: { role: 'link' } }), order: 'dom', index: 1, minCount: 2
      };
      const bound = await resolveCollectionTarget(driver, { collection });
      await evaluate(`const root=document.querySelector('#feed');root.insertAdjacentHTML('beforeend',${JSON.stringify(member('charlie', 3))});
      const x=root.querySelector(${JSON.stringify(form === 'links' ? '#charlie' : 'li:last-child')}).cloneNode(true);globalThis.x=x;
      x.setAttribute('aria-posinset','4');root.insertBefore(x,${JSON.stringify(position)}==='tail'?null:document.querySelector('#bravo').closest(${JSON.stringify(form === 'links' ? 'a' : 'li')}));x.remove();return true;`);
      await evaluate(`for(const el of [x,...x.querySelectorAll('*')])for(const name of ['href','role','id','aria-posinset'])el.removeAttribute(name);return true;`);
      if (position === 'tail')
        await driver.click(bound.target, bound.ref);
      else
        await assert.rejects(() => driver.click(bound.target, bound.ref), /expired|stale/i);
      const clicks = await evaluate('return clicks;');
      assert.deepEqual(clicks, position === 'tail' ? ['bravo'] : []);
    }
  form = 'links';
  for (const state of ['language', 'focus', 'fragment', 'detached-signal']) {
    await driver.goto(origin + '/state' + (state === 'fragment' ? '#extra' : ''));
    await evaluate('globalThis.clicks=[];return true;');
    if (state === 'focus')
      await evaluate("document.querySelector('input').focus();return true;");
    const selector = state === 'fragment' ? ':scope > a:not(:target)' : state === 'detached-signal' ?
      ':scope > a.card, :scope:has(> .signal) > a.extra' :
      `:scope > a.card, :scope:${state === 'language' ? 'lang(en)' : 'focus-within'}:has(> #flag.active) > a.extra`;
    const query = `[...document.querySelector('#feed').querySelectorAll(${JSON.stringify(selector)})].map(el=>el.id)`;
    const initial = await evaluate('return ' + query + ';');
    assert.deepEqual(initial, ['alpha', 'bravo']);
    if (state !== 'detached-signal') {
      await evaluate("document.querySelectorAll('#feed > a.card').forEach(el=>el.setAttribute('aria-setsize','2'));return true;");
      const full = await resolveCollectionTarget(driver, { collection: { links: { scope: '#feed', member: selector }, order: 'dom', index: 1, expectedCount: 2 } });
      await driver.click(full.target, full.ref);
      const fullCollectionClicks = await evaluate('return clicks;');
      assert.deepEqual(fullCollectionClicks, ['bravo']);
      await evaluate("globalThis.clicks=[];document.querySelectorAll('#feed > a.card').forEach(el=>el.setAttribute('aria-setsize','-1'));return true;");
    }
    const bind = () => resolveCollectionTarget(driver, {
      collection: { links: { scope: '#feed', member: selector }, order: 'dom', index: 1, minCount: 2 }
    });
    let bound;
    if (state === 'detached-signal')
      bound = await bind();
    else
      await assert.rejects(bind, { code: 'unsupported' });
    let during;
    if (state === 'fragment')
      await evaluate(`document.querySelector('#feed').insertAdjacentHTML('beforeend',${JSON.stringify(member('charlie', 3))});return true;`);
    else if (state === 'detached-signal') {
      during = await evaluate(`const flag=document.createElement('span');flag.className='signal';globalThis.signal=flag;document.querySelector('#feed').append(flag);const during=${query};flag.remove();return during;`);
      await evaluate("signal.removeAttribute('class');return true;");
    }
    else {
      during = await evaluate(`document.querySelector('#flag').className='active';return ${query};`);
      await evaluate("document.querySelector('#flag').className='';return true;");
    }
    if (during)
      assert.deepEqual(during, ['alpha', 'extra', 'bravo']);
    if (bound)
      await assert.rejects(() => driver.click(bound.target, bound.ref), /expired|stale/i);
    assert.deepEqual(await evaluate('return clicks;'), [], state);
  }
  await driver.goto(origin + '/state?alternative#extra');
  await evaluate('globalThis.clicks=[];return true;');
  const bound = await resolveCollectionTarget(driver, { collection: { links: { scope: '#feed', member: ':scope > a.card' }, order: 'dom', index: 1, minCount: 2 } });
  await evaluate(`document.querySelector('#feed').insertAdjacentHTML('beforeend',${JSON.stringify(member('charlie', 3))});return true;`);
  await driver.click(bound.target, bound.ref);
  const clicks = await evaluate('return clicks;');
  assert.deepEqual(clicks, ['bravo']);
  console.log('Passed detached-node and selector-state regressions in Chrome.');
}
finally {
  await driver.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
