// Drive every transition through the real MCP transport and read the page's click history.
import assert from 'node:assert/strict';

export async function checkContinuity({ driver, bind, evaluate, reset, readClicks, card, list, roles, links }) {
  const failures = [];
  let ran = 0;
  const check = async (name, expected, run) => {
    ran++;
    try {
      const rejected = await run();
      const actual = await readClicks();
      assert.deepEqual(actual, expected, `clicks=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
      assert.equal(rejected, expected.length === 0, rejected ? 'unexpected refusal' : 'missing refusal');
      console.log(`PASS ${name}: clicks=${JSON.stringify(actual)}`);
    } catch (error) {
      failures.push(name);
      console.error(`FAIL ${name}: ${error.message.split('\n')[0]}`);
    }
  };
  // Catch only an expected refusal. Setup and transport failures cannot satisfy a zero-click case.
  const tryDispatch = async run => {
    try { await run(); return false; } catch (error) {
      if (!['stale', 'unsupported', 'incomplete', 'missing', 'ambiguous'].includes(error.code) &&
          !/^observation ref expired: collection selection stale:/.test(error.message)) throw error;
      return true;
    }
  };
  const dispatch = bound => driver.click(bound.target, bound.ref);
  const full = list().replace('</ul>', card('C', 3) + card('D', 4) + '</ul>');
  const duplicate = list().replace('</ul>', card('C', 2) + '</ul>');
  for (const [kind, form] of [['roles', roles], ['links', links]]) {
    for (const [name, markup, change, expected] of [
      ['assemble C after attaching it', list(), `const c = feed.appendChild(document.createElement('li'));
        c.setAttribute('aria-posinset', '3'); c.setAttribute('aria-setsize', '-1');
        c.innerHTML = '<a href="#C">C</a>'`, ['B']],
      ['change C class and text', full, "const c = feed.children[2]; c.className = 'ready'; c.firstChild.textContent = 'New C'", ['B']],
      ['reorder tail C and D', full, `feed.append(feed.children[2]);
        feed.children[2].setAttribute('aria-posinset', '3'); feed.children[3].setAttribute('aria-posinset', '4')`, ['B']],
      ['append duplicate position 2', list(), `feed.insertAdjacentHTML('beforeend', '${card('C', 2)}')`, []],
      ['remove and restore A', list(), 'const a = feed.firstElementChild; a.remove(); feed.prepend(a)', []],
    ]) {
      await check(kind + ': ' + name, expected, async () => {
        await reset(markup);
        const old = await bind(form);
        await evaluate(`const feed = document.querySelector('#feed'); ${change};`);
        return tryDispatch(() => dispatch(old));
      });
    }
    await check(kind + ': initial duplicate position 2', [], async () => {
      await reset(duplicate);
      return tryDispatch(async () => dispatch(await bind(form)));
    });
    for (const attr of ['href', 'target']) {
      await check(kind + ': base ' + attr, [], async () => {
        await reset(list());
        await evaluate(`document.head.innerHTML = '<base href="http://127.0.0.1/one/" target="_self">'`);
        const old = await bind(form);
        const change = attr === 'href' ? 'http://127.0.0.1/two/' : '_blank';
        await evaluate(`document.querySelector('base').${attr} = '${change}'`);
        return tryDispatch(() => dispatch(old));
      });
    }
  }

  const groups = `<span class="first" id="left">Feed</span><span class="other" id="right">Other</span>
    <i class="marker active"></i><ul aria-labelledby="left">${card('A', 1)}${card('B', 2)}</ul>
    <i class="marker"></i><ul aria-labelledby="right">${card('E', 1)}${card('F', 2)}</ul><aside>Recent</aside>`;
  const switchText = (one, two) => `document.querySelector('.first').firstChild.data = '${one}';
    document.querySelector('.other').firstChild.data = '${two}'`;
  const switchId = (one, two) => `document.querySelector('.first').id = '${one}';
    document.querySelector('.other').id = '${two}'`;
  const toggle = `document.querySelectorAll('.marker').forEach(node => node.classList.toggle('active'))`;
  for (const [name, form, away, back] of [
    ['external label text', roles, switchText('Other', 'Feed'), switchText('Feed', 'Other')],
    ['external label IDs', roles, switchId('right', 'left'), switchId('left', 'right')],
    ['external CSS marker', { links: { ...links.links, scope: '.marker.active + ul' } }, toggle, toggle],
  ]) {
    // Separate pages/observations: the fresh middle selection must not supersede the old ref in the ABA test.
    await check(name + ': middle state', ['F'], async () => {
      await reset(groups);
      await evaluate(away);
      return tryDispatch(async () => dispatch(await bind(form)));
    });
    for (const synchronous of [false, true]) await check(name + (synchronous ? ': synchronous restore' : ': old ref after restore'), [], async () => {
      await reset(groups);
      const old = await bind(form);
      if (synchronous) {
        await evaluate(`${away}; ${back}`);
      } else {
        await evaluate(away);
        await evaluate(back);
      }
      return tryDispatch(() => dispatch(old));
    });
    if (name !== 'external label IDs') await check(name + ': unrelated sibling updates', ['B'], async () => {
      await reset(groups);
      const old = await bind(form);
      await evaluate(`const aside = document.querySelector('aside');
        aside.firstChild.data = 'Updated'; aside.appendChild(document.createElement('span'));
        document.body.appendChild(document.createElement('p'));`);
      return tryDispatch(() => dispatch(old));
    });
  }
  const focusedLists = '<aside id="status">Status</aside><b id="mode"></b><button class="marker">Switch</button>' +
    '<ul id="ab">' + card('A', 1) + card('B', 2) + '</ul><ul id="ef">' + card('E', 1) + card('F', 2) + '</ul>';
  const withScope = scope => ({ links: { ...links.links, scope } });
  const focus = withScope('.marker:focus + ul');
  // Text in the status message cannot change focus or element adjacency. Text in #mode,
  // on the other hand, decides which of two lists the host selects.
  const empty = withScope('#mode:empty ~ #ab, #mode:not(:empty) ~ #ef');
  const escapedEmpty = withScope(empty.links.scope.replaceAll('empty', '\\65 mpty'));
  const markedFocus = withScope('#mode[data-view="1"] ~ .marker:focus ~ #ab, #mode[data-view="2"] ~ .marker:focus ~ #ef');
  for (const [name, form, setup, change, expected] of [
    ['focus: no edit', focus, '', '', ['B']],
    ['focus: external text appended', focus, '', 'statusNode.append("!")', ['B']],
    ['focus: external text edited', focus, '', 'statusNode.firstChild.data += "!"', ['B']],
    ['focus: external text removed', focus, '', 'statusNode.firstChild.remove()', ['B']],
    ['focus: loss before dispatch', focus, '', 'document.activeElement.blur()', []],
    ['empty marker: middle state', empty, 'mode.append("!")', '', ['F']],
    ['empty marker: restored after text append', empty, '', 'mode.append("!"); mode.firstChild.remove()', []],
    ['empty marker: restored character data', empty, 'mode.append(document.createTextNode(""))',
      'mode.firstChild.data="!"; mode.firstChild.data=""', []],
    ['escaped empty marker: middle state', escapedEmpty, 'mode.append("!")', '', ['F']],
    ['escaped empty marker: restored character data', escapedEmpty, 'mode.append(document.createTextNode(""))',
      'mode.firstChild.data="!"; mode.firstChild.data=""', []],
    ['focus: attribute and text edits together', markedFocus, 'mode.dataset.view="1"',
      'mode.dataset.view="2"; statusNode.append("!"); mode.dataset.view="1"', []],
  ]) {
    await check(name, expected, async () => {
      await reset(focusedLists);
      await evaluate('document.querySelector(".marker").focus(); const mode = document.querySelector("#mode"); ' + setup);
      const old = await bind(form);
      if (change) await evaluate('const mode = document.querySelector("#mode"), statusNode = document.querySelector("#status"); ' + change);
      return tryDispatch(() => dispatch(old));
    });
  }
  console.log(`Chrome/MCP continuity: ${ran - failures.length}/${ran} passed`);
  assert.equal(failures.length, 0, 'failed continuity cases: ' + failures.join('; '));
}
