import { expect, it } from "vitest";
import {
  discover,
  runScenario,
  type CollectionTarget,
  type Scenario,
  type Target,
  type TraceEvent,
} from "../src/index.js";
import { startTrace } from "../src/core/trace.js";
import { StubDriver } from "./support/doubles.js";

const rule = {
  root: { role: "list", name: "Results" },
  itemRole: "listitem",
  target: { role: "link" },
  order: "dom",
  from: "last-append",
  index: 1,
  minCount: 2,
} as const;
const choose = { kind: "click", target: { collection: rule } } as const;
const scroll = { kind: "scroll", direction: "down" } as const;
const scenario: Scenario = {
  name: "new results",
  assertions: [],
  steps: [{ kind: "goto", url: "https://app/" }, scroll, choose],
};
const replay = (driver: StubDriver, plan = scenario) =>
  runScenario(plan, {
    driver,
    reporter: { emit: async () => {} },
    llm: {
      id: "forbidden",
      complete: async () => {
        throw Error("unexpected model call");
      },
    },
  });

class List extends StubDriver {
  readerIds = ["custom"];
  collectionIdentityReaderIds: string[] = [];
  readers: (string | undefined)[] = [];
  navigations = 0;
  verified = true;
  override async goto(url: string) {
    this.navigations++;
    await super.goto(url);
  }
  root = "opaque-root";
  ids = ["A", "B", "C"];
  batches = [
    ["D", "E", "F"],
    ["G", "H"],
  ];
  mutate = () => {};
  override async scroll() {
    this.ids.push(...this.batches.shift()!);
  }
  async observeCollectionMembership(selection: CollectionTarget) {
    this.readers.push(selection.readerId);
    return { rootIdentity: this.root, identities: this.ids.slice() };
  }
  async observeCollection(selection: CollectionTarget) {
    this.readers.push(selection.readerId);
    this.mutate();
    return {
      order: "dom" as const,
      complete: false,
      conditions: [],
      verifiedPrefixLength: this.verified ? this.ids.length : 0,
      rootIdentity: this.root,
      items: this.ids.map((identity, position) => ({
        identity,
        position,
        target: { ref: identity, role: "link", name: identity, disabled: false, occluded: false },
      })),
    };
  }
  override async click(t: Target, ref?: string) {
    expect(t.text).toBe(ref);
    this.clicked.push(ref!);
  }
}

it("retains both network-free scrolls when freezing discovery", async () => {
  const driver = new List();
  driver.batches = [
    ["D", "E"],
    ["F", "G"],
  ];
  const answers = [
    { action: "scroll" },
    { action: "scroll" },
    { action: "click", selection: "new" },
    { action: "done" },
  ];
  const plan = await discover("Open second new result after two scrolls", {
    driver,
    baseUrl: "https://app/",
    selections: [{ version: 1, id: "new", target: choose.target }],
    llm: { id: "script", complete: async () => JSON.stringify(answers.shift() ?? { action: "done" }) },
  });
  expect(driver.clicked).toEqual(["G"]);
  const fresh = new List();
  fresh.ids = ["Q"];
  fresh.batches = [
    ["W", "X", "Y"],
    ["V", "Z"],
  ];
  await replay(fresh, JSON.parse(JSON.stringify(plan)));
  expect(fresh.clicked).toEqual(["Z"]);
  expect(plan.steps.map((step) => step.kind)).toEqual(["goto", "scroll", "scroll", "click"]);
});

it.each(["discovery", "replay"])(
  "surfaces membership transport failure in %s without retrying a load",
  async (mode) => {
    const driver = new List();
    driver.collectionIdentityReaderIds = ["custom"];
    const read = driver.observeCollectionMembership.bind(driver);
    const failure = Object.assign(new Error("MCP connection lost"), { kind: "transport" });
    driver.observeCollectionMembership = async (rule) => {
      if (driver.batches.length === 1) throw failure;
      return read(rule);
    };
    await expect(mode === "discovery" ? learn(driver) : replay(driver)).rejects.toBe(failure);
    expect(driver.batches).toHaveLength(1);
    expect(driver.clicked).toEqual([]);
  },
);

const wait = { kind: "waitFor", until: { text: "Ready" }, timeoutMs: 100 } as const;

class Staged extends List {
  override batches = [["D"], ["G", "H"]];
  ready = false;
  replace = false;
  override async snapshot() {
    if (this.ready && this.ids.length === 4) {
      if (this.replace) this.ids[0] = "replacement";
      this.ids.push("E", "F");
    }
    return this.ids.length > 3 ? [{ role: "heading", name: "Ready" }] : [];
  }
}

it("keeps the loading action and its count through discovery, waits and replay", async () => {
  const driver = new Staged();
  const events: TraceEvent[] = [];
  const answers = [
    { action: "scroll" },
    { action: "waitFor", until: wait.until },
    { action: "click", selection: "new" },
    { action: "done" },
  ];
  const plan = await discover("Open the second new result when ready", {
    driver,
    baseUrl: "https://app/",
    selections: [{ version: 1, id: "new", target: choose.target }],
    trace: startTrace(
      {
        emit: (event: TraceEvent) => {
          events.push(event);
        },
      },
      "0.0.0",
    ).scope("test"),
    llm: {
      id: "script",
      complete: async () => {
        const answer = answers.shift();
        if (answer?.action === "waitFor") driver.ready = true;
        return JSON.stringify(answer ?? { action: "done" });
      },
    },
  });
  expect(driver.clicked).toEqual(["E"]);
  expect(events.filter((e) => e.kind === "collection-append").map((e) => e.payload)).toEqual([{ action: 2, count: 3 }]);
  expect(plan.steps.map((s) => s.kind)).toEqual(["goto", "scroll", "waitFor", "click"]);
  const fresh = new Staged();
  fresh.ready = true;
  await replay(fresh, JSON.parse(JSON.stringify(plan)));
  expect(fresh.clicked).toEqual(["E"]);
});

