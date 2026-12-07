# Explicit collection positions (#306)

## Meaning and authoring

`Target.collection` opts a **hand-authored or host-authored** Scenario into run-relative
position selection. It is exclusive with `text`, `role`, `index`, `nth` and `selector`.
Existing targets, model decisions and natural-language discovery keep their old meanings.
The engine does not infer whether "first result" means a saved resource or today's first item.
An explicit `choice` instead of `index` has a separate [predicate-selection contract](predicate-selection.md).
The positional rules below remain unchanged; predicates never become implicit neighbor fallback.
Use `runScenario`, the CLI replay of a saved Scenario, or browser `runHarness` with a
`StaticPlanner`. This is not a new interaction verb or a new discovery loop. A host can also
approve a declaration for one discovery action; see [declared selections](discovery-selection.md).
Plain links with no accessible root use a separate host-declared membership form,
[`collection.links`](link-selection.md). Everything below describes the role form.

```ts
const target = {
  collection: {
    root: { role: "list", name: "Search results" },
    itemRole: "listitem",
    target: { role: "link" },
    order: "dom",
    index: 0,
    expectedCount: 3,
    conditions: [{ control: { role: "textbox", name: "Search" }, value: "books" }],
  },
};
```

Root and member-action locators are exact role/name matches, with no substring, ordinal or
CSS fallback. Root requires a name and must identify one collection. Supported declared pairs
are `list/listitem` and `listbox/option`; adapters may refuse unsupported representations.
The action locator applies **inside the selected member**, excluding nested collections.
Position is zero-based DOM source order, never CSS visual order, model ranking or prompt order.
Every member occupies a position, including disabled members and members with no matching action.
The first member lacking a usable action never authorizes the second member instead.

The collection declaration is plain persistent data, validated and copied before asynchronous
work. Unexpected fields (including temporary refs) and mixed legacy locators are rejected.
`expectedCount` is an explicit author/host assertion about the total collection size, not a hint
to truncate observations. It must match on each run. Conditions specify exact values, checked
state or disabled state of independently identified controls; these are nonsecret authoring
inputs and are **not** credential placeholders. Do not store credentials or private query values.

## Driver boundary and coverage

`Driver.observeCollection?(selection)` supplies `CollectionObservation`: a complete ordered
member array (or an explicitly permitted verified prefix), each member's position and optional uniquely bound `PageElement` action, plus
condition observations in declaration order. It does not use the model shortlist. A missing
action is represented by a member with no `target`; filtering it out would change the contract.
Refs are private runtime handles and never persist in the Scenario.

Core validates coverage, ordering, declared total or minimum and conditions before selecting an enabled
matching action. The built-in step handler dispatches that exact ref and preserves the original
declaration in evidence/trace/frozen data. A custom Driver supporting this port promises to
revalidate collection membership/order, conditions, selected identity and eligibility before
**each** targeted dispatch, including across any asynchronous preparation. It must reject, not
re-resolve by name, when continuity is lost. Drivers without the capability fail before mutation.

The initial Chrome implementation supports named top-level light-DOM lists/listboxes and
their semantic members. Nested lists and their actions do not belong to their parent's pool.
Native listboxes (`select[multiple]` or `select` with `size > 1`) and unnamed, uniquely matched
role-only actions are included. Scoped refs do not require a legacy named locator.
It uses the existing host-owned exclusion and exact-reference machinery with an additional
collection continuity guard. Collection refs are scoped to this measured membership, not the
page-global ordinal pool: unrelated native-input shadow text need not make a proven light-DOM
collection unaddressable. Ordinary refs and their global coverage rule remain unchanged;
collection refs cannot be enriched into ordinary locators. Unsupported frame/shadow/ARIA
ownership relationships in the measured scope fail closed. Pages with framed accessibility
topology are not supported by this initial collection adapter, even for a top-level list.
Ordered membership and each matching action's owning member must agree in both the DOM and
the captured accessibility hierarchy. Incoming `aria-owns` or `ariaOwnsElements` relationships
that overlap the collection or a declared condition (including their ancestors) are refused,
even when the owner is outside the collection or belongs to excluded host UI. ID references
resolve in the owner's tree scope; unrelated and unresolved references do not poison coverage.
The owner scan includes open shadow trees and is bounded to 16,384 elements/reference entries
per measurement. Exceeding that bound refuses coverage, even on a large unrelated page.
The MCP text snapshot must also provide single-line accessible names without embedded quotation
marks. Visibly malformed quoting is refused; the raw text protocol cannot distinguish every
quote-containing name from appended attributes, so those names are outside this adapter's contract.

