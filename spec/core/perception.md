# Perception — candidates, selection, and observation identity

The engine selects what the model sees; Drivers measure browser state and execute actions.
Discover, explore, surgical step-heal, and locator-heal use the same selection and observation
protocol. Legacy Drivers remain supported. Related: [#198](https://github.com/team-poem/cairn/issues/198),
[targeting](targeting.md), [architecture](../architecture.md).

## Driver input

`snapshot({ perception: true })` requests ordinary `PageElement` semantics plus optional facts:

| Field | Meaning |
| --- | --- |
| `inActivePopup` | Measured membership in an active popup; not inferred from snapshot position. |
| `occluded` | Positive hit-test evidence of coverage when true. Missing measurement is unknown. |
| `clickable` | A measured interaction candidate. It does not prove that clicking produces an effect. |
| `clickableRegion` | Observation-local identity of the measured click region, for de-nesting labels. |
| `actions` | Optional measured eligibility per action, `supported` or `disallowed`; see below. |
| `ref` | An opaque Driver token for one observed node. Never a durable locator. |

Drivers supply candidates in source order before model ranking or truncation. Collection limits
remain a Driver limitation: the engine cannot restore candidates that capture omitted. Roles
and names retain accessible semantics; a clickable `StaticText` stays `StaticText`.

The consumer's `perceive` callback may correct state, filter, or reorder candidates. When keeping
a ref, it must preserve that candidate's accessible identity and role and use the ref once.
Names may differ only by surrounding whitespace or case; policy, dispatch and freeze retain
the raw canonical name. A synthesized row
must not borrow another row's ref. Full-snapshot duplicate ordinals survive transformations of
referenced candidates. Framework-owned checkbox state still belongs in this consumer seam;
the engine does not inspect a particular framework's internals.

Discover and explore reject invalid observation bindings before calling the decision model.
They can recover on a subsequent valid capture, with the existing step limit bounding repeated
invalid captures. Snapshot/consumer callback errors retain their own error behavior. A valid
final capture is also required before accepting policy goal completion at the step cap;
invalid final bindings leave discovery/exploration truncated and emit the same binding gate.
A valid JSON reply with a bad ref receives a binding diagnostic, separate from a JSON parse failure.
With a trace scope, every rejected capture emits `gate: perception-binding`, and every rejected
reference decision emits `gate: reference-binding`. Fixed trace messages describe the rejected contract
without echoing page content, Driver tokens, or model fields. Repeated rejections remain visible
when the loop exhausts its step cap before any decision. Discovery preserves its caller's phase,
including outcome-heal. Explore accepts an optional `trace: TraceScope` and emits these two gates
under `phase: explore`, including a rejected final pending-action capture. They are neither
executed actions nor page findings; a failing sink cannot alter recovery.

## Selection policy

The default prompt budget is 60 rows. Nonnegative integer budgets are hard caps, including zero.
Selection never mutates the source candidates:

1. Remove positively occluded candidates. Unknown/offscreen candidates remain eligible.
2. Assign at most 40 clickable-region representatives, preferring active-popup members, then
   original source order. Covered rows cannot consume a region or a quota slot.
3. Sort active-popup members first. Within each group, interactive roles or promoted clickables
   score 100, plus 10 per matching intent token; source order breaks ties.
4. Reserve five slots for intent-matching non-interactive evidence rows. Evidence already inside
   the cut, popup rows included, counts toward the five; only the shortfall is filled from missed
   evidence, replacing only as many non-evidence rows as actually fit. De-nested or over-quota clickable labels can
   still supply intent evidence, without receiving a clickable promotion score.
5. Present the retained rows in the order supplied to selection (after any consumer
   `perceive` transformation), with the active-popup group first. Relevance can change
   which rows fit, but never reorders survivors within a group. A position in a filtered
   listing is not proof of a position in the full collection.

This makes a trailing portal eligible ahead of background controls while keeping result text
available. A popup larger than the budget is itself truncated under the same score/tie rules;
evidence reservations may displace its lowest-ranked rows. The cap notice reports only eligible
candidates omitted by the row cap. Positively occluded rows and labels excluded by de-nesting or
the promotion quota do not inflate this count; over-quota labels retained as intent evidence do
remain eligible. Evidence replacements preserve the selected count. The semantic listing and
reference table use the same selection result and cap omission count.
A separate notice reports candidates excluded by positive occlusion, region de-nesting or
the promotion quota, and says the listing is not a complete page inventory. These exclusions
are counted from the post-`perceive` candidates, separately from cap omissions; they do not
imply that scrolling will reveal the excluded rows. Intent evidence retained by selection is
not a filtering loss. Ordinary ranked renders and observation renders share both notices.
If every candidate is filtered out, the semantic listing still carries the filtering notice;
an empty input stays empty. References appear only when actual references exist, so a zero row
cap or an entirely filtered capture never creates a ref.
With no optional facts, legacy ranking and evidence selection remain unchanged.

Optional [prepared selection diagnostics](trace.md#prepared-selection-diagnostics-302-version-111)
summarize raw, post-perceive, eligible and final candidate counts using this same selection result.
They do not rerank, retain page content, or establish model-call admission. Evidence-slot
replacements are reflected in final role counts; retained evidence is never counted as excluded.

## Temporary addressing and durable targets

The engine builds a separate reference table for each decision. Model tokens map to captured
Driver refs and canonical candidate descriptions. Raw Driver tokens are not sent to the model.
The [action-outcome comparison](action-outcomes.md) uses bounded raw rows plus host-corrected
state on matched controls before prompt selection; rotating handles do not count as a change.
Model prompts use a listing that describes each selected element
once, with its ref inline when the reference table binds it (#342). Elements without a ref keep
their ordinary row and stay addressable by name, role and ordinal. Each independent model request
includes the complete current listing and fresh refs, even when the semantic page is unchanged.
The listing reports omitted candidates under the same hard row budget. Discovery,
exploration and surgical-heal systems teach ref-only target actions. Optional model text agrees
when it equals the canonical name after trim/case normalization or is a nonempty case-insensitive
substring of that name; supplied role and ordinal must still match exactly. This tolerance does
not apply to a consumer's `perceive` callback. Contradiction feedback names the selected element's
canonical text, role and ordinal for the next decision; trace gates retain their fixed messages.
Current page/reference data precedes the final action
instruction. Measured clickable and active-popup facts neither change roles nor prove effects.

Reference-specific schemas and rules are included only when this observation has a nonempty
validated reference table (#246). Otherwise discovery, exploration, and surgical healing explicitly
say references are unavailable, omit ref action examples, and teach exact names with role and
duplicate ordinal instead. The choice is refreshed for each observation, including a capable
Driver temporarily returning no refs or selection filtering every referenced candidate. An
invented ref still fails the binding gate; guidance does not relax validation or retry limits.

A referenced decision is bound before ambiguity and `ActionPolicy` checks, which see its real
name, role, and full-snapshot ordinal. Unknown, expired, contradictory, duplicated, or fabricated
bindings fail; they never fall back to text or a neighboring duplicate. A decision attempt
consumes the table, and a newer observation supersedes the previous one. The engine rechecks
the bound observation and decision immediately before dispatch, including after asynchronous
locator enrichment and secret-origin checks.

To opt into exact-node addressing, a Driver implements `locateRef(ref)` and honors the optional
ref argument on `click`, `doubleClick`, `hover`, `type`, and `select`. Enrichment and dispatch
must use the same node. Resolving a ref to a name and then searching that name again does not
satisfy the contract. The existing step handler dispatches these actions; there is no new verb.

`locateRef` returns a persistent `Target`. The engine copies only `text`, `role`, `index`, `nth`,
and `selector` into the step, and refuses a ref action if no persistent locator is available.
Freeze and re-freeze never store the ref, browser handle, or observation generation. Step-heal
preserves original intent/expect; locator-heal forwards exact refs and never heals a stale ref
into a different node. Locator-heal instructions use its `name`/`ref`/`role`/`nth` response fields,
including `name: null`
for no match. They do not require an executable action or reason; the action schema remains
specific to discover, explore and surgical healing. Both repair paths accept policy/perception
options. Configured secret
values are redacted before their shared prompt rendering, following the existing value-only
redaction contract; names and Driver tokens retain their addressing meaning.

Locator-heal and surgical step-heal `maxHeals` limits count repair model requests, including requests that fail or yield
an unusable repair. The attempt is reserved immediately before the model call, after observation
succeeds. Failed policy checks, locator enrichment, or retry dispatch still consume that attempt.
Only successful repairs enter `heals`; locator-heal triggers `onHeal` only after a successful
retry. This history is not the request budget. Both defaults remain 5 requests **per healer layer**,
not a total-run budget:
a run that uses both locator and surgical healing can make 5 + 5 repair requests, with outcome
re-discovery budgeted separately. Increasing a cap does not add retries to an unrepaired step.
A one-replay failure and the yield from reusing one healer across multiple invocations are
different measurements. Increasing the default requires evidence rather than silently
compensating for failures now being counted.
An ordinary replay stops on an unrepaired divergent step; repeated calls or reuse of a
surgical healer still share its request cap.

Replay uses existing persistent locators with no LLM. Observation identity does not establish
durable business identity across later duplicate reordering, nor cross-observation identity for
idle-scroll pruning. Drivers without `locateRef` use legacy addressing without an exact-node
guarantee.

## Chrome capture and limits

The default driver pins Chrome DevTools MCP 1.8.0 and disables its explicit page-ID
routing to retain the selected-page/UID protocol. During connection initialization,
it negotiates `evaluate_script`'s public `waitForStableDom` boolean once.
Concurrent first calls share the entire connection and negotiation attempt. Failed initialization
can be retried. Closing the driver is terminal and also releases a transport still initializing.
Guard setup, perception facts and reference validation request `false` only when supported. This
includes the first guard call: arguments are prepared after negotiation. Older/custom
servers without the option use ordinary evaluation; a failed evaluation is never retried
with a different wait mode. Negotiation transport failures and timeouts abort initialization
and close the local transport; optional schema-discovery failures keep the legacy path.

When fast observation is supported, each perception capture first runs an ordinary evaluation
to give initial rendering MCP's bounded DOM quiet window, then installs the fast guard. Waiting
after installing the guard would retain initial candidate insertions as cohort mutations. This
readiness evaluation precedes the existing five evaluation boundaries around full/compact
capture, enrichment and dispatch; it never clears mutations retained after guard installation.
Older/custom servers without the option keep their existing evaluation sequence.

Read-only scripts can still observe an incomplete render. MCP's quiet window is a bounded
heuristic, not proof that all asynchronous UI work has finished: later mutations may still
require a fresh observation or cause a ref to be refused. Fast guard/facts/validation calls
retain navigation detection. Scroll, native inputs, legacy probes and other evaluations keep
ordinary waiting. Negotiation caching never caches a node validation.

Chrome `settle()` uses one bounded quiet window for current network activity and document
mutations (#175). A single nonexcluded request, an in-flight `[pending]` row, or a changed
document/revision restarts the window. Failed fetches and evicted pending evidence do not
stand in for active requests. A separate, expiring DOM observer retains only a revision;
it never clears or reuses exact-reference guards. Its probes use the negotiated fast
evaluation mode where available; a missing DOM measurement falls back to network waiting.
The wait clears the lookup snapshot cache so late rendering is visible to subsequent lookup.

`ChromeDriverOptions.settle` supplies defaults for engine and internal waits; per-call
`SettleOptions` override individual fields. `ignoreRequests` declares URL substrings that
do not count toward network idle. It neither removes evidence nor changes assertions or
the product's `benign` policy. Polling knowledge belongs to the consumer, not a universal
traffic heuristic. Both waits remain best-effort: a deadline or probe failure is not proof
of readiness. CSS-only animation, shadow/frame rendering and work scheduled after the
quiet window still require a step `expect` or explicit `waitFor`.

Opt-in Chrome capture requests the full MCP accessibility tree because compact snapshots can
omit listbox options. It excludes virtual `InlineTextBox` runs, which can share non-actionable
UIDs; the owning text row remains. Ordinary no-options snapshots keep their existing shape.
`promoteClickables` controls clickable/clickableRegion hints in perception snapshots while roles
stay accessible roles. Legacy snapshots retain their existing StaticText-to-button promotion.
Disabling that option leaves other measured perception facts and exact references available.
The perception tree does not populate the ordinary compact cache used by legacy lookup and
custom select's before/after option comparison.
Replay resolution retries with the full tree when a compact snapshot omits a frozen target.
These retry captures remain local to resolution and never overwrite the compact cache.
Exhausted retries discard the compact cache too: later decisions must not dispatch nodes that
an intervening render removed. A legacy `select` retry refreshes the compact before-open option
watermark **after** its retry
wait and **before** the verbose resolution capture. This excludes unrelated options that appeared
while waiting and keeps the successfully resolving verbose UID mapping last before dispatch:
a later compact capture could retire a verbose-only UID. Only select needs this extra compact
capture; other action retries retain their previous call count. This does not make capture and
click atomic or guarantee correct membership if another option appears between these calls.

For a referenced decision, `locateRef` takes an additional compact snapshot and finds the exact
captured UID there before computing persistent `index` and `nth`. It verifies unchanged name
and role, checks that the persistent target resolves back to that UID, and revalidates the
observation after capture and immediately before publishing the locator. This keeps new frozen
targets consistent with ordinary replay without changing existing frozen-target semantics.

A candidate visible only in the full tree can still be listed with an observation ref, but
Chrome refuses to freeze that ref when the compact capture cannot retain its exact node. A
missing or changed node, failed capture, or expired observation invalidates the references;
Chrome does not reuse the full-tree ordinal or substitute another same-named element. Such a
candidate requires a Driver with a durable locator strategy. Existing frozen option targets
retain their compact-miss/full-tree replay fallback.
Legacy text/nth targets do not record which capture pool supplied their ordinal. Their
compact-first/full-tree fallback remains compatible with existing freezes, but it cannot
promise exact identity when those pools differ. The stronger guarantee belongs to newly
bound exact refs that pass compact re-anchoring, not to every historical ordinal target.

The DOM probe measures foreground membership (see below), hit-test coverage, and roleless cursor
regions, including delegated click handlers. It treats
offscreen, clipped, detached, and shadow-tree hit tests as unknown. A cursor is only a candidate
hint. Complete document topology partitions fact probes into document-local batches without
changing candidate order or persistent ordinals. Unknown membership keeps the ordinary batch
isolation path. Mixed-frame or detached-UID batch failures are isolated; other measurable rows retain
their facts and region identity. Other non-transport failures stop the affected batch without
recursive retries, preserving candidates but withholding unmeasured facts and exact refs.
Transport failures abort the capture.

Exact refs are scoped to a Driver capture and guarded documents. Chrome validates selected-page
identity, original-node connectivity, and a DOM mutation guard before enrichment and dispatch.
The guard retains the original DOM objects for the selected role's entire positional cohort,
including unnamed peers. It rejects node replacement and changes involving that cohort,
its ancestors/descendants, or candidate insertion. Clearly unrelated clock, spinner and image
updates trigger a fresh accessibility capture instead of immediately expiring every ref.
That capture must preserve the role/name sequence and original DOM object order. Fresh MCP
UIDs are resolved back to the saved objects: compact capture can discard a verbose-only peer's
UID, so UID-string equality alone cannot establish continuity.

Indirect CSS/ARIA dependencies still require conservative validation. Each revalidation gets
at most two full captures and requires one capture interval without another mutation; a page
that changes throughout both attempts is refused even if those changes appear unrelated.
The guard does not promise liveness under continuous mutation, and candidate-tag/ancestor
checks can conservatively reject benign changes. Retained mutation records are capped at
4,096; overflow disconnects the observer, releases retained records/cohorts and expires refs.
If a captured semantic row is outside its document guard (including a shadow tree), or its
coverage cannot be measured, the entire capture uses legacy addressing: all documents share
persistent duplicate ordinals. Measured facts remain available. Actions, recapture, navigation,
and close expire prior refs; MCP dispatch uses the captured UID once without name-search retries.

For pages containing frames, Chrome privately parses the full tree's indentation and document
roots, including unnamed empty frames that do not appear in the legacy semantic parser. It
installs a guard in each exact Document before a definitive full capture, then retains the
original Document, parent iframe objects and semantic node objects. Cross-origin and nested
frames use MCP's owning-document evaluation context; cross-origin `window.frameElement` is not
required. Virtual InlineTextBox aliases remain excluded from node identity. Ignored AX scaffolding
is not evaluated or added to the persistent ordinal pool. Unsupported topology, missing child
roots, document changes during capture or unavailable measurements withhold refs.

Multi-document validation refreshes the full tree and verifies document tokens, parent ownership,
global role/name order and original node identity, partitioning evaluations by document. Every
captured document participates, including frames with no peers of the selected role. A closing
revision sweep detects changes in earlier documents while later documents undergo validation.
Main-document targets use these same checks: another frame can change their global ordinal.
An unchanged DOM revision cannot replace the accessibility capture, since CSSOM and media-query
changes can reveal peers without producing a MutationObserver record.
At most two capture intervals may be attempted; continuous mutation refuses the ref. These
checks do not make evaluation across contexts and final MCP dispatch atomic.

`locateRef` still re-anchors the exact captured UID into the ordinary page-global compact pool.
Root, owner and peer UIDs may rotate when they still resolve to the retained objects; the selected
UID must resolve to its original node. Durable Target fields, global compact index/nth, legacy
replay semantics and the single-document validation path remain unchanged. No document token or
frame handle is stored in a frozen target.

This is not a collector for every DOM node absent from accessibility. Fully nameless/roleless
widgets with no captured text still require a consumer Driver to supply candidates and durable
locators. The shared policy then applies to those candidates as it does to Chrome's.

## Foreground measurement contract (#303)

DOM-based adapters measure facts on exact nodes in one document-local batch. `inActivePopup: true`
means measured membership in a currently rendered foreground region **and** an unobstructed,
measurable candidate center. Missing membership is unknown, not proof that the node is background.
This is a selection hint, never permission to bypass targeting, occlusion or reference validation.
Core selection, duplicate ordinals and replay locators remain unchanged.

Chrome embeds the internal, MCP-independent `dom-foreground.ts` browser function. It is not a new
public API or an automatically enabled capability of third-party Drivers. Other adapters can use
the same contract and conformance fixtures without depending on Chrome transport internals.

The current measurement rules are:

- Recognize open native dialogs, visible standalone `dialog`/`alertdialog` roles, open popovers,
  and visible `dialog`, `alertdialog`, `listbox`, `menu`, `tree` or `grid` roots linked through a
  visible expanded control's `aria-controls`/`aria-owns`. A generic controlled disclosure region
  and an unrelated standalone listbox are not automatically foreground popups.
- For markerless layers, consider only fixed ancestors of supplied candidates. Require at least
  80% viewport coverage on **both** axes, pointer interception, and hit-test evidence above
  independent rendered content on at least three of five spread-out sample points. Merely being
  fixed, large or high-z-index is insufficient. A header, sidebar, click-through layer or lone
  fullscreen application root does not meet this fallback. This deliberately misses smaller or
  absolute-positioned unmarked overlays; it is not universal modal recognition.
- Apply existing center-point occlusion conservatively. Offscreen, detached, zero-size, hidden,
  transparent, shadow-tree and clipped candidates carry no foreground or occlusion claim.
  Nonrectangular CSS clipping also abstains. Covered parent controls do not inherit the child
  popup's priority. A measurable uncovered parent control may remain eligible alongside a child.
  Candidate visibility uses its computed value, so a descendant can restore inherited hidden
  visibility without another candidate's cached result suppressing it. `display:none` and
  `aria-hidden` exclusions still apply through ancestors. Native modal/popover top-layer boxes
  escape outer opacity and clipping; clipping inside the popup still applies. An exact positive
  hit takes precedence over nominal overflow ancestor boxes for positioned descendants. A miss
  outside a possible clip remains unknown rather than being labeled positively occluded.
- Recompute regions each batch; no active-region or geometry cache crosses capture boundaries.
  Closing, hiding, replacing or detaching a root cannot transfer its membership to another node.
  Measurement never focuses, scrolls, types, mutates the DOM or substitutes a same-named node.

Semantic roots are scanned once per batch (one selector query plus the optional popover query).
Ancestor exploration and style/rectangle reads are shared within the batch, not repeated document
scans per candidate. The fallback uses a fixed five-point sample per qualifying layer. Sampled
geometry can still be ambiguous: a fullscreen application over independent rendered siblings can
resemble an overlay. Hosts with stronger knowledge may supply facts through their own Driver;
the engine does not infer application-specific selectors or intent from geometry.

Facts are document-local. Frame batches measure their own viewport and cannot establish whether
an ancestor frame is covered in another document. Shadow DOM, arbitrary transforms, CSS masks,
animations and state changes after capture are not universally measured. No new frame/shadow
addressing guarantee or atomic snapshot/dispatch guarantee is introduced. Existing exact-node
reference validation remains responsible for refusing changed observations.

Reproduce with `npm run build && npm run test:foreground` (installed Chrome required). The shared
fixture and browser suite exercise both the standalone DOM function and Chrome's probe wrapper,
positive and negative regions, nested coverage, lifecycle, duplicate labels, unknown facts and
read-only behavior. They print local warm-probe timing rather than assert a machine-independent
latency bound. The MCP integration then captures the real accessibility tree, discovers and freezes
a two-action flow with scripted replies, and replays it with zero model calls. This is a synthetic
browser check, not a live-model benchmark or a claim of general discovery success improvement.
The fixture only saves the expected input value; empty and incorrect values are checked not to
navigate, and discovery/replay must type the correct value before reaching the saved destination.

## Measured action eligibility (#352)

Context rows (headings, static text) stay in the listing as state evidence, and a row with no
role or `clickable` hint can still be a working widget. So the model's choice is not filtered by
role. A Driver or the consumer's `perceive` callback may additionally attach
`actions: { click?, doubleClick?, hover?, type?, select? }` to a row, each `supported` or
`disallowed`. Three states exist and a missing key is the third, unknown.

- Only `disallowed` changes behavior. The engine rejects that action on that exact row before
  dispatch, in discovery, exploration, step repair and locator repair alike, and the next decision
  is the model's own. It never redirects to a similarly named row.
- The fact belongs to the observation that carried it. The observation copies each row's
  well-formed facts when it is built, so a host that later changes its own `actions` object
  cannot lift or add a restriction while the model decides. It is read from the row bound to the
  decision's ref when the decision binds, so duplicate names, rotating refs and locator
  enrichment after the check cannot attach or reuse eligibility from another row or snapshot.
  A decision with no ref, a legacy Driver, a partial measurement and any other action on the same
  row are unknown. `clickable: false` and `disabled` keep their existing meaning.
- A rejection counts toward the consecutive-block limit with policy rejections, never executes,
  and runs before policy and budget-consuming dispatch. Ordinary frozen replay does not consult it.
- The trace carries `gate: action-eligibility` with the verb and a fixed reason, and no names,
  refs, values or URLs. The model feedback names the action it chose and nothing else from the page.

The reference Chrome driver measures one source. A row whose computed `pointer-events` is `none`
reports `click`, `doubleClick` and `hover` as `disallowed`: the pointer lands on whatever lies
beneath, and the driver still reports success without firing the row's handler. It reads nothing
for `type` or `select`, which need no pointer. A descendant that opts back in with another
`pointer-events` value can receive the pointer and bubble to the row, and so can the row's or a
descendant's generated `::before` or `::after` content, and a child inside an open shadow tree,
which retargets to its host. A subtree of more than 64 elements, shadow descendants included, is too
large to scan. Each of these leaves the row unknown. A labelable control with an associated
label (wrapping or `for=`) whose own `pointer-events` is not `none` also stays unknown: the click
can land on that label, which activates the control, and Chrome checks the box on the same ref. A
label that is itself `none` is scanned like the row, descendants, generated content and open shadow
trees included, and shares the 64-element limit. A closed shadow root cannot be read from page
script, and no read-only probe detects one: `attachShadow` throws on a host that has a root but
attaches one otherwise, and `attachInternals` can be taken only once. So the row, a label, or any
scanned element that may host a shadow root and has no readable `shadowRoot` leaves the row
unknown, even if it hosts no root. The elements that may host one are the DOM spec's list
(`article`, `aside`, `blockquote`, `body`, `div`, `footer`, `h1` to `h6`, `header`, `main`, `nav`,
`p`, `section`, `span`) and any valid custom element name, defined or not. A bare `button`, `input`
or `a` with only text, `b`, `em` or `i` children is not a possible host and is still measured
disallowed. The cost is that a row holding a `span` or `div` stays unknown even when nothing
in it takes the pointer. The safe direction is unknown.
An on-screen `pointer-events: none` control already fails the foreground hit test and leaves the listing as occluded; the measurement
covers the rows that test cannot reach, such as offscreen or clipped ones. Chrome drops an inert
subtree from the accessibility tree, so `inert` never becomes a row and is not measured. Any other
refusal comes from a host through `perceive`.
