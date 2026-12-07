/** Did these DOM edits temporarily select a different link collection? Looking only at the
 * final query misses a selector that switched away and back. Evaluate the host's own CSS in
 * an inert document while reversing the observed edits, never by mutating the application.
 * Only selectors that could depend on nodes beyond the protected prefix need this check. */
export const CSS_HISTORY = `(links, root, members, actions, records) => {
  if (!records.length) return true;
  const compound = s => /^[\\w.#*\\[\\]="\u0027-]+$/.test(s);
  if (compound(links.scope) && compound(links.member.replace(/^:scope\\s*(?:>\\s*)?/, '')) &&
      (!links.action || compound(links.action))) return true;
  const css = [links.scope, links.member, links.action || ''].join(' ');
  // Focus is a property of the live document, not its detached copy. Edits to text alone
  // cannot change an element combinator or an attribute match. Recognize only pseudos
  // with the same property; unfamiliar/escaped CSS still takes the history path.
  const ignoresText = !css.includes('\\\\') && !css.includes('/*') &&
    !css.replace(/:([-\\w]+)/g, (token, name) =>
      /^(?:scope|root|focus|focus-within|focus-visible|is|where|not|has|(?:first|last|only)-(?:child|of-type)|nth-(?:last-)?(?:child|of-type))$/i.test(name) ? '' : token).includes(':');
  const textOnly = r => (r.type === 'characterData' && r.target.nodeType === Node.TEXT_NODE) ||
    (r.type === 'childList' && [...r.addedNodes, ...r.removedNodes].every(n => n.nodeType === Node.TEXT_NODE));
  if (ignoresText && records.every(textOnly)) return true;
  try {
    const mirror = document.implementation.createHTMLDocument('');
    mirror.documentElement.remove();
    const copies = new Map([[document, mirror]]);
    let work = 0;
    const copy = node => {
      if (copies.has(node)) return copies.get(node);
      if (copies.size >= 32768) throw Error('history bound');
      const twin = mirror.importNode(node, false);
      copies.set(node, twin);
      for (const child of node.childNodes) twin.appendChild(copy(child));
      return twin;
    };
    mirror.appendChild(copy(document.documentElement));
    const scope = copies.get(root), prefix = members.map(n => copies.get(n));
    const same = () => {
      if ((work += copies.size) > 524288) return false;
      // A transient additional match is not evidence that the originally selected root moved.
      if (![...mirror.querySelectorAll(links.scope)].includes(scope)) return false;
      const found = scope.querySelectorAll(links.member);
      return prefix.every((item,i) => {
        if (item !== found[i]) return false;
        if (!links.action || !actions[i]) return true;
        return item.querySelector(links.action) === copies.get(actions[i]);
      });
    };
    if (!same()) return false;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i], twin = copy(r.target);
      if (r.type === 'attributes') {
        if (r.attributeNamespace) return false;
        if (r.oldValue === null) twin.removeAttribute(r.attributeName);
        else twin.setAttribute(r.attributeName, r.oldValue);
      } else if (r.type === 'childList') {
        for (const n of r.addedNodes) twin.removeChild(copy(n));
        const before = r.nextSibling ? copy(r.nextSibling) : null;
        for (const n of r.removedNodes) twin.insertBefore(copy(n), before);
      } else {
        // The existing observer retains old attributes, not old text. For selectors whose
        // result can depend on text we cannot reconstruct that historical value.
        if (!ignoresText) return false;
        continue;
      }
      if (!same()) return false;
    }
    return true;
  } catch { return false; }
}`;
