---
issue: 380
pr: null
status: in-progress
summary: Allow positional selection from verified prefixes of growing collections
next: Review the implementation and resolve the pre-existing README parity failure before merge.
---

Both collection forms accept minCount as an alternative to expectedCount for positional
selection. The minimum must cover index + 1. Predicate choices still require complete
membership. Drivers report prefixLength separately from complete, so an incomplete viewport
cannot authorize a click merely because it contains enough rows.

Chrome establishes the logical start with contiguous aria-posinset metadata. It binds the first
minCount exact members and revalidates their identities, order, actions and conditions before
dispatch. A tail append is allowed; changes within the bound prefix are refused without retry.
Missing start evidence remains unsupported by this reader. Hosts can supply application-specific
facts through the existing observation ports. No new interaction verb or replay model call is
introduced. Attribute-based selected-item receipts retain their existing whole-scope mutation
rules; prefix selection does not strengthen their separate business-evidence claim.

## Work log

- Read the standing decisions, journal status, architecture and collection/discovery specs,
  then retrieved issue #380 to establish the requested boundary and acceptance criteria.
- Read the requested ub-mode skill. Checked the worktree inventory; retained other worktrees
  and the pre-existing untracked .agents directory. No task-owned worktree required cleanup.
- Installed locked dependencies with npm ci --ignore-scripts because Vitest was absent.
- Added prefix regression tests first. The initial core run failed because minCount was an
  unsupported declaration field, confirming the missing behavior before implementation.
- Added mutually exclusive count types, runtime validation and explicit driver prefix facts.
  Updated Chrome's measurement and continuity guard while preserving full-collection behavior.
- Added tests for both forms: append, insertion, removal, replacement, reorder, changed target,
  missing or offset positions, too few members, invalid minimums and unsupported drivers.
  Added discovery/save/load/fresh replay cases that select A from [C, A, B] without a model.
- Added a real Chrome DevTools MCP fixture and an existing CI job step to run it. Updated
  the collection, link and discovery specifications and Driver port documentation.
- Ran typecheck, build, dependency boundaries and whitespace checks successfully. The final
  focused run passed 174 tests; the Chrome DOM suites passed 105 tests. Real MCP verified both
  collection forms, a single B click after append, zero clicks after prefix changes or an
  offset virtual window, and fresh replay selecting A with zero model calls.
- Ran the full workspace suite successfully (2,936 tests at that run), followed by the expanded
  focused regression set. Benchmark/script tests passed 398 of 399; the failure is README
  parity: HEAD's root README describes the 2.9.9 recording, but its package README still says
  2.9.2. Neither README was modified here. The demo suite passed all eight tests separately.
- Reran CLI, browser and HTTP-server checks outside the sandbox where required: sandboxed
  tsx IPC and local server/browser startup failed with permission errors.
- Looked for crapper, dryer and mutator in available tools and executable paths; none were
  available, so no complexity, duplication or mutation-tool result is claimed.

The full verification gate is not green because of the existing README mismatch. The project
requires reviewed integration through develop and reserves main for releases, so ub-mode's
main-line push instruction is not applied to this feature branch.