Positive completeness requires consistent ARIA position/total metadata or an explicit
`expectedCount`, checked against all observed members. Missing, unknown, malformed, gapped or
contradictory metadata cannot establish a complete collection. Busy, omitted or unsupported
members also refuse selection. **Absence of virtualization hints is not proof of completeness.**
An author-supplied total is trusted input; the engine cannot detect an incorrect total that
happens to equal a virtualized window. A host that knows logical collection coverage can instead
provide its own Driver facts. No implementation claims to enumerate invisible backend results.

The adapter retains exact root/member/action/control identities and revalidates them rather
than accepting a fresh same-name replacement. Reorder, replacement, removal, changed conditions
or a newly disabled action expire selection. There is no automatic retry or neighbor fallback.
Accessibility capture and its DOM measurement must share an unchanged mutation revision;
even an external label change in that window refuses dispatch. Host policy changes also expire
the binding, including registry-only changes that do not mutate the DOM.
Ownership is checked at initial capture and again at dispatch. Current property-only element
references are inspected directly rather than inferred from mutation records; this is not a
claim to detect every property change that was subsequently reverted. Browsers lacking native
element-reference reflection are tested with conservative property-input fixtures, without
claiming those fixtures change their accessibility tree. Inaccessible closed-shadow ownership
mechanisms are not supported; the AX membership check remains a separate safeguard.
As with ordinary refs, separate browser protocol calls are not an atomic application transaction;
changes after the final guard can still race. A dispatched mutation is never rolled back.

For a collection-targeted `select` step, Chrome supports native select controls only. A custom
popup needs a separate continuation contract tying its eventual option to the original member
and prerequisites. Until that is available, the adapter refuses before opening the popup;
it never commits an unchecked second click. Ordinary non-collection selects are unchanged.

## Verified prefixes (#380)

Both collection forms accept `minCount` instead of `expectedCount` for an explicit `index`.
It must be a safe integer at least `index + 1`; mixing the two counts or combining `minCount`
with predicate `choice` is invalid. The minimum describes coverage from the logical start,
not the number of visible rows or the eventual total.

```ts
const target = {
  collection: {
    links: { scope: "#feed", member: ":scope > a[href]" },
    order: "dom", index: 1, minCount: 2,
  },
};
```

The same `index: 1, minCount: 2` works with `root`, `itemRole` and `target` in the role form.
`CollectionObservation.prefixLength` is a driver fact: that many initial members have been
verified from the logical start, in DOM order with no gaps. When `complete` is false, core
requires an integer `prefixLength >= minCount` and `prefixLength <= items.length`. A complete
observation can also satisfy a minimum, but it must still contain at least that many members.
Incomplete observations without this fact never authorize a click. Existing declarations without
`minCount` still require complete membership. A prefix cannot prove a total-count assertion,
select the last member, or authorize a predicate choice.

Chrome requires `aria-posinset` values 1 through `minCount` on the initial members. Missing,
gapped or offset positions refuse selection. `aria-setsize` may be absent or `-1`; any supplied
positive totals must agree and cover the observed membership. Malformed or contradictory totals
and `aria-rowcount` are refused. These rules apply to declared CSS members too. The selector or
the absence of virtualization hints does not prove the logical start. A host whose application
exposes no such metadata can implement either observation port with its own positive start/order
facts and the same dispatch guarantees; Chrome does not infer them from scrolling or model output.

Chrome retains the first `minCount` exact members and their actions, and reports `complete: false`
with `prefixLength: minCount`. It rechecks the start, ordering, conditions, eligibility and exact
identities immediately before dispatch. Appending after that prefix preserves the selection;
inserting, removing, replacing or reordering a prefix member expires it. There is no retry or
neighbor substitution. A temporary insertion before the end of the verified prefix also expires
selection, even if the inserted node is removed before dispatch. Chrome records the boundary
child and following siblings at each ancestor of the last prefix member, then checks mutation
records in occurrence order using their recorded previous sibling. It does not infer a removed
node's former position from the final DOM. For CSS members, Chrome also reverses mutation
records on an inert document copy and checks both the declared scope and prefix after each
record. The scope must still match exactly the captured root, even when an external class
briefly makes it match a different list. This catches
transient relational-selector membership changes caused by tail attributes or descendants.
The live document is never modified by this reconstruction. CSS history is checked only when
records exist, with bounds of 16,384 copied nodes and 1,000,000 cumulative nodes across checks;
incomplete reconstruction refuses dispatch. Removed subtrees are snapshotted when the observer
delivers their records, so edits in later tasks after detachment cannot rewrite the observed
history. Snapshots belong to observer delivery batches, not just node identities. Reusing a
node in another task cannot overwrite its earlier detached state; reverse replay restores the
appropriate batch before undoing its records. Retention across all batches is bounded to
16,384 node snapshots; exceeding that bound refuses dispatch.

