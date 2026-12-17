import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ChromeDevToolsDriver, discover, loadSkillFile, runScenario, saveSkillFile, SelfHealingDriver } from "../src/index.js";
import type { CollectionObservation, CollectionTarget, DiscoverySelection, Driver, Target, TraceEvent } from "../src/index.js";
import { startTrace } from "../src/core/trace.js";
import { StubDriver } from "./support/doubles.js";

const source = { role: "list", choose: "page" } as const;
const base = { itemRole: "listitem", target: { role: "link" }, order: "dom", index: 1, minCount: 2 } as const;
const selection: DiscoverySelection = { version: 2, id: "second", target: { collection: { ...base, root: source } } };
const chosenName = "Reading list";
const named = { ...base, root: { role: "list", name: chosenName } };
const unrelated = "Suggested list";
const done = { action: "done" };
const use = (root?: string) => ({ action: "click", selection: "second", root });
type Candidate = { id: string; name: string; position: number };
type List = { name: string; members: string[] };
const chosen = (): List => ({ name: chosenName, members: ["First article", "Private second article"] });
const other = (): List => ({ name: unrelated, members: ["Other A", "Other B"] });

/** The model reads the candidates actually offered on this turn; never guess IDs from list names. */
function candidates(prompt: string, id = "second"): Candidate[] {
  for (const line of prompt.split("\n")) {
    const json = line.replace(/^\s*-?\s*/, "");
    if (!json.startsWith("{")) continue;
    const data = JSON.parse(json);
    if (data.selection === id && Array.isArray(data.candidates)) return data.candidates;
  }
  throw new Error("No candidate list for " + id);
}

/** Holds the node (a List object) across the model decision. Replay has no such handle. */
class Lists extends StubDriver {
  roots = [other(), chosen(), other()];
  readonly readerIds = ["host-reader"];
  readonly collectionRootReaderIds = ["host-reader"];
  readonly namedReads: CollectionTarget[] = [];
  private captured = new Map<string, List>();
  private refs = new Map<string, { list: List; member: string }>();
  async observeCollectionRoots() {
    this.captured.clear();
    return { candidates: this.roots.flatMap((list, i) => {
      if (!list.name || this.roots.filter(root => root.name === list.name).length !== 1) return [];
      // This reader deliberately reuses its own IDs on the next observation.
      const id = "private-driver-handle-" + i;
      this.captured.set(id, list);
      return [{ id, name: list.name, position: i + 1 }];
    }) };
  }
  async observeCollectionAtRoot(request: CollectionTarget, id: string) {
    const node = this.captured.get(id);
    if (!node || node.name !== request.root.name || !this.roots.includes(node)) throw new Error("stale root");
    return this.members(node, request);
  }
  async observeCollection(request: CollectionTarget) {
    this.namedReads.push(request);
    const node = this.roots.find(root => root.name === request.root.name);
    if (!node) throw new Error("root not found");
    return this.members(node, request);
  }
  private members(list: List, request: CollectionTarget): CollectionObservation {
    if (this.roots.filter(root => root.name === list.name).length !== 1) throw new Error("ambiguous root");
    return { order: "dom", conditions: [], complete: request.minCount === undefined,
      ...(request.minCount !== undefined ? { verifiedPrefixLength: list.members.length } : {}),
      items: list.members.map((member, position) => {
        const ref = "private-member-ref-" + this.refs.size;
        this.refs.set(ref, { list, member });
        return { position, disabled: false, target: { role: "link", name: member, ref, occluded: false, disabled: false } };
      }) };
  }
  override async click(target: Target, ref?: string) {
    if (!ref) return super.click(target);
    const row = this.refs.get(ref);
    if (!row || !this.roots.includes(row.list) || row.member !== target.text) throw new Error("stale member");
    this.clicked.push(row.member);
  }
}

