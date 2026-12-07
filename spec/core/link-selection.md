# Declared positions over plain links (#343, phase 2)

A grid of ordinary links has no accessible list root and no `listitem` members, so the
[collection position](collection-selection.md) contract cannot address it, and legacy `nth` only
counts links with the same accessible name. `Target.collection.links` lets the host declare which
links form the collection. Discovery executes the declaration, the freeze keeps it, and every replay
resolves it against the current page with no model call. The same
[declared selection](discovery-selection.md) carries it through discovery, and the same Scenario
persists it for hand-authored replay.

```ts
const target = {
  collection: {
    links: { scope: ".grid", member: ":scope > a" },
    order: "dom",
    index: 1,
    expectedCount: 3,
  },
};
```

With `[A, B, C]` this selects B. After a reorder to `[C, A, B]`, a fresh replay selects A.

## Declaration

`links` is exclusive with the role form: `root`, `itemRole`, `target`, `conditions` and `choice` are
refused, and so is any unexpected field. All selectors are nonblank strings of at most 512 characters.

- `scope` must match exactly one element in the top-level document. It bounds the collection and
  its continuity guard. No match fails as `missing`; several fail as `ambiguous`.
- `member` runs as `scope.querySelectorAll(member)` and must start with `:scope`. Every match is a
  member. A member that contains another member fails as `ambiguous`.
- `action` is optional. Without it, the member itself must be the link (`<a href>`). With it, the
  selector runs inside the member, for example `{ member: ":scope > .card", action: "a[href]" }`.
- `group: "destination"` requires `action`. It allows a member to hold several links when they all
  resolve to the same `href`, such as a card's image link and title link. The member still counts
  once, and the first link in DOM order receives the click. Links with different destinations
  leave the member without an action. Equal URLs in different members are never merged.
- Supply either `expectedCount` (an exact total) or `minCount` (a verified prefix); `index` must
  be below that count. With an exact total, a wrong host count that happens to equal the size
  of a lazily loaded window cannot be detected.

