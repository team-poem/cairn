/**
 * The lifecycle event stream (spec/core/trace.md): everything a run does becomes one flat,
 * ordered, versioned sequence of events. `TraceSink` (ports.ts) is the port a host implements;
 * this module owns the envelope — seq/ts stamping, the seq-0 header, per-case scoping. Emission
 * is fire-and-forget: a sink that throws is swallowed, a trace must never change a verdict.
 */
import type { TraceSink } from "./ports.js";
import type { TargetChoiceAudit } from "./target-choice.js";
import type { SelectionDiagnostic } from "./selection-diagnostics.js";
import type { GuidanceScopeDiagnostic } from "./guidance-scope.js";
import type { Assertion, AssertionResult, RunUsage, Step, Target, Verdict, StepErrorKind, ContractIdentity, ScenarioProvenance, TruncationReason } from "./types.js";

/** Header `major.minor` (spec/core/trace.md §Versioning): minor = additive, major = envelope change.
 * 1.1 — `step.payload.attachment` (#160), an optional new field: readers of 1.0 skip it.
 * 1.2 — `freeze.payload.unprovenAction` (#190), same rule.
 * 1.3 — `freeze.payload.observedBeforeLastMutation` (#203), destination advisory summary.
 * 1.4 — `gate: idle-scroll` (#177), a scroll step dropped at freeze; `stepRef` is its original index.
 * 1.5 — `step.payload.errorKind`, `assertion.payload.statuses`/`reason` (#212): the typed signals a verdict's class is read from.
 * 1.6 — perception/reference binding gates and the explore phase (#221).
 * 1.7 — typed locator-choice evidence; no change to proof grading.
 * 1.8 — inconclusive assertion reason (#248).
 * 1.9 — freeze/verdict contract identity and context provenance (#196).
 * 1.10 — budget-exhausted and structured budget verdict metadata (#284).
 * 1.11 — content-free prepared decision selection summaries (#302).
 * 1.12 — opt-in no-progress gates and content-free cycle counters (#309).
 * 1.13 — `gate: page-guidance`, fixed diagnostics for host page guidance (#304).
 * 1.14 — required inconclusive custom checks (#314).
 * 1.15 — bounded page-guidance expiration and its incomplete reason (#340).
 * 1.16 — scoped-click diagnostics and unconfirmed dispatch on page-guidance gates (#356).
 * 1.17 — `gate: action-eligibility`, a measured-disallowed action rejected before dispatch (#352).
 * 1.18 — action-no-progress gate and incomplete reason (#353).
 * 1.19 — `freeze.payload.unattributedCriteria` (#355), host criteria with no attributed request check.
 * 1.20 — `gate: declared-selection` and its truncation reasons (#343).
 * 1.21 — run-local append counts (#387). */
export const TRACE_VERSION = "1.21";

export type TracePhase = "discover" | "explore" | "replay" | "heal";

interface Envelope {
  /** Total order, monotonic per trace; 0 is always the `trace` header. */
  seq: number;
  /** Wall clock, epoch ms. */
  ts: number;
  /** Absent on lifecycle events (trace / case / run-end). */
  phase?: TracePhase;
  /** `SuiteCase.id` (or scenario name for a bare run); absent on run-level events. */
  caseRef?: string;
  /** Step index in the (frozen) scenario. */
  stepRef?: number;
}

export type TraceEvent = Envelope &
  (
    | { kind: "collection-append"; payload: { action: number; count: number } }
    | { kind: "selection"; payload: SelectionDiagnostic }
    | { kind: "budget-exhausted"; payload: import("./budget.js").BudgetExhaustion }
    | { kind: "target-choice"; payload: TargetChoiceAudit }
    | { kind: "trace"; payload: { version: string; runId: string; engine: { name: "cairn"; version: string } } }
    | { kind: "run-end"; payload: { passed: boolean; usage?: RunUsage } }
    | { kind: "case-start"; payload: { id: string; intent: string; skillRef?: string; cached: boolean } }
    | {
        kind: "case-end";
        payload: { verdict: Verdict; usage?: RunUsage; discovered: boolean; heals: number; truncated?: boolean; truncationReason?: TruncationReason };
      }
    /** A discover-loop decision: an executed/failed step, or the model's `done` (no `step`). */
    | { kind: "action"; payload: { step?: Step; intent?: string; ok: boolean; error?: string; done?: boolean } }
    /** A gate firing — the engine did something different than asked, and says so (trust: no silence). */
    | {
        kind: "gate";
        payload: { gate: "policy" | "no-progress" | "action-no-progress" | "ambiguity" | "grounding" | "parse-retry" | "perception-binding" | "reference-binding" | "unproven-action" | "idle-scroll" | "page-guidance" | "action-eligibility" | "declared-selection"; action?: string; reason: string;
          code?: TruncationReason; repeatedTransitions?: number; recoveryTurns?: number; lastDirection?: "up" | "down";
          expirations?: number; limit?: number } & Partial<GuidanceScopeDiagnostic>;
      }
    /** Emitted by the freeze CALLER (the suite owns `caseHash` — pattern ≠ data, core never reads it). */
    | {
        kind: "freeze";
        payload: {
          ref: string;
          caseHash?: string;
          contract?: ContractIdentity;
          provenance?: ScenarioProvenance;
          assertions: { user: number; derived: number; unknown: number };
          truncated?: boolean;
          /** `METHOD url` of a flow action no frozen check can prove (#184) — advisory. */
          unprovenAction?: string;
          /** Destinations observed before the last qualifying mutation (#203); advisory, not failure. */
          observedBeforeLastMutation?: string[];
          /** Host criteria no surviving request check was proposed for (#355); advisory, not failure. */
          unattributedCriteria?: string[];
        };
      }
    /** `attachment` is a ref, never bytes (§Attachments) — stamped by the Tracer from this event's
     * own `seq`, so call sites hand `emit` the bytes and never the id. */
    | { kind: "step"; payload: { step: Step; ok: boolean; skipped?: boolean; error?: string; errorKind?: StepErrorKind; attachment?: string } }
    | {
        kind: "assertion";
        payload: {
          assertion: Assertion;
          passed: boolean;
          detail?: string;
          /** 1.5 (#212): the structured signals behind the verdict's class, so a viewer can
           * reproduce `classifyFailure` from the trace without reading `detail`. */
          statuses?: number[];
          reason?: "judge-failed" | "no-handler" | "inconclusive";
          required?: true;
          origin: "user" | "derived" | "unknown";
          checkedBy: "code" | "model";
        };
      }
    | {
        kind: "heal";
        payload:
          | { layer: "locator"; broke: Target; became: Target; judgedBy: "original" }
          | { layer: "step"; broke: Step; became: Step; judgedBy: "original" };
      }
  );

type DistributedOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

/** What call sites pass to `emit` — the envelope stamps (`seq`, `ts`) are the Tracer's job. */
export type TraceEmission = DistributedOmit<TraceEvent, "seq" | "ts">;

/** Build an `assertion` event payload from a judged result. origin absent = frozen before
 * provenance shipped → "unknown", never guessed (fail-closed); `expect` is the only
 * model-judged kind (invariant #4). */
export function assertionPayload(r: AssertionResult): Extract<TraceEvent, { kind: "assertion" }>["payload"] {
  return {
    assertion: r.assertion,
    passed: r.passed,
    detail: r.detail,
    ...(r.statuses ? { statuses: r.statuses } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.required ? { required: true as const } : {}),
    origin: r.assertion.origin ?? "unknown",
    checkedBy: r.assertion.kind === "expect" ? "model" : "code",
  };
}

/** Owns one trace's envelope: the seq counter, ts stamping, and sink error isolation. Not a port —
 * the port is `TraceSink`; a Tracer only exists when a host passed one (absent sink = no Tracer,
 * call sites no-op via `?.`). */
export class Tracer {
  #seq = 0;
  readonly #sink: TraceSink;

  constructor(sink: TraceSink) {
    this.#sink = sink;
  }

  /** True when the sink stores attachment bytes. Call sites check it before *capturing* bytes at
   * all — a screenshot nobody stores should never be taken (same zero-cost stance as no sink). */
  get acceptsAttachments(): boolean {
    return typeof this.#sink.attach === "function";
  }

  /**
   * `attachmentData` is a data URL the event refers to; the id is derived from this event's own
   * `seq` (§Attachments), which is why the Tracer stamps it and not the call site — `seq` is
   * unique and totally ordered, so a healed step's two frames stay two attachments instead of
   * one overwriting the other.
   */
  emit(event: TraceEmission, attachmentData?: string): void {
    // A sink must never fail the run: swallow, don't rethrow — tracing is evidence, not control flow.
    try {
      const stamped = { ...event, seq: this.#seq++, ts: Date.now() } as TraceEvent;
      if (attachmentData !== undefined && stamped.kind === "step" && this.#sink.attach) {
        const id = String(stamped.seq);
        // Bytes first, then the line that references them: a run cut short between the two leaves
        // an unreferenced sidecar (harmless) rather than a reference that resolves to nothing.
        this.#sink.attach({ id, data: attachmentData });
        this.#sink.emit({ ...stamped, payload: { ...stamped.payload, attachment: id } });
        return;
      }
      this.#sink.emit(stamped);
    } catch {
      /* deliberately ignored */
    }
  }

  /** Flat correlation, not containment: a scope only stamps `caseRef`, the seq counter is shared. */
  scope(caseRef: string): TraceScope {
    return new TraceScope(this, caseRef);
  }
}

export class TraceScope {
  readonly #tracer: Tracer;
  readonly caseRef: string;

  constructor(tracer: Tracer, caseRef: string) {
    this.#tracer = tracer;
    this.caseRef = caseRef;
  }

  /** True when the sink stores attachment bytes (see `Tracer.acceptsAttachments`). */
  get acceptsAttachments(): boolean {
    return this.#tracer.acceptsAttachments;
  }

  emit(event: TraceEmission, attachmentData?: string): void {
    this.#tracer.emit({ ...event, caseRef: this.caseRef } as TraceEmission, attachmentData);
  }
}

/** Open a trace: build the Tracer and emit the seq-0 header — the only way to construct one,
 * so `seq: 0` is the header by construction, in every serialization. */
export function startTrace(sink: TraceSink, engineVersion: string): Tracer {
  const tracer = new Tracer(sink);
  tracer.emit({
    kind: "trace",
    // globalThis.crypto, not node:crypto — core/ stays free of node builtins (the browser entry
    // exports runHarness, which imports this module); Web Crypto exists in Node 19+ and browsers.
    payload: { version: TRACE_VERSION, runId: globalThis.crypto.randomUUID(), engine: { name: "cairn", version: engineVersion } },
  });
  return tracer;
}
