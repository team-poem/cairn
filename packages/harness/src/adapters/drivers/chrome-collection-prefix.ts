/** Runs inside the same guarded DOM evaluation as exact-node selection. A bare link can
 * carry arbitrary ARIA attributes in markup; only the observed role and owner identify a set. */
export const ARIA_PREFIX = `(members, minimum, root, rows, nodes, owner, positiveInteger) => {
  if (members.length < minimum) return false;
  const first = rows.find((row, i) => nodes[i] === members[0] && ['listitem','option'].includes(row.role));
  if (!first?.collectionUid) return false;
  const group = rows.findIndex(row => row.uid === first.collectionUid &&
    row.role === (first.role === 'listitem' ? 'list' : 'listbox'));
  if (group < 0 || !root.contains(nodes[group])) return false;
  const set = rows.flatMap((row, i) => row.role === first.role && row.collectionUid === first.collectionUid ? [nodes[i]] : []);
  let size;
  for (let i = 0; i < minimum; i++) {
    const member = members[i];
    if (member !== set[i] || owner(member) !== nodes[group] ||
        positiveInteger(member.getAttribute('aria-posinset')) !== i + 1) return false;
    const raw = member.getAttribute('aria-setsize');
    if (raw === null) continue;
    const n = raw === '-1' ? -1 : positiveInteger(raw);
    if (n === undefined || (n !== -1 && n < set.length) || (size !== undefined && size !== n)) return false;
    size = n;
  }
  // Ignore unknown tail positions, but not a second claim to an ordinal we use.
  return !set.slice(minimum).some(member => positiveInteger(member.getAttribute('aria-posinset')) <= minimum);
}`;

/** The mutation's parent and previous sibling describe the edit site. A removal may have
 * disconnected the removed node, so its current DOM position cannot establish that site. */
export const TAIL_CHANGE = `(record, root, members) => {
  if (!root.contains(record.target)) return false;
  const last = members[members.length - 1];
  const after = node => !!node && !last.contains(node) && root.contains(node) &&
    !!(last.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
  if (record.type !== 'childList') return after(record.target) ||
    (record.type === 'attributes' && record.attributeName === 'aria-setsize' && members.includes(record.target));
  const moved = [...record.addedNodes, ...record.removedNodes];
  if (moved.some(node => members.some(member => node.contains(member)))) return false;
  const previous = record.previousSibling;
  return after(record.target) || (!!previous && (previous.contains(last) || after(previous)));
}`;

/** Do not expire a label or root merely because its parent acquired an unrelated child.
 * Changing the scope itself or detaching an ancestor, even temporarily, does expire it. */
export const SCOPE_CHANGED = `(scope, record) => scope.contains(record.target) ||
  (record.type === 'childList'
    ? [...record.addedNodes, ...record.removedNodes].some(node => node.contains(scope))
    : record.target.contains(scope))`;

/** Accessible names come from the browser. Protect the external inputs, not a home-grown
 * name computation. An earlier duplicate ID can redirect a label without moving its target. */
export const LABEL_CHANGED = `(elements, records, scopeChanged) => {
  const labels = new Set(), ids = new Set();
  for (const el of elements) {
    for (const label of el.ariaLabelledByElements || []) labels.add(label);
    for (const id of (el.getAttribute('aria-labelledby') || '').trim().split(/\\s+/).filter(Boolean)) {
      ids.add(id);
      const node = document.getElementById(id);
      if (node) labels.add(node);
    }
  }
  if (!labels.size && !ids.size) return false;
  let work = 0;
  for (const r of records) {
    if ([...labels].some(node => scopeChanged(node, r))) return true;
    if (r.type === 'attributes' && r.attributeName === 'id' && (ids.has(r.oldValue) || ids.has(r.target.id))) return true;
    if (r.type === 'childList' && ids.size) for (const node of [...r.addedNodes, ...r.removedNodes]) {
      if (node.nodeType !== 1) continue;
      const walk = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
      for (let el = node; el; el = walk.nextNode()) if (++work > 16384 || ids.has(el.id)) return true;
    }
  }
  return false;
}`;