For a role prefix, name evidence records every declared `aria-labelledby` ID, including IDs
that do not resolve yet. Each reference records its resolved node identity (or absence) and
its name source: nonempty `aria-label`, or conservative markup/content evidence. A referenced
node's own `aria-labelledby` does not redirect this reference traversal. Chrome's accessibility
tree remains the authority for the current accessible name; these facts check continuity, not
an independent accessible-name implementation.

The same bounded inert history reconstruction checks reference resolution and source facts after
each mutation. Creating a previously missing label can change fallback naming and expires the
binding even if the label is removed before dispatch. Adding an unrelated sibling does not change
those facts. Descendant appends under an explicitly named label do not change its name evidence;
the collection's separate prefix checks still apply. Content-based labels are conservative: a
markup change inside them can expire a binding even when the resulting spoken name is unchanged.
Property-only changes and browser state not represented by DOM records are not reconstructed.

For built-in Chrome prefix selection, scope and member selectors must use DOM-recorded structural
facts. Supported pseudo-classes are `:scope`, `:root`, `:empty`, `:is`, `:where`, `:not`, `:has`,
and the first/last/only/nth child and of-type families. Nesting does not exempt a pseudo-class
from this restriction. Escapes, comments, pseudo-elements and other pseudo-classes are rejected
with `CollectionSelectionError.code === "unsupported"` before binding a prefix. This is a
conservative supported subset, not a claim that every rejected selector is unsafe.

HTTP-derived language, focus, URL fragment targets and other browser state are not reproduced
by the inert history document. For example, `:scope > a:not(:target)` is unsupported with
`minCount`, even if its current match is exactly the first two cards. A stable host-authored
class/attribute selector such as `:scope > a.card`, or a custom Driver with positive coverage
and continuity evidence, is the alternative. `expectedCount` and full-collection declarations
keep their existing selector contract; a prefix is not permission to assert an unknown total.

Tail attribute and text updates that leave membership unchanged are allowed, while
current action eligibility, conditions and exact identities are still revalidated. Each guard
starts from a private copy of the captured sibling sets, so repeated checks retain the same history.
Coherent `aria-setsize` updates may accompany an append without expiring prefix identities.
Observed suffix position metadata must not claim a position within the prefix; malformed suffix
positions are refused too. A suffix position that temporarily claims the prefix also expires
selection, even if the attribute is restored before dispatch.
Existing topology, accessibility, ownership and mutation-capture limits still apply. A mutation during accessibility capture is refused, even if it might be an append.
The final browser protocol call still has the race limitation described above.

Discovery, persistence and replay keep only the declaration. A discovery over `[A, B]` selects B;
a fresh replay over `[C, A, B]` selects A with no model calls. As with full collections, this
selection guarantee alone proves neither arrival nor a later business outcome. Attribute-based
selected-item receipts keep their stricter whole-scope mutation rules; a tail append can leave
that separate receipt unconfirmed even though selection dispatches once.

Run `npm run test:prefix-selection` for real Chrome DOM fixtures and the MCP test. Unit tests also
cover invalid minimums, absent prefix evidence, full-collection compatibility, discovery freeze,
save/load and independent replay for both forms.

## Reader ID (#370)

Either collection form accepts an optional `readerId`, a bounded ID (letters, digits, `_ . : -`,
at most 100 characters, the same shape as a selection ID). A host that reads different kinds of
collections with different code declares which reader a collection needs, instead of inferring it
from `root.name`, which then keeps one meaning: locating the list.

```ts
const target = {
  collection: {
    root: { role: "list", name: "Search results" },
    readerId: "catalog.v2",
    itemRole: "listitem", target: { role: "link" }, order: "dom", index: 0,
  },
};
```

