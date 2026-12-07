/// <reference lib="dom" />

type NodeSnapshots = Map<Node, { node: Node; children: Node[] }>;
type DetachedSnapshots = { batches: Map<MutationRecord, NodeSnapshots>; size: number };
type CopyNode = (node: Node, snapshots?: NodeSnapshots) => Node;

/** Prefix history supports selector facts fully represented by DOM records. */
export function prefixSelectorSupported(selector: string): boolean {
  // Escapes and comments need a CSS tokenizer to classify safely. Refuse rather than
  // accidentally treating an obfuscated state pseudo-class as structural evidence.
  if (selector.includes("\\") || selector.includes("/*")) return false;
  const syntax = selector.replace(/"[^"]*"|'[^']*'|\[[^\]]*\]/g, "");
  const structural = new Set([
    "scope", "root", "empty", "is", "where", "not", "has", "first-child", "last-child",
    "only-child", "nth-child", "nth-last-child", "first-of-type", "last-of-type",
    "only-of-type", "nth-of-type", "nth-last-of-type",
  ]);
  return [...syntax.matchAll(/:[a-z-]*/gi)].every(match => structural.has(match[0].slice(1).toLowerCase()));
}

/** Freeze detached trees at observer delivery, before later unobserved tasks can edit them. */
export function rememberDetached(records: MutationRecord[], snapshots: DetachedSnapshots, document: Document): void {
  const inert = document.implementation.createHTMLDocument("");
  const pending = records.flatMap(record => Array.from(record.removedNodes)).filter(node => !node.isConnected);
  const batch: NodeSnapshots = new Map();
  for (const node of pending) {
    if (batch.has(node)) continue;
    if (batch.size + snapshots.size >= 16384) throw new Error("detached history coverage bound");
    const children = Array.from(node.childNodes);
    batch.set(node, { node: inert.importNode(node, false), children });
    pending.push(...children);
  }
  if (batch.size) {
    // The last record is the first one visited while undoing this delivery batch.
    snapshots.batches.set(records[records.length - 1]!, batch);
    snapshots.size += batch.size;
  }
}

/** Serialized into Chrome; these helpers never change the live document. */
export function inertCopies(root: Element): { copy: CopyNode; copies: Map<Node, Node>; size(): number } {
  const inert = root.ownerDocument.implementation.createHTMLDocument("");
  const copies = new Map<Node, Node>();
  const copy: CopyNode = (node, snapshots) => {
    const existing = copies.get(node);
    if (existing) return existing;
    if (copies.size >= 16384) throw new Error("prefix history coverage bound");
    const snapshot = snapshots?.get(node);
    const clone = inert.importNode(snapshot?.node ?? node, false);
    copies.set(node, clone);
    for (const child of snapshot?.children ?? Array.from(node.childNodes)) clone.appendChild(copy(child, snapshots));
    return clone;
  };
  inert.replaceChild(copy(root.ownerDocument.documentElement), inert.documentElement);
  return { copy, copies, size: () => copies.size };
}

/** A detached node may have several observed lifetimes. Do not overwrite earlier facts. */
export function restoreDetachedCopies(snapshots: NodeSnapshots, copies: Map<Node, Node>, copy: CopyNode): void {
  for (const node of snapshots.keys()) {
    if (copies.get(node)?.isConnected) throw new Error("inconsistent detached history");
    copies.delete(node);
  }
  for (const node of snapshots.keys()) copy(node, snapshots);
}

export function undoPrefixMutation(record: MutationRecord, copy: (node: Node) => Node): void {
  const target = copy(record.target);
  if (record.type === "attributes") {
    const el = target as Element, name = record.attributeName!;
    if (record.oldValue === null) el.removeAttributeNS(record.attributeNamespace, name);
    else el.setAttributeNS(record.attributeNamespace, name, record.oldValue);
  } else if (record.type === "characterData") {
    target.nodeValue = record.oldValue;
  } else {
    for (const node of Array.from(record.addedNodes)) target.removeChild(copy(node));
    const next = record.nextSibling ? copy(record.nextSibling) : null;
    for (const node of Array.from(record.removedNodes)) target.insertBefore(copy(node), next);
  }
}

