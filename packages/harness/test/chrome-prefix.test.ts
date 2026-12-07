import { expect, test } from "vitest";
import { suffixPositionConflicts, prefixSelectorSupported } from "../src/adapters/drivers/chrome-prefix.js";

test.each([
  [null, false], ["3", false], ["4", false], ["2", true], ["1", true], ["0", true],
  ["-1", true], ["", true], ["3.5", true], ["three", true], ["9007199254740992", true],
] as const)("suffix position %s conflicts with prefix [1,2]: %s", (value, conflict) => {
  expect(suffixPositionConflicts(value, 2)).toBe(conflict);
});


test.each([
  [':scope > a', true], [':scope:has(.active) > a:not(.extra)', true],
  [':scope > a:nth-child(2n of :is(.card, .extra))', true],
  [':scope > a[href="https://example.test/:focus"]', true],
  [':scope:focus-within:has(.active) > a', false], [':scope:lang(en) > a', false],
  [':scope > a:not(:target)', false], [':scope:has(input:checked) > a', false],
  [':scope:future-state > a', false], [':scope::before', false],
  [String.raw`:scope:fo\63us > a`, false], [String.raw`:scope > a.c\61rd`, false],
  [':scope > a /* comment */', false], [':scope:/*state*/focus > a', false],
] as const)("prefix selector %s has reproducible state: %s", (selector, supported) => {
  expect(prefixSelectorSupported(selector)).toBe(supported);
});
