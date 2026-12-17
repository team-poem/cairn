import { CollectionSelectionError, appendWindow, requireReaderSupport, type AppendWindow } from "./collection.js";
import type { Driver } from "./ports.js";
import type { CollectionDeclaration, CollectionTarget, Step } from "./types.js";

type Members = Omit<AppendWindow, "offset">;
interface Pending {
  rule: CollectionTarget;
  current?: Members;
  batch?: AppendWindow;
  loading?: { action: number; start: number };
}

async function sample(driver: Driver, rule: CollectionTarget): Promise<Members | undefined> {
  try {
    const { rootIdentity, identities } = await driver.observeCollectionMembership!(structuredClone(rule));
    if (typeof rootIdentity !== "string" || !rootIdentity.trim() || !Array.isArray(identities)) return;
    const ids = Array.from(identities);
    if (ids.some((id) => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length) return;
    return { rootIdentity, identities: ids };
  } catch (error) {
    // Missing/unstable lists are normal during navigation. A broken driver
    // must stop the run, not prompt the model to repeat a loading action.
    if (error instanceof CollectionSelectionError && error.code !== "invalid" && error.code !== "unsupported") return;
    throw error;
  }
}

/** One run, one entry per pending declaration. Sample on return and again immediately
 * before the next action: delayed rendering belongs to the same loading action. */
export class Appends {
  private readonly pending = new Map<CollectionDeclaration, Pending>();
  constructor(
    private readonly driver: Driver,
    rules: (CollectionDeclaration | undefined)[],
    private readonly report: (action: number, count: number) => void,
    private readonly check: () => void,
  ) {
    for (const rule of rules)
      if (rule?.from) {
        requireReaderSupport(driver, rule);
        this.pending.set(rule, { rule });
      }
  }

  get active() {
    return this.pending.size > 0;
  }

  private async read(entry: Pending) {
    this.check();
    const next = await sample(this.driver, entry.rule);
    this.check();
    const previous = entry.current;
    entry.current = next;
    if (
      !next ||
      !previous ||
      previous.rootIdentity !== next.rootIdentity ||
      !previous.identities.every((id, i) => id === next.identities[i])
    ) {
      entry.batch = entry.loading = undefined;
    } else if (entry.loading && next.identities.length > entry.loading.start) {
      entry.batch = { ...next, offset: entry.loading.start };
    }
  }

  async before(kind: Step["kind"] | "note", rule?: CollectionDeclaration) {
    if (kind === "goto") {
      this.reset();
      return true;
    }
    for (const entry of this.pending.values()) await this.read(entry);
    // A wait observes the same load. Keep sampling to catch replacement or
    // reorder, but attribute delayed members to the preceding input.
    if (kind === "waitFor") return true;
    // A rejected decision is not an action boundary.
    if (rule?.from && !this.ready(rule)) return false;
    for (const entry of this.pending.values()) {
      if (entry.loading && entry.batch && entry.batch.offset === entry.loading.start)
        this.report(entry.loading.action, entry.batch.identities.length - entry.batch.offset);
      entry.loading = undefined;
    }
    return true;
  }

  async after(action: number, kind: Step["kind"], consumed?: CollectionDeclaration) {
    if (consumed) this.pending.delete(consumed);
    for (const entry of this.pending.values()) {
      if (kind !== "waitFor" && entry.current) entry.loading = { action, start: entry.current.identities.length };
      await this.read(entry);
    }
  }

  reset() {
    for (const entry of this.pending.values()) entry.current = entry.loading = entry.batch = undefined;
  }

  private ready(rule: CollectionDeclaration) {
    const batch = this.pending.get(rule)?.batch;
    return !rule.from || (batch && batch.identities.length - batch.offset >= rule.minCount);
  }

  bind(driver: Driver, rule?: CollectionDeclaration): Driver {
    const batch = rule && this.pending.get(rule)?.batch;
    if (!batch) return driver;
    return new Proxy({} as Driver, {
      get: (_, key) => {
        if (key === appendWindow) return batch;
        const value = Reflect.get(driver, key, driver);
        return typeof value === "function" ? value.bind(driver) : value;
      },
    });
  }
}