/** Visit current and historical DOM facts without changing the live page. */
export function prefixHistoryChanged(
  root: Element, records: MutationRecord[], snapshots: DetachedSnapshots,
  changed: (copy: CopyNode) => boolean,
  createCopies: typeof inertCopies, undo: typeof undoPrefixMutation, restore: typeof restoreDetachedCopies,
): boolean {
  try {
    const { copy, copies, size } = createCopies(root);
    if (changed(copy)) return true;
    let work = 0;
    for (const record of [...records].reverse()) {
      const batch = snapshots.batches.get(record);
      if (batch) restore(batch, copies, copy);
      undo(record, copy);
      if ((work += size()) > 1_000_000 || changed(copy)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function prefixMembershipChanged(
  root: Element, members: Element[], selectors: { scope: string; member: string }, records: MutationRecord[], snapshots: DetachedSnapshots,
  history: typeof prefixHistoryChanged, createCopies: typeof inertCopies, undo: typeof undoPrefixMutation, restore: typeof restoreDetachedCopies,
): boolean {
  if (records.length === 0) return false;
  return history(root, records, snapshots, copy => {
    const scope = copy(root) as Element;
    const roots = scope.ownerDocument.querySelectorAll(selectors.scope);
    if (roots.length !== 1 || roots[0] !== scope) return true;
    const observed = scope.querySelectorAll(selectors.member);
    return members.some((member, index) => observed[index] !== copy(member));
  }, createCopies, undo, restore);
}

type LabelReference = { id: string; node: Element | null; source: "missing" | "explicit" | "content"; value: string };

/** Reference resolution includes missing IDs: creating their target changes fallback naming.
 * Within an aria-labelledby traversal, a referenced node's own aria-labelledby is not
 * followed again. An explicit aria-label supplies its name without descendant content.
 * Content evidence is deliberately conservative; Chrome AX remains the name authority.
 */
export function labelReferences(root: Element): LabelReference[] {
  const ids = (root.getAttribute("aria-labelledby") ?? "").trim().split(/\s+/).filter(Boolean);
  return ids.map(id => {
    const node = root.ownerDocument.getElementById(id);
    if (!node) return { id, node, source: "missing", value: "" };
    const explicit = node.getAttribute("aria-label");
    if (explicit?.trim()) return { id, node, source: "explicit", value: explicit };
    return { id, node, source: "content", value: node.outerHTML };
  });
}

export function labelReferencesChanged(
  root: Element, expected: LabelReference[], copy: CopyNode, references: typeof labelReferences,
): boolean {
  const current = references(copy(root) as Element);
  return current.length !== expected.length || current.some((fact, index) => {
    const saved = expected[index]!;
    return fact.id !== saved.id || fact.node !== (saved.node ? copy(saved.node) : null) ||
      fact.source !== saved.source || fact.value !== saved.value;
  });
}

export function prefixLabelsChanged(
  root: Element, expected: LabelReference[], records: MutationRecord[], snapshots: DetachedSnapshots,
  history: typeof prefixHistoryChanged, references: typeof labelReferences, changed: typeof labelReferencesChanged,
  createCopies: typeof inertCopies, undo: typeof undoPrefixMutation, restore: typeof restoreDetachedCopies,
): boolean {
  if (expected.length === 0) return false;
  return history(root, records, snapshots, copy => changed(root, expected, copy, references), createCopies, undo, restore);
}

const historyHelpers = `(${prefixHistoryChanged.toString()}), (${inertCopies.toString()}), (${undoPrefixMutation.toString()}), (${restoreDetachedCopies.toString()})`;
export const PREFIX_MEMBERSHIP_CHANGED = `(...args) => (${prefixMembershipChanged.toString()})(...args, ${historyHelpers})`;
export const PREFIX_LABELS_CHANGED = `(...args) => (${prefixLabelsChanged.toString()})(...args, (${prefixHistoryChanged.toString()}), (${labelReferences.toString()}), (${labelReferencesChanged.toString()}), (${inertCopies.toString()}), (${undoPrefixMutation.toString()}), (${restoreDetachedCopies.toString()}))`;

/** Only supplied suffix positions can contradict a proven start; absent ones add no proof. */
export function suffixPositionConflicts(value: string | null, prefixLength: number): boolean {
  if (value === null) return false;
  const position = Number(value);
  return !/^\d+$/.test(value) || !Number.isSafeInteger(position) || position <= prefixLength;
}