For a growing `<ul id="feed">`, declare `links: { scope: "#feed", member: ":scope > li",
action: "a[href]" }, order: "dom", index: 1, minCount: 2`. The numbered list items establish
positions; their links receive clicks. A pair of bare links is not a numbered set, even if the
anchors carry `aria-posinset`. The built-in driver refuses them. See
[verified prefix](collection-selection.md#verified-prefix-of-a-growing-collection-380) for
driver evidence and checks at dispatch.

Predicate `choice` and `conditions` are not supported for links.

An optional `readerId` has the same meaning as in the role form. See
[reader ID](collection-selection.md#reader-id-370).

## Membership, order and visibility

The member list is the declared selector's DOM order. CSS visual order (`order`, `row-reverse`,
grid placement) is never read. A member keeps its position whatever it shows: a badged or
"official" card that matches the selector is counted.

- An off-screen member, outside the viewport or a scroll container, is counted and can be
  selected. The Driver's click scrolls it into view. Occlusion is only measured for a member in
  the viewport.
- A member that is not rendered (`display: none`, `hidden`, `aria-hidden`, zero opacity, hidden
  visibility) or that belongs to host-excluded UI refuses the whole collection. It is not skipped,
  so the requested position never shifts to the next usable link. A host that wants such members
  left out declares that in the selector.
- A member whose link is missing, ambiguous, not an `<a href>`, or has no accessibility node keeps
  its position with no action. Selecting it fails; the engine never clicks a neighbor.

## Driver boundary

Links have their own optional Driver ports, so the role form's ports and their types stay as they
were before links existed. A Driver written against those types keeps compiling and never receives
a link declaration or a link key.

| Port | Receives | Without it |
| --- | --- | --- |
| `observeLinkCollection(selection)` | the link declaration (`LinkCollectionScope`) | the collection is refused as `unsupported` before any action |
| `clickLinkWithDestination(target, ref)` | the selected link's exact ref | a link `verify` is refused in discovery before navigation; replay clicks plainly and the relation stays unconfirmed |
| `readLinkArrival()` | nothing | the relation stays unconfirmed |

`observeLinkCollection` returns the same `CollectionObservation` as the role form, one item per
member in the reported range. Core checks the requested coverage, positions and the selected action, which must
be a `link` (its name is not checked, because an image link may have none).
`Driver.observeCollection` receives only the role form (`CollectionTarget`), and
`clickWithSelectedItemEvidence` and `readResourceKey` receive only attribute keys.
`Target.collection` holds either form (`CollectionDeclaration`). `validateCollectionTarget` returns
the form its argument is typed as: `CollectionTarget` for a role-form target, as in 2.9.8,
`LinkCollectionScope` for a link-form target, and `CollectionDeclaration` for a plain `Target`. A
missing port never becomes a pass.

The Chrome adapter passes every accessibility `link` row (at most 4,096) to one guarded DOM
measurement. In the page it resolves `scope`, `member` and `action`, and binds each member's link to
its exact accessibility node. The existing collection guard applies unchanged: the same mutation
revision as the accessibility capture, host-ownership policy, incoming `aria-owns` checks, and no
shadow roots, frames or `aria-owns` inside the scope. Each selected link's `href` and `target` are
part of the measured signature. A change to the protected membership, order, selected node or destination before
dispatch expires the selection with no click and no re-resolution.

## CSS selection history

With `minCount`, a scope such as `.active + ul` may change when a sibling changes class,
even if the two selected list items never move. If the active marker switches from one list
to another and back, Chrome refuses the earlier binding. A fresh selection while the other
list is active can select from that list. Changing text in an unrelated sibling does not
switch either list.

For selectors that can depend on other nodes, the driver checks past matches by reversing
recorded DOM edits in a detached document. It never reverses edits on the application page.
Simple local selectors do not require a copy. The check is bounded (32,768 copied nodes,
524,288 cumulative node-count units across queries); when the driver cannot reconstruct a
historical match it declines the click. This is evidence about DOM mutations, not a history
of CSSOM updates, navigation fragments, focus or other browser-only state.
For example, `.marker:focus + ul` can select a list while its preceding button has focus.
Appending, editing or removing only text in an unrelated status message cannot move that
button or its neighboring list. For selectors known not to depend on text, these mutations
need no detached replay. The final live check still requires the focused scope, prefix and
bound link. The text exception does not cover an attribute or element change, a changed
external label, or a rule such as `:empty` that uses text to choose its scope. Mixed edits and
unrecognized selectors still need history evidence and may be refused. This does not track
every intermediate focus change.

## Verifying the destination selected in this run

Selecting the right position and arriving at the right destination are separate checks. Bind a link
selection with `source: { kind: "href" }` and `destination: { kind: "location" }` in a
[selected-item binding](selected-item-evidence.md), or as `verify` on a discovery declaration. These
key kinds pair only with each other and only with a link collection. Attribute keys stay with the
role form.

- The source key is the selected link's `href` as it resolves in the final continuity check, the
  same evaluation that confirms the exact node and plants the departure marker immediately before
  dispatch. A `<base href>` or `href` that differed at an earlier read cannot become the expected
  value.
- The guarded click requests an accessibility snapshot in its own MCP response. Its top-level
  `RootWebArea` UID identifies the document in the tab that received the click. Chrome passes
  that UID to `evaluate_script` when reading the departure marker, and again at the after-step
  boundary to read the document's URL independently of the link. A different tab cannot resolve
  the UID, even if it has the same URL. A missing or replaced document leaves the relation
  unconfirmed. The driver never retries the click or uses an unbound read. No tab title is changed.
- The binding's destination prefix must equal its source prefix: a later step, such as a `goto` or
  a breadcrumb, could reach the selected href itself and hide a wrong arrival.
- Both sides drop the fragment. The query is compared exactly. Redirects are compared on where the
  browser landed, so a redirect that changes the URL fails. A host whose links redirect to a
  canonical URL declares the canonical `href` or uses an attribute binding on a role collection.
- Values over 256 characters cannot be compared and leave the relation unconfirmed.

Chrome refuses, in that final check and so before dispatch, a selected link that opens another tab,
downloads, is not `http(s)`, or points at the current document apart from its fragment. The link's
target is its own `target` attribute, or the first `<base target>` when that attribute is missing or
empty. Chrome resolves an empty `target` this way, although the HTML spec keeps it, so
`target=""` under `<base target="_blank">` opens a new tab and is refused. Only an empty target or
exactly `_self` counts as the same tab. Any other value, including ` _self` with whitespace, is
refused. Discovery with a link
`verify` dispatches through the same check, so it refuses these links before clicking too.
Otherwise the check plants a document-local marker. If the marker survives, no new document
committed, and the relation is unconfirmed (required inconclusive). A pushState-only navigation is
therefore unconfirmed too. A newly opened tab is unconfirmed. Selecting B and arriving at C fails;
missing or stale arrival evidence cannot pass. A matching destination does not prove unrelated
business outcomes.

A full navigation usually takes longer than the default 2,000 ms source deadline. Pass a larger
`selectedItemEvidence.timeoutMs` on replay. A late result is unconfirmed, never retried.

The arrival is sampled once. A script redirect that runs after that read is not seen. A `<base href>`
changed after the final check makes the browser follow another URL than the expected one, so the
relation fails. Neither can authorize another click.

The frozen step keeps only the declaration. It never holds the discovery item's address, label or
refs as a post-condition.

## Verification

`test/link-selection.test.ts` covers discovery, save/load and fresh replay after a reorder with zero
model calls, the same replay through the self-healing wrapper, a discovery that refuses a link the destination check cannot observe before dispatch,
a B-to-C destination mismatch, and declaration validation.
`test/browser/link-collection.browser.test.ts` measures real DOM in Chrome: DOM versus visual order,
a badged first card, off-screen members, wrapped and grouped cards, hidden members, empty,
ambiguous, nested, miscounted and invalid scopes, pre-dispatch changes, and the destination
check's single dispatch, a real same-tab navigation that confirms, a page title that names the
selected link, which cannot stand in for the arrival, a `<base href>` that differs
between earlier reads and the final check, which cannot confirm, and its refusals (new tab,
`<base target>`, an empty `target` under `<base target="_blank">`, a whitespace-padded `_self`,
download, same document, non-http). A link's own `_self` under `<base target="_blank">` still dispatches.
`test/driver-compatibility.test.ts` runs a Driver written against the 2.9.8 port
(`test/support/driver-2.9.8.ts`), which `npm run typecheck` compiles. Its link collection and link
`verify` are refused before it observes or clicks anything.
`npm run test:link-selection` also runs `scripts/test-link-selection.mjs` against real Chrome/MCP
with full-document navigation: a reorder, a redirect to another post that fails, a swallowed click
that stays inconclusive, a click that closes the original tab so another tab showing the expected
post is selected, which stays inconclusive, a temporary switch that sends every read after the click
to another tab showing the expected post while the run's tab redirects elsewhere, which fails, a discovery that refuses a `target="_blank"` link
without opening it, grouped image and title links, and a click that only pushes the selected href
while every read is sent to another tab at that URL, which stays inconclusive. Switching tabs only
for the departure-marker read also leaves the check inconclusive and both original titles intact.
