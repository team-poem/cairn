import { describe, expect, it } from "vitest";
import { copySelections } from "../src/core/discover/selection.js";
import type { Driver } from "../src/core/ports.js";
import type { DiscoverySelection } from "../src/core/discover/selection.js";

const declaration = { version: 2, id: "second", target: { collection: {
  root: { role: "list", choose: "page" }, itemRole: "listitem", target: { role: "link" },
  order: "dom", minCount: 2, index: 1,
} } } as const;
const unused = () => { throw new Error("no browser operations during validation"); };
const driver = { observeCollection: unused, observeCollectionRoots: unused, observeCollectionAtRoot: unused } as unknown as Driver;

describe("page-chosen collection declaration", () => {
  it("copies the declaration without needing a root name before navigation", () => {
    expect(copySelections([declaration], driver)).toEqual([declaration]);
  });

  it.each([
    { root: { role: "list", choose: "page", name: "Fixed" } },
    { root: { role: "list", choose: "first" } },
    { root: { role: "feed", choose: "page" } },
    { expectedCount: 2 },
    { choice: {} },
    { links: { scope: "#list" } },
    { index: 2 },
  ])("rejects contradictory page-root declarations before any read: %o", fields => {
    const target = { collection: { ...declaration.target.collection, ...fields } };
    expect(() => copySelections([{ ...declaration, target } as DiscoverySelection], driver)).toThrow();
  });

  it("does not allow a page-chosen root without a declared count", () => {
    const { minCount: _min, ...collection } = declaration.target.collection;
    expect(() => copySelections([{ ...declaration, target: { collection } } as DiscoverySelection], driver)).toThrow();
  });
});