function learn(driver: Driver, answers: Array<(prompt: string) => object>, events: TraceEvent[] = [], decl: DiscoverySelection = selection) {
  let i = 0;
  return discover("Open the current second article", { driver, baseUrl: "https://app/start", selections: [decl],
    llm: { id: "scripted", async complete(prompt) {
      if (i >= answers.length) throw new Error("unexpected model call");
      return JSON.stringify(answers[i++]!(prompt));
    } }, trace: startTrace({ emit: event => { events.push(event); } }, "test").scope("page-root") });
}
const selectShown = (prompt: string) => use(candidates(prompt).find(c => c.position === 2)!.id);

describe("choose a collection during discovery (#386)", () => {
  it("keeps the chosen replay name, not the current observation or member", async () => {
    const driver = new Lists(), events: TraceEvent[] = [];
    driver.roots = [{ name: "", members: [] }, chosen(), other()];
    const decl: DiscoverySelection = { ...selection, version: 2,
      target: { collection: { ...base, root: source, readerId: "host-reader" } } };
    let publicIds: string[] = [];
    const scenario = await learn(driver, [prompt => {
      const choices = candidates(prompt);
      expect(choices.map(({ name, position }) => [name, position])).toEqual([[chosenName, 2], [unrelated, 3]]);
      publicIds = choices.map(choice => choice.id);
      return { ...selectShown(prompt), reason: "Avoid Suggested list; click Private second article" };
    }, () => done], events, decl);
    expect(scenario.truncated).not.toBe(true);
    expect(driver.clicked).toEqual(["Private second article"]);
    expect(driver.namedReads).toEqual([]);
    expect(scenario.steps[1]).toEqual({ kind: "click", target: { collection: { ...named, readerId: "host-reader" } } });
    const dir = await mkdtemp(join(tmpdir(), "cairn-page-root-"));
    try {
      const path = join(dir, "root.skill.json");
      await saveSkillFile(path, scenario);
      const saved = await readFile(path, "utf8");
      const persisted = saved + JSON.stringify(events);
      expect(persisted).not.toMatch(/private-driver-handle|private-member-ref|Private second article|Suggested list/);
      for (const id of publicIds) expect(persisted).not.toContain(JSON.stringify(id));
      expect(saved).not.toContain('"choose"');
      const loaded = await loadSkillFile(path);
      const fresh = new Lists(), model = vi.fn(async () => { throw new Error("model called during replay"); });
      const replay = () => runScenario(loaded, { driver: fresh, llm: { id: "forbidden", complete: model },
        reporter: { emit: async () => {} } });
      fresh.roots = [{ name: chosenName, members: ["New first", "New second"] }, other()];
      await replay();
      expect(fresh.clicked).toEqual(["New second"]);
      expect(fresh.namedReads[0]).toMatchObject({ readerId: "host-reader", root: named.root });
      fresh.roots.push(chosen());
      await replay();
      expect(fresh.clicked).toEqual(["New second"]);
      expect(model).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports missing, stale and unknown IDs and leaves the declaration available", async () => {
    const driver = new Lists(), events: TraceEvent[] = [];
    let seen = "";
    const assertRetry = (prompt: string) => {
      expect(prompt).toContain("ALREADY FAILED");
      expect(driver.clicked).toEqual([]);
    };
    const scenario = await learn(driver, [prompt => {
      seen = candidates(prompt)[0]!.id;
      return use();
    }, prompt => {
      assertRetry(prompt);
      expect(candidates(prompt)[0]!.id).not.toBe(seen);
      return use(seen);
    }, prompt => {
      assertRetry(prompt);
      return use("not-a-current-id");
    }, prompt => {
      assertRetry(prompt);
      return selectShown(prompt);
    }, () => done], events);
    expect(scenario.truncated).not.toBe(true);
    expect(driver.clicked).toEqual(["Private second article"]);
    expect(events.filter(e => e.kind === "gate" && e.payload.gate === "declared-selection")).toHaveLength(3);
  });

  it.each(["removed", "replaced", "duplicated"])("does not click a root %s while the model is deciding", async change => {
    const driver = new Lists();
    const scenario = await learn(driver, [prompt => {
      const click = selectShown(prompt);
      if (change === "removed") driver.roots.splice(1, 1);
      if (change === "replaced") driver.roots[1] = chosen();
      if (change === "duplicated") driver.roots.push(chosen());
      return click;
    }]);
    expect(scenario.truncationReason).toBe("selection-failed");
    expect(driver.clicked).toEqual([]);
    expect(driver.namedReads).toEqual([]);
  });

  it("passes an intermediate page with no candidates and chooses on the destination page", async () => {
    const driver = new Lists();
    driver.roots = [];
    driver.els = [{ role: "button", name: "Continue" }];
    const click = driver.click.bind(driver);
    driver.click = async (target, ref) => {
      await click(target, ref);
      if (target.text === "Continue") driver.roots = [other(), chosen(), other()];
    };
    const scenario = await learn(driver, [prompt => {
      expect(candidates(prompt)).toEqual([]);
      return { action: "click", text: "Continue", reason: "navigate to the lists" };
    }, selectShown, () => done]);
    expect(driver.clicked).toEqual(["Continue", "Private second article"]);
    expect(scenario.steps[1]?.intent).toBe("navigate to the lists");
  });

  it("does not publish a driver error containing member or candidate data", async () => {
    const driver = new Lists(), events: TraceEvent[] = [];
    driver.observeCollectionAtRoot = async () => { throw new Error("private-member-ref: Private second article"); };
    const scenario = await learn(driver, [selectShown], events);
    expect(scenario.truncationReason).toBe("selection-failed");
    expect(JSON.stringify(events)).not.toMatch(/private-member-ref|Private second article/);
    expect(driver.clicked).toEqual([]);
  });

  it.each([false, true])("keeps candidate text out of an unbound trace and file (semanticChecks=%s)", async semanticChecks => {
    const driver = new Lists(), events: TraceEvent[] = [];
    driver.roots = [chosen(), other()];
    driver.els = [{ role: "button", name: "Continue" }];
    const observe = driver.observe.bind(driver);
    driver.observe = async () => ({ ...(await observe()), logic: {
      console: [], requests: [{ method: "GET", url: "https://app/api/status", status: 200 }],
    } });
    // With semantic checks on, finish a turn later, when there are no longer any offers.
    let names: string[] = [], first = true;
    const scenario = await discover("Read the status", { driver, selections: [selection], semanticChecks,
      criteria: [{ id: "C1", text: "The status request succeeded" }],
      trace: startTrace({ emit: event => { events.push(event); } }, "test").scope("page-root"),
      llm: { id: "scripted", async complete(prompt) {
        if (prompt.includes("Propose the verification assertions")) return JSON.stringify([
          { kind: "expect", criterion: names.join(" or ") },
          { kind: "request-status", urlIncludes: "/api/status", status: 200, criterionIds: ["C1"] },
        ]);
        const rows = candidates(prompt);
        if (first) {
          first = false;
          names = rows.map(row => row.name);
          if (semanticChecks) {
            driver.roots = [];
            return JSON.stringify({ action: "click", text: "Continue", reason: names.join(" / ") });
          }
        } else expect(rows).toEqual([]);
        return JSON.stringify({ action: "done", reason: names.join(" / "), assertions: [
          { kind: "expect", criterion: names.join(" and ") }, { kind: names[0] },
        ] });
      } },
    });
    expect(names).toEqual([chosenName, unrelated]);
    expect(scenario.truncationReason).toBe("selection-unbound");
    expect(scenario.assertions).toContainEqual(expect.objectContaining({ kind: "request-status", criterionIds: ["C1"] }));
    const dir = await mkdtemp(join(tmpdir(), "cairn-unbound-root-"));
    try {
      const path = join(dir, "partial.json");
      await saveSkillFile(path, scenario);
      const saved = await readFile(path, "utf8"), trace = JSON.stringify(events);
      for (const name of names) {
        expect(saved).not.toContain(name);
        expect(trace).not.toContain(name);
      }
      expect(events.some(event => event.kind === "gate" && event.payload.gate === "grounding")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps ordinary semantic checks when no root was offered", async () => {
    const driver = new Lists(), criterion = "The status is visible";
    driver.roots = [];
    const scenario = await discover("Read the status", { driver, selections: [selection], semanticChecks: true,
      llm: { id: "scripted", async complete(prompt) {
        if (prompt.includes("Propose the verification assertions")) return "[]";
        expect(candidates(prompt)).toEqual([]);
        return JSON.stringify({ action: "done", assertions: [{ kind: "expect", criterion }] });
      } },
    });
    expect(scenario.assertions).toContainEqual(expect.objectContaining({ kind: "expect", criterion }));
  });

  it.each(["incomplete prefix", "wrong exact count"])("still rejects %s on the selected root", async kind => {
    const driver = new Lists(), read = driver.observeCollectionAtRoot.bind(driver);
    const isPrefix = kind === "incomplete prefix";
    const count = isPrefix ? { minCount: 2 } : { expectedCount: 3 };
    const decl: DiscoverySelection = { version: 2, id: "second", target: { collection: {
      root: source, itemRole: "listitem", target: { role: "link" }, order: "dom", index: 1, ...count,
    } } };
    driver.observeCollectionAtRoot = async (request, id) => {
      const observation = await read(request, id);
      if (isPrefix) observation.verifiedPrefixLength = 1;
      return observation;
    };
    const scenario = await learn(driver, [selectShown], [], decl);
    expect(scenario.truncationReason).toBe("selection-failed");
    expect(driver.clicked).toEqual([]);
  });

  it.each(["observeCollectionRoots", "observeCollectionAtRoot"] as const)("requires %s before navigation", async port => {
    const driver = new Lists(), go = vi.spyOn(driver, "goto");
    Object.defineProperty(driver, port, { value: undefined });
    await expect(learn(driver, [])).rejects.toMatchObject({ code: "unsupported" });
    expect(go).not.toHaveBeenCalled();
  });

  it("rejects an inherited Chrome root port before navigating with a named-only host reader", async () => {
    class NamedOnly extends ChromeDevToolsDriver {
      readonly readerIds = ["host-reader"];
      override observeCollection({ readerId: _readerId, ...request }: CollectionTarget) {
        return super.observeCollection(request);
      }
    }
    const driver = new NamedOnly();
    const go = vi.spyOn(driver, "goto").mockRejectedValue(new Error("unexpected navigation"));
    const decl = { ...selection, version: 2, target: { collection: { ...base, root: source, readerId: "host-reader" } } } as const;
    await expect(learn(driver, [], [], decl)).rejects.toMatchObject({ code: "unsupported" });
    expect(go).not.toHaveBeenCalled();
  });

  it("forwards root reader support without extending it to other named readers", async () => {
    const inner = new Lists();
    inner.readerIds.push("named-only");
    const driver = new SelfHealingDriver(inner, { id: "unused", complete: vi.fn() });
    const go = vi.spyOn(inner, "goto");
    const decl = (readerId: string) => ({ ...selection, version: 2,
      target: { collection: { ...base, root: source, readerId } } } as const);
    await expect(learn(driver, [], [], decl("named-only"))).rejects.toMatchObject({ code: "unsupported" });
    expect(go).not.toHaveBeenCalled();
    const scenario = await learn(driver, [selectShown, () => done], [], decl("host-reader"));
    expect(scenario.truncated).not.toBe(true);
    expect(inner.clicked).toEqual(["Private second article"]);
    expect(scenario.steps[1]).toMatchObject({ target: { collection: { readerId: "host-reader" } } });
  });

  it("keeps version 1 on the named reader even when the driver supports both discovery ports", async () => {
    const driver = new Lists(), enumerate = vi.spyOn(driver, "observeCollectionRoots");
    await learn(driver, [() => use(), () => done], [], { version: 1, id: "second", target: { collection: named } });
    expect(enumerate).not.toHaveBeenCalled();
    expect(driver.namedReads).toHaveLength(1);
    expect(driver.clicked).toEqual(["Private second article"]);
  });
});
