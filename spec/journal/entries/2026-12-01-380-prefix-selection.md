---
issue: 380
pr: null
status: in-progress
summary: Select positions from a verified prefix without requiring the collection total
next: Review and merge the prefix selection implementation
---

`minCount` opts either collection form into a contiguous prefix. `prefixCount` is an explicit
runtime driver fact; `complete` keeps its existing total-membership meaning. This separation
prevents an old driver or a visible virtualized window from silently authorizing a prefix click.

Chrome uses consecutive ARIA positions beginning at one and retains exact identities through
the required prefix. Appends after it are allowed; prefix changes, including removal followed
by restoration, refuse dispatch. Discovery preserves the declaration and fresh replay resolves
the current position without a model. Full collections and predicate choices keep their guards.