it.each(["single", "repeated", "skipped", "replaced", "next-load", "short", "postcondition"])(
  "tracks a staged append across a %s wait",
  async (mode) => {
    const driver = new Staged();
    driver.ready = true;
    driver.replace = mode === "replaced";
    const steps: Scenario["steps"] = [scenario.steps[0]!, scroll];
    if (mode === "skipped") steps.push({ ...wait, expect: wait.until });
    else if (mode === "postcondition") steps[1] = { ...scroll, expect: wait.until };
    else steps.push(wait);
    if (mode === "repeated") steps.push(wait);
    if (mode === "next-load" || mode === "short") {
      if (mode === "short") driver.batches[1] = ["G"];
      steps.push(scroll);
    }
    steps.push(choose);
    const { result } = await replay(driver, { ...scenario, steps });
    if (mode === "skipped") expect(result.evidence.execution.actions[2]?.skipped).toBe(true);
    expect(driver.clicked).toEqual(mode === "replaced" || mode === "short" ? [] : [mode === "next-load" ? "H" : "E"]);
  },
);

it("counts from the most recent append", async () => {
  const driver = new List();
  await replay(driver, { ...scenario, steps: [scenario.steps[0]!, scroll, scroll, choose] });
  expect(driver.clicked).toEqual(["H"]);
});

it("never substitutes a prior batch for a skipped load", async () => {
  const driver = new List();
  await replay(driver, {
    ...scenario,
    steps: [scenario.steps[0]!, scroll, { ...scroll, expect: { url: "https://app/" } }, choose],
  });
  expect(driver.clicked).toEqual([]);
});

it("keeps a declaration pending through early decisions and includes late members", async () => {
  const driver = new List();
  driver.batches = [["D"]];
  const events: TraceEvent[] = [];
  const answers = [
    { action: "click", selection: "new" },
    { action: "scroll", direction: "down" },
    { action: "click", selection: "new" },
    { action: "click", selection: "new" },
    { action: "done" },
  ];
  const prompts: string[] = [];
  const plan = await discover("open second new result", {
    driver,
    baseUrl: "https://app/",
    selections: [{ version: 1, id: "new", target: choose.target }],
    trace: startTrace(
      {
        emit: (event: TraceEvent) => {
          events.push(event);
        },
      },
      "0.0.0",
    ).scope("test"),
    llm: {
      id: "script",
      complete: async (prompt) => {
        prompts.push(prompt);
        if (prompts.length === 4) driver.ids.push("E");
        return JSON.stringify(answers.shift() ?? { action: "done" });
      },
    },
  });
  expect(driver.clicked).toEqual(["E"]);
  expect(prompts[1]).toContain("no verified append");
  expect(events.filter((e) => e.kind === "gate" && e.payload.gate === "declared-selection")).toHaveLength(2);
  expect(events.filter((e) => e.kind === "collection-append").map((e) => e.payload)).toEqual([{ action: 2, count: 2 }]);
  expect(plan.steps.at(-1)).toEqual(choose);
  const fresh = new List();
  fresh.ids = ["Q"];
  fresh.batches = [["X", "Y", "Z"]];
  await replay(fresh, JSON.parse(JSON.stringify(plan)));
  expect(fresh.clicked).toEqual(["Y"]);
});

it.each(["replace", "reorder", "root", "short", "unverified", "duplicate", "selected"])(
  "blocks %s before dispatch",
  async (change) => {
    const driver = new List();
    if (change === "short") driver.batches = [["D"]];
    driver.mutate = () => {
      if (change === "replace") driver.ids[0] = "another-A";
      if (change === "root") driver.root = "replacement";
      if (change === "reorder") driver.ids.reverse();
      if (change === "unverified") driver.verified = false;
      if (change === "selected") driver.ids[4] = "another-E";
    };
    if (change === "duplicate") driver.batches = [["A", "D"]];
    await replay(driver);
    expect(driver.clicked).toEqual([]);
  },
);

const custom = { collection: { ...rule, readerId: "custom" } };
function learn(driver: List) {
  const answers = [{ action: "scroll", direction: "down" }, { action: "click", selection: "new" }, { action: "done" }];
  return discover("open second new result", {
    driver,
    baseUrl: "https://app/",
    selections: [{ version: 1, id: "new", target: custom }],
    llm: { id: "script", complete: async () => JSON.stringify(answers.shift() ?? { action: "done" }) },
  });
}

it("preflights identity support for the declared reader before navigation", async () => {
  const driver = new List();
  await expect(learn(driver)).rejects.toThrow(/identity/);
  await expect(
    replay(driver, { ...scenario, steps: [...scenario.steps, { kind: "click", target: custom }] }),
  ).rejects.toThrow(/identity/);
  expect(driver.navigations).toBe(0);
  await expect(replay(new StubDriver())).rejects.toThrow(/identity/);
});

it("uses only the declared reader for sampling and dispatch across runs", async () => {
  const driver = new List();
  driver.collectionIdentityReaderIds = ["custom"];
  const plan = await learn(driver);
  expect(driver.clicked).toEqual(["E"]);
  expect(new Set(driver.readers)).toEqual(new Set(["custom"]));
  const fresh = new List();
  fresh.collectionIdentityReaderIds = ["custom"];
  fresh.ids = ["A"];
  await replay(fresh, plan);
  expect(fresh.clicked).toEqual(["E"]);
  expect(new Set(fresh.readers)).toEqual(new Set(["custom"]));
});