Cairn only carries the ID. It is validated with the rest of the declaration, kept by
`persistentTarget`, discovery freeze and save/load, and handed to the driver unchanged on every
replay. It is not a DOM node identity, it is not a selection ID, and it never changes which
members are eligible or which one is selected. Two declarations with the same `root.name` and
different reader IDs reach the driver as different declarations.

A driver must declare the reader IDs it serves with the optional `Driver.readerIds` list. It
applies to both forms, so `observeCollection` and `observeLinkCollection` share one list. Core
checks it before it calls either port. When a target declares a `readerId`, the driver must list
that exact ID. An unlisted ID, a driver with no `readerIds`, and a driver written before this
feature all fail the step with `CollectionSelectionError("unsupported")` as a `handler` failure.
The driver is never asked to observe and nothing is clicked, so an older driver cannot read or
click its default list for a declaration that named a reader. Discovery applies the same check when
it accepts a selection. A target without a `readerId` is unaffected, and the new member is optional,
so existing drivers still compile.

A driver that lists an ID must still read with that reader and may throw `unsupported` itself.
It must not fall back to its default reader. The built-in Chrome adapter has no reader registry and
lists no IDs, so it refuses any declaration with a `readerId`. A host that subclasses or wraps it,
lists the IDs it serves in `readerIds`, and removes the field before delegating to the built-in
reader. `SelfHealingDriver` forwards `readerIds` from the driver it wraps.

A recognized ID relaxes nothing. Core still checks the declared full or prefix coverage, ordering, the declared count,
conditions, the selected action and its eligibility on whatever the reader returns, and the
dispatch guard is unchanged. A declaration without an ID replays exactly as before.

## Replay, repair and evidence

Replay resolves the current position anew. If a different resource becomes first, it is selected;
the old resource's label or locator must not be added as a fallback during freeze enrichment.
`persistentTarget` retains only the validated declaration. Ordinary `nth` remains the index
among identical-name matches and is unaffected.

A collection step always executes even if its state-like `expect` already holds: a previous
destination alone does not prove selection of the current item. Its post-condition is still
checked after dispatch, and request evidence keeps the existing per-step watermark.

Locator repair and surgical step repair cannot substitute a collection step. Automatic outcome
rediscovery is disabled for a Scenario containing one, including when a later goal fails. The
host must explicitly repair/re-author the declaration; no failed positional contract is silently
relearned into a different green flow. Legacy scenarios keep their existing repair behavior.

Selection is **not** arrival or business proof. Assertions remain unchanged. If the goal requires
the destination to represent the selected resource, the host must supply a sufficient explicit
check (for example a custom criterion with appropriate run-local evidence). A generic navigation
assertion still proves only arrival; the engine does not invent a resource-identity assertion.
The judgment contract continues to exclude steps/targets and include actual assertion semantics.

For an opt-in resource-key equality check tied to the actual selected click, see
[run-local selected-item evidence](selected-item-evidence.md). Its initial replay-only contract
does not infer identity from labels or change fixed-resource assertions.

Missing capability, insufficient coverage and invalid authoring/control prerequisites are
`handler` failures (environment), not application regressions. Missing/disabled targets or stale
bindings are resolution failures (script). `CollectionSelectionError.code` distinguishes these
conditions for consumers. Messages do not echo captured control values or collection contents.
Normal budget/cancellation wrapping covers observation and dispatch; no implicit model is used.

## Persistence and limits

Save a bare Scenario with the existing `saveSkillFile`/SkillStore. Loading retains its declaration;
runtime execution validates it, so an invalid collection must not become a suite cache miss that
automatically rediscovers. Automatic suite authoring/cache regeneration does not establish a
collection contract and is not the recommended authoring path for this initial API.
Older engines do not implement this opt-in field and must not be used for these new files. No
legacy fallback locators are included, reducing accidental execution by an unaware consumer.

Only DOM order and the declared semantic list types are supported. Ranking by date/price, visual
geometry, generic virtualized-page traversal and durable business-resource identity are separate
work. Runtime refs, browser registries and observations never enter saved target declarations.

## Verification

Unit regressions cover invalid schemas, exact conditions, complete ordered facts, absent and
disabled positions, duplicate refs, all existing targeted verbs, no mutation of frozen inputs,
independent replay, public browser composition and all repair gates. Browser fixtures cover
multiple/nested collections, duplicate action labels, partial coverage and pre-dispatch changes.
Run `npm run build && npm run test:collection-selection` for the browser and real Chrome/MCP fixtures;
it verifies fresh positional replay with zero model calls and refuses stale selections.
