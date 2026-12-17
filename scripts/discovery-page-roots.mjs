// Real Chrome/MCP acceptance cases for #386, run by test-discovery-selection.mjs.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { discover, saveSkillFile, loadSkillFile, runScenario, selectedItemEquals } from '../packages/harness/dist/index.js';

export function pageRootFixture() {
  const original = [
    ['Duplicate', ['left-a', 'left-b']],
    ['Curated', ['member-a', 'member-b']],
    ['Duplicate', ['right-a', 'right-b']],
    ['Feed', ['feed-a', 'feed-b']],
  ];
  let lists = original;
  let numbered = false;
  function html() {
    return `<!doctype html><title>Collections</title>
      <label><input type="checkbox">Ready</label>
      ${lists.map(([name, members, disabledIndex]) => `<ul aria-label="${name}">${members.map((key, i) =>
        `<li data-key="${key}" ${numbered ? `aria-posinset="${i + 1}" aria-setsize="-1"` : ''}><button ${i === disabledIndex ? 'disabled' : ''}>Open</button></li>`).join('')}</ul>`).join('')}
      <section id="detail"></section><script>
        window.clicked = [];
        document.addEventListener('click', event => {
          if (!event.target.matches('button')) return;
          const key = event.target.closest('li').dataset.key;
          window.clicked.push(key);
          const detail = document.querySelector('#detail');
          detail.dataset.key = key;
          detail.innerHTML = '<h1>Details</h1>';
        });
      </script>`;
  }
  async function test(driver, baseUrl, directory, noModel) {
    const selection = {
      version: 2, id: 'second',
      target: { collection: { root: { role: 'list', choose: 'page' }, itemRole: 'listitem',
        target: { role: 'button', name: 'Open' }, order: 'dom', index: 1, expectedCount: 2 } },
      expect: { role: 'heading', text: 'Details' },
      verify: { source: { kind: 'attribute', scope: 'item', attribute: 'data-key' },
        destination: { kind: 'attribute', selector: '#detail', attribute: 'data-key' } },
    };
    const evaluate = body => driver.call('evaluate_script', { function: `() => { ${body} }` });
    async function assertClicks(expected) {
      // Exact sequence, not just the last clicked member or the absence of an error.
      const result = await evaluate('return { clicks: window.clicked };');
      const actual = result.match(/"clicks"\s*:\s*(\[[^\]]*\])/);
      assert.ok(actual, result);
      assert.deepEqual(JSON.parse(actual[1]), expected);
    }
    function learn({ beforeReply, runDriver = driver, startUrl = baseUrl, declaration = selection,
      beforeSelection = [], expectedRoots = [['Curated', 2], ['Feed', 4]] } = {}) {
      let decided = false;
      let ordinarySteps = 0;
      const llm = { id: 'page-root-script', async complete(prompt) {
        if (decided) return '{"action":"done"}';
        const rows = prompt.split('\n').flatMap(line => {
          try { return [JSON.parse(line.replace(/^\s*-\s*/, ''))]; } catch { return []; }
        });
        const candidates = rows.find(row => row?.selection === declaration.id && Array.isArray(row.candidates))?.candidates;
        assert.ok(candidates, 'the discovery decision must include the observed roots');
        if (ordinarySteps < beforeSelection.length) {
          assert.deepEqual(candidates, [], 'no roots should not stop ordinary navigation');
          const locator = beforeSelection[ordinarySteps++];
          const ref = prompt.split('\n').find(line => line.includes(locator))?.match(/ref="([^"]+)"/)?.[1];
          assert.ok(ref, `missing observation ref for ${locator}`);
          return JSON.stringify({ action: 'click', ref });
        }
        assert.deepEqual(candidates.map(({ name, position }) => [name, position]), expectedRoots);
        const chosen = candidates.find(root => root.position === expectedRoots[0][1]);
        if (beforeReply) await beforeReply();
        decided = true;
        return JSON.stringify({ action: 'click', selection: declaration.id, root: chosen.id });
      } };
      return discover(`Open the second item in list number ${expectedRoots[0][1]}`,
        { driver: runDriver, llm, baseUrl: startUrl, selections: [declaration] });
    }

    const learned = await learn({ startUrl: new URL('/intro', baseUrl).href, beforeSelection: ['[button] Show lists'] });
    assert.equal(learned.truncated, undefined, learned.truncationReason);
    await assertClicks(['member-b']);
    const path = join(directory, 'page-root.skill.json');
    await saveSkillFile(path, learned);
    const loaded = await loadSkillFile(path);
    assert.deepEqual(loaded.steps.find(step => step.target?.collection)?.target.collection.root, { role: 'list', name: 'Curated' });
    assert.doesNotMatch(JSON.stringify(loaded), /member-b|Duplicate|Feed|"choose":"page"/);

    // Mutate after the model saw the original candidate, before returning its choice.
    for (const mutation of ['root.replaceWith(root.cloneNode(true))', 'root.after(root.cloneNode(true))',
      'root.querySelectorAll("button")[1].disabled = true']) {
      const stale = await learn({ beforeReply: () => evaluate(`const root = document.querySelector('[aria-label="Curated"]'); ${mutation}; return {};`) });
      assert.equal(stale.truncationReason, 'selection-failed');
      await assertClicks([]);
    }

    // Replace only the list, keeping the very same member and button nodes. Even at
    // the final driver dispatch, a guard on the button alone must not let this through.
    let intercepted = 0;
    const beforeClick = new Proxy(driver, { get(target, key) {
      if (key === 'click') return async (...args) => {
        intercepted++;
        await evaluate(`const root = document.querySelector('[aria-label="Curated"]');
          const shell = root.cloneNode(false); shell.append(...root.childNodes); root.replaceWith(shell); return {};`);
        return target.click(...args);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const changedBeforeClick = await learn({ runDriver: beforeClick });
    assert.equal(intercepted, 1, 'the test must reach final dispatch exactly once');
    assert.equal(changedBeforeClick.truncationReason, 'selection-failed');
    await assertClicks([]);

    // A new navigation builds different DOM nodes. Replay must use the saved name, not
    // the discovery ID, original root position, or previously clicked member.
    lists = [original[3], original[0], original[2], ['Curated', ['new-a', 'new-b']]];
    const bindings = loaded.assertions.filter(a => a.kind === 'custom').map(a => a.params);
    const replay = () => runScenario(loaded, { driver, llm: noModel, reporter: { emit: async () => {} },
      judgmentKey: 'page-root-v1', selectedItemEvidence: { bindings }, custom: { second: selectedItemEquals } });
    const changed = await replay();
    assert.equal(changed.result.verdict.passed, true, changed.result.verdict.detail);
    assert.equal(changed.result.usage.llmCalls, 0);
    await assertClicks(['new-b']);
    lists = [...lists, ['Curated', ['another-a', 'another-b']]];
    const ambiguous = await replay();
    assert.equal(ambiguous.result.verdict.passed, false);
    assert.equal(ambiguous.result.usage.llmCalls, 0);
    await assertClicks([]);

    // A growing list has no known total. Two visible rows count only if their
    // ARIA positions actually cover the start of the collection (#380).
    lists = original;
    numbered = true;
    const prefix = structuredClone(selection);
    delete prefix.target.collection.expectedCount;
    prefix.target.collection.minCount = 2;
    const validPrefix = await learn({ declaration: prefix });
    assert.equal(validPrefix.truncated, undefined, validPrefix.truncationReason);
    assert.equal(validPrefix.steps.find(step => step.target?.collection)?.target.collection.minCount, 2);
    await assertClicks(['member-b']);
    const shifted = await learn({ declaration: prefix, beforeReply: () => evaluate(`
      document.querySelectorAll('[aria-label="Curated"] li').forEach((row, i) => row.setAttribute('aria-posinset', String(41 + i)));
      return {};`) });
    assert.equal(shifted.truncationReason, 'selection-failed');
    await assertClicks([]);

    // An unchecked prerequisite rules out every list. Checking it should expose only
    // lists whose second action is usable, without renumbering the remaining roots.
    numbered = false;
    lists = [['Disabled second', ['blocked-a', 'blocked-b'], 1], ...original];
    const conditional = structuredClone(selection);
    conditional.target.collection.conditions = [{ control: { role: 'checkbox', name: 'Ready' }, checked: true }];
    const eligible = await learn({ declaration: conditional, beforeSelection: ['[checkbox] Ready'],
      expectedRoots: [['Curated', 3], ['Feed', 5]] });
    assert.equal(eligible.truncated, undefined, eligible.truncationReason);
    await assertClicks(['member-b']);
    console.log('Page-root selection: discovery and replay select the current member; replacement, ambiguity, and an unverified prefix dispatch no click.');
  }
  return { html, test };
}
