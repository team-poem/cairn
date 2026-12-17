# Declared selections in discovery (#343, phase 1)

A host can approve "open the current first item" before discovery runs. Without a declaration,
discovery freezes the member it clicked, so replay opens that same member or asks for repair after
the list changes. `DiscoverOptions.selections` carries the approved rule through discovery and
freeze. Replay then resolves it on each run with the existing
[collection position](collection-selection.md) and [predicate choice](predicate-selection.md)
contracts. This adds no step verb, no replay path and no model call on replay.

For a named version 1 [last-append](collection-selection.md#the-most-recently-appended-batch-387)
rule, an early selection with no sufficient batch emits a `declared-selection` gate.
The next decision receives the failure. No click occurs and the declaration stays
available; the rejected decision does not end the current rendering interval.

```ts
const scenario = await discover("Open the first post and check its detail", {
  driver, llm, baseUrl,
  selections: [{
    version: 1,
    id: "first-post",
    target: { collection: { root: { role: "list", name: "Posts" }, itemRole: "listitem",
      target: { role: "button", name: "Open" }, order: "dom", index: 0, expectedCount: 2 } },
    expect: { role: "heading", text: "Details" },
    verify: {
      source: { kind: "attribute", scope: "item", attribute: "data-post-id" },
      destination: { kind: "attribute", selector: "#post", attribute: "data-post-id" },
    },
  }],
});
```

## Declaration

- `version: 1` and a bounded `id` (letters, digits, `_ . : -`, at most 100 characters).
  IDs are unique within one call. At most 16 declarations are accepted.
- `target` is a complete `Target` with only `collection`, validated by `validateCollectionTarget`.
  It is persisted verbatim, including an optional [`readerId`](collection-selection.md#reader-id-370),
  which discovery never rewrites. A `readerId` the driver does not list in `Driver.readerIds` is
  refused as `unsupported`. A `choice` must use constant predicates. Binding references
  (`{ bindingId }`) need a source from the same run and are refused in discovery.
- `expect` is an optional host-approved post-condition (`url`, `text`, `role` or `requestStatus`)
  for the selection step. It must not depend on which member is selected.
- `verify` optionally declares a [#327 binding](selected-item-evidence.md): a source key on the
  selected member or action, and a destination key read after the selection step. A `choice`
  requires `verify`, because replay of a choice requires its binding.

All declarations are validated and copied before the first browser operation. An invalid shape,
a missing `Driver.observeCollection`, or a `choice` on a Driver without
`clickWithSelectedItemEvidence` throws `CollectionSelectionError` before navigation.

## Binding a declaration to one action

The system prompt and each decision prompt list the declarations not yet used. The model consumes
one with `{"action":"click","selection":"<id>"}` and no `ref`, `text`, `role`, `nth` or `value`.
The model chooses when the action happens. The engine chooses the member. A decision that names an
unknown or used ID, uses another action, or adds locator fields is not run. It is recorded as a
failure for the next decision and as a `declared-selection` gate. Each declaration is consumed by at
most one executed action. An ordinary click by ref or name never consumes a declaration. It keeps
its fixed-resource meaning, even when its element belongs to the declared collection.

The declared action runs through the replay step handler: `Driver.observeCollection`, core
coverage, conditions and position or predicate validation, then exact-ref dispatch. A `choice`
dispatches through `clickWithSelectedItemEvidence` and requires a complete key receipt. Discovery
discards that key. Policy vetting, cancellation and budget wrapping apply as for any action.

If the declared action fails at any point, discovery stops. It returns a truncated scenario with
reason `selection-failed`, holding only the steps confirmed before it and no assertions. The
application may have received the click, so no retry, neighbor or fallback click is attempted.
A discovery that finishes without consuming every declaration returns `truncated: true` with
reason `selection-unbound`. A suite does not freeze a truncated scenario.

## Freeze

The selection step persists `{ kind: "click", target: { collection } }`, with the declared
`expect` when given. The model's reason for the selection, and for every decision after it, can
name the member, so discovery drops it. The selection step and every later step carry no `intent`,
and neither do their `action` trace events or the `done` event. Steps before the selection keep
theirs. Runtime refs, observed labels and resource keys never enter the scenario, trace payloads
or binding.

Evidence from the first consumed selection onward can describe the member discovery happened to
select: its URL, its API request, its page text. The freeze therefore applies these rules:

- From the first selection step onward, steps keep only host-declared expects. No expect is derived.
- `navigated` and semantic `expect` assertions are dropped.
- A `request-status` assertion is kept only when a request before the selection satisfies it.
- `no-failed-requests`, `no-console-errors` and `user` assertions are kept.
- Each dropped assertion emits a `grounding` gate. Once a selection is consumed, every `grounding`
  gate carries only the assertion kind and a fixed reason, because the assertion's values and a
  grounding reason's URLs can name the member.
- `unprovenAction` and its `unproven-action` gate consider only requests sent before the first
  selection. A later one can name the member, and the rule below decides it.
- Each consumed selection with `verify` adds `{ kind: "custom", name: id, params: binding }`.
  The binding's source and destination prefixes are the frozen steps through that selection.

A scenario whose only proof was observed after the selection, and that declares no `verify`, fails
closed on replay as all-vacuous. This is intended: nothing frozen can show that this run's selection
reached its destination.

A binding proves only its own selection step. It never stands in for a later step. When a step
after the first selection, other than a consumed selection, carried a condition the freeze cannot
keep, that step has no frozen proof. Such a condition is a derived expect on a later action, such as
the request a Save click fired, or any `waitFor`, whose condition the model wrote from this run's
member. A dropped `request-status` assertion counts too, unless a request sent by a selection step
satisfies it: a Load comments click whose GET was checked only by that assertion would otherwise
replay as passing without sending it. So does a mutation a later step sent on a path with no stable
prefix, which no check can express. Discovery then returns `truncated: true` with reason
`selection-unproven`. A later action
with no observed outcome is unaffected and stays advisory, as it is without a declaration. To wait
for the selected destination, declare `expect` on the selection.

## Replay

Replay is unchanged. Load the scenario and run it with `runScenario`. For a frozen binding, pass the
scenario's custom binding params as `selectedItemEvidence.bindings`, register `selectedItemEquals`
under the selection ID, and supply a `judgmentKey`. Replay selects the current member and needs no
model. Selecting B and arriving at C fails the binding. Missing evidence is required inconclusive.
Rediscovery and repair stay refused for collection steps.

## Plain links (phase 2)

A declaration's `target` can also be a [plain-link collection](link-selection.md):
`{ collection: { links: { scope, member, action?, group? }, order: "dom", index, expectedCount } }`.
For an indexed selection, `minCount` can replace `expectedCount` in either form.
Discovery freezes that minimum, not an observed length, item label or URL.
Discovery handles it only through `Target` validation and the replay step handler, so nothing in
this contract changes. Its `verify` uses the link key pair,
`{ source: { kind: "href" }, destination: { kind: "location" } }`, which compares the selected
link's destination with the arrival observed after the step. A link declaration requires
`Driver.observeLinkCollection`, and its `verify` requires `Driver.clickLinkWithDestination`; either
missing throws `CollectionSelectionError` before navigation. With that `verify`, discovery
dispatches through the same guarded destination click as replay, so a link replay would refuse
(another tab, a download, the same document, a non-http link) is refused before the click and the
selection fails. Discovery discards the observed destination. A link selection without `verify`
dispatches as a plain exact-ref click. `version: 1` declarations keep their meaning.

## Choose a named collection on the page (#386)

Use a version 2 declaration when the host knows the member position but can identify the
collection only after discovery reaches the page:

```ts
selections: [{ version: 2, id: "second-card", target: { collection: {
  root: { role: "list", choose: "page" }, itemRole: "listitem", target: { role: "link" },
  order: "dom", index: 1, minCount: 2,
} } }]
```

This form requires an index and either `minCount` or `expectedCount`. Existing `readerId`,
conditions, `expect` and compatible `verify` declarations keep their meaning. Missing driver
ports or an unsupported reader ID are rejected before navigation. Plain links and predicate
choices are not supported in this form.

For a custom `readerId`, list the ID in both `Driver.readerIds` (named replay) and
`Driver.collectionRootReaderIds` (page discovery). Implement both root ports for that reader:
inheriting Chrome's built-in ports does not make them understand a custom ID. Version 1 and
frozen named rules still need only `readerIds`. A declaration without a reader ID needs no ID list.

`Driver.observeCollectionRoots` lists candidates with a driver handle, a unique replay name,
and their one-based position among observed roots for this reader, **before** filtering. If
the first list is unnamed, the next list keeps position 2. Never infer a replay name from
nearby text. Drivers must keep observations for different pending declarations distinct.
The model sees the name, position and a turn-local token, not the driver handle. No candidates
on an intermediate page is normal. The model responds with
`{"action":"click","selection":"second-card","root":"<token>"}`. Missing, stale or mismatched
tokens run no action and produce a `declared-selection` gate and feedback for the next decision.
Once the model has seen a nonempty candidate list, discovery drops free-text decision reasons
and does not freeze model-authored semantic `expect` assertions, even if the declaration is
never used. Both can repeat unchosen names on a later turn. Mechanical checks still use observed
evidence and can carry host criterion IDs. Earlier navigation steps keep their intent; a run
that never shows candidates keeps its usual semantic checks.

A declaration can offer up to 128 roots at once. Driver handles are limited to 256 characters;
names longer than 512 characters are excluded rather than truncated. Chrome samples a top-level
document. If more than 128 uniquely named roots qualify for sampling, or the DOM changes during
sampling, it offers none on that turn; ordinary navigation can still proceed. Within that limit,
Chrome omits lists whose requested member has no usable action or whose declared control
conditions do not match. It checks the chosen list again before clicking.

`Driver.observeCollectionAtRoot` measures the named collection against the node bound to the
chosen handle. Its exact refs must still guard that same unique root at dispatch. A different
node with the same name during discovery invalidates the selection; no fallback or retry is
allowed. After a successful click, only the ordinary named collection rule is frozen. A fresh
replay deliberately accepts a new node with that unique name, even at another position, and
selects its current member. Candidate lists, observation handles and member details are not
selection metadata in the scenario or trace.
Chrome uses the existing [exact-ref dispatch guard](collection-selection.md); the final browser
check and the input command are separate protocol calls, not an atomic DOM transaction.

## Verification

`test/discovery-selection.test.ts` covers positional and predicate declarations through discovery,
save/load and fresh replay with changed lists and zero model calls. It also covers a B to C
destination mismatch, freeze filtering, binding to one action, unbound and invalid declarations,
an action, a read or a `waitFor` after the selection that loses its only proof, a later mutation
with no stable path, the member's ID kept out of the trace, later and `done` reasons and
`unprovenAction`,
unchanged behavior without declarations, uncertain dispatch, incomplete coverage, cancellation and
budget. `npm run test:discovery-selection` runs discovery and replay against real Chrome/MCP. It
covers a reordered same-document list, a matching destination and a rejected mismatched destination.
For page-chosen roots it also covers navigation through an over-limit page, candidate eligibility,
root replacement before dispatch, and replay after the chosen list moves.
