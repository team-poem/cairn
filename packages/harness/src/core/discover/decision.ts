/**
 * LLM decisions and how they become executed Steps. A Decision is mapped to a typed Step
 * (`decisionToStep`, a pure translation plus locate-enrichment) and then executed through the SAME
 * `BuiltinStepHandler` the replay pipeline uses — one execution path for discover, replay, and
 * step-heal (invariant #2), instead of a second driver-dispatch switch drifting alongside it.
 */
import type { Driver } from "../ports.js";
import type { Assertion, PageElement, ScrollState, Step, Target, WaitUntil } from "../types.js";
import { BuiltinStepHandler } from "../steps.js";
import { mayCarryScopedSecret, slotSecretText } from "../secrets.js";
import type { Secrets } from "../secrets.js";
import { assertDecisionCurrent, decisionReference, persistentTarget } from "../observation.js";
import type { ValidateGuidedClick } from "../guided-click.js";
import { extractFirstJsonObject } from "../json.js";
import { stepError } from "../errors.js";

export interface Decision {
  action:
    | "click"
    | "doubleClick"
    | "hover"
    | "type"
    | "select"
    | "pressKey"
    | "scroll"
    | "goto"
    | "waitFor"
    /** Explore-only (#102): record an observed UX problem without touching the page. `text` carries
     * the problem, `severity` how bad it is. Discover's prompt never teaches it; if a model emits it
     * anyway, `decisionToStep` rejects it like `done`. */
    | "note"
    | "done";
  /** ID of a host-declared selection this click consumes; the engine chooses the member. */
  selection?: string;
  /** Only valid with a page-chosen declaration in the current decision. */
  root?: string;
  /** Engine-issued current-observation token; never part of a Step or Target. */
  ref?: string;
  text?: string;
  /** Disambiguate identically-named elements (#127): the element's role, and the 0-based
   * position among same role+name matches — the `(nth=K)` marker the listing shows. */
  role?: string;
  nth?: number;
  value?: string;
  key?: string;
  direction?: "down" | "up";
  url?: string;
  until?: WaitUntil;
  reason?: string;
  assertions?: Assertion[];
  /** note: how bad the observed problem is (default "info"). */
  severity?: "info" | "warn" | "error";
}

export interface PolicyDiagnostic {
  code: "no-progress";
  repeatedTransitions: number;
  recoveryTurns: number;
  lastDirection?: "up" | "down";
}
export type PolicyVerdict = { ok: true } | { ok: false; reason: string; diagnostic?: PolicyDiagnostic };

/** What the loop can show a policy about the page (#77): the elements it just snapshotted, and —
 * when an observation is already in hand (vet) — the current URL. */
export interface PolicyContext {
  elements: readonly PageElement[];
  url?: string;
  scroll?: ScrollState;
}

/**
 * A deterministic gate the discover loop consults before executing each proposed action (invariant #2:
 * inject behavior, don't branch in the loop). Kept app-agnostic (invariant #1) — the engine offers the
 * seam; a consumer supplies the rules (block destructive controls, cap wandering, stop on a goal).
 */
export interface ActionPolicy {
  /** Optional per-run factory. Reusable configuration must allocate mutable state here. */
  createRun?(): ActionPolicy;
  /** Opt into measured scroll coverage. Legacy policies add no driver calls. */
  needsScrollState?: boolean;
  /** Once per fresh loop observation, before stop/vet. Missing facts are unknown. */
  observe?(ctx: PolicyContext): void;
  /** Only after successful dispatch, never for proposals, rejections or failed actions. */
  executed?(step: Step, ctx: PolicyContext): void;
  /** An incomplete authoring state. halt permits bounded recovery before terminating.
   * Does not mean goal reached: only stop() may assert that. */
  incomplete?(): { diagnostic: PolicyDiagnostic; halt: boolean } | undefined;
  /** Vet an action before it runs. Rejected → recorded as a failure so the LLM re-decides; it never
   * executes. A throwing vet is treated as a rejection, not a crash. A stateful policy may count
   * calls across the run (e.g. a consecutive-scroll cap). */
  vet(decision: Decision, ctx?: PolicyContext): PolicyVerdict;
  /** End discovery because the GOAL is reached — the freeze is trusted (non-truncated); step bounds
   * belong to `maxSteps`. Checked each iteration with the fresh page elements, and once more at the
   * step cap. `steps` includes the seed `baseUrl` goto. */
  stop?(steps: readonly Step[], ctx?: PolicyContext): boolean;
}

/** First JSON object in a model reply, tolerating fences, prose, and trailing extra objects. */
export function parseDecision(text: string): Decision {
  const obj = extractFirstJsonObject(text) as Decision | undefined;
  if (!obj) throw new Error(`no JSON object in model reply: ${text.slice(0, 200)}`);
  if (!obj.action) throw new Error(`decision missing "action": ${text.slice(0, 200)}`);
  // Models often quote a numeric field — coerce `"nth":"1"` so it addresses instead of
  // silently missing (the resolver would treat a string nth as absent). Non-numeric stays out.
  if (typeof obj.nth === "string" && /^\d+$/.test(obj.nth)) obj.nth = Number(obj.nth);
  return obj;
}

/**
 * Map a non-`done` decision to a typed Step. Target-bearing actions are enriched with resilient
 * locators (role + structural index) at freeze time, so replay survives a UI rename without the LLM.
 * Pure translation — execution happens through the shared step handler in `applyDecision`.
 */
export async function decisionToStep(driver: Driver, decision: Decision): Promise<Step> {
  return toStep(driver, decision);
}

async function toStep(driver: Driver, decision: Decision, exactTaskTarget?: Target): Promise<Step> {
  const ref = decisionReference(driver, decision, true);
  const located = async (): Promise<Target> => {
    if (ref !== undefined) {
      if (!driver.locateRef) throw new Error("driver does not support exact references");
      return persistentTarget(await driver.locateRef(ref));
    }
    if (!decision.text) throw new Error(`${decision.action} decision missing "text"`);
    if (exactTaskTarget) return exactTaskTarget;
    return driver.locate({
      text: decision.text,
      ...(decision.role !== undefined ? { role: decision.role } : {}),
      ...(decision.nth !== undefined ? { nth: decision.nth } : {}),
    });
  };
  switch (decision.action) {
    case "click":
      return { kind: "click", target: await located() };
    case "doubleClick":
      return { kind: "doubleClick", target: await located() };
    case "hover":
      return { kind: "hover", target: await located() };
    case "type":
      return { kind: "type", target: await located(), text: decision.value ?? "" };
    case "select":
      return { kind: "select", target: await located(), value: decision.value ?? "" };
    case "pressKey":
      if (!decision.key) throw new Error('pressKey decision missing "key"');
      return { kind: "pressKey", key: decision.key };
    case "scroll":
      return { kind: "scroll", direction: decision.direction };
    case "goto":
      if (!decision.url) throw new Error('goto decision missing "url"');
      return { kind: "goto", url: decision.url };
    case "waitFor":
      if (!decision.until) throw new Error('waitFor decision missing "until"');
      return { kind: "waitFor", until: decision.until };
    case "note":
      throw new Error('"note" is not an executable action');
    case "done":
      throw new Error('"done" is not an executable action');
    default: {
      // Exhaustiveness guard: a new action the mapping doesn't handle fails to compile here.
      const unhandled: never = decision.action;
      throw new Error(`unknown action: ${String(unhandled)}`);
    }
  }
}

/** Execute a non-`done` decision and return the Step it produced. Throws if it fails. */
export async function applyDecision(driver: Driver, decision: Decision, secrets: Secrets = {}): Promise<Step> {
  return executeDecision(driver, decision, secrets);
}

/** A scoped capture resolves its own target. Only the exact role/name survives dispatch. */
export async function executeDecision(driver: Driver, decision: Decision, secrets: Secrets = {},
  validate?: ValidateGuidedClick, beforeDriverInput?: () => void, beforeExecute?: () => Promise<void>,
  task?: {exactTarget?: Target; observedUrl?: string}): Promise<Step> {
  // A guided validation resolves the exact node and checks its live prerequisites. Keep
  // any outcome read before that validation, not between the check and the guided click.
  if (validate && beforeExecute) await beforeExecute();
  const live = validate ? await validate() : undefined;
  const ref = live ? live.ref : decisionReference(driver, decision);
  const step: Step = live ? { kind: "click", target: live.target } : await toStep(driver, decision, task?.exactTarget);
  // A secret's value is put back behind its `{name}` HERE, before the step is executed or kept:
  // the model may echo the literal it saw in a text field rather than the intent's placeholder,
  // and a literal must go through the same scope check and must never reach the trace, the
  // progress event, the next prompt, or the freeze (#174). The handler then fills it exactly
  // once, for the driver only.
  if (step.kind === "type") step.text = slotSecretText(step.text, secrets);
  // Keep the adapter's live argument separate from the durable target returned to the loop.
  const dispatch: Step = live ? { kind: "click", target: { ...live.target } } : step;
  // Ordinary target lookup can itself wait for the page. Mark the evidence afterwards;
  // bound references and caller cancellation are still checked before input.
  // Origin validation has its own asynchronous read. In task mode, a same-origin
  // SPA may switch documents during that read. Approve the task after it; both
  // the secret's origin and the task's original URL must still pass.
  const afterOrigin = task && beforeExecute && step.kind === "type" && mayCarryScopedSecret(step.text, secrets)
    ? async (url: string | undefined) => {
      if (url !== task.observedUrl) throw stepError("resolution", "task URL changed during secret origin validation");
      await beforeExecute();
    } : undefined;
  if (!validate && !afterOrigin && beforeExecute) await beforeExecute();
  // Non-targeted inputs have no reference-validation callback in the step handler.
  // Targeted inputs call it after async location/secret resolution and just before dispatch.
  if (step.kind === "goto" || step.kind === "pressKey" || step.kind === "scroll") beforeDriverInput?.();
  await new BuiltinStepHandler(secrets).execute(dispatch, driver, ref, () => {
    live?.check();
    assertDecisionCurrent(driver, decision);
    beforeDriverInput?.();
  }, live?.checkBeforeDispatch, afterOrigin);
  return step;
}

/** A short `action "text"|url` label for failure/policy messages. */
export function describeAction(decision: Decision): string {
  const detail = decision.text ? ` "${decision.text}"` : decision.url ? ` ${decision.url}` : "";
  return `${decision.action}${detail}`;
}

/** Feedback for an action measured as disallowed on its observed target. Names no page content
 * beyond what the model chose itself, and never picks a replacement. */
export function describeDisallowed(decision: Decision): string {
  return `${describeAction(decision)} — not run: the observed target is measured as not accepting "${decision.action}". ` +
    `Choose another element or action from the current listing; nothing was redirected.`;
}

/** Trace payload for that rejection: the verb and a code only, no names, refs or values. */
export function disallowedGate(decision: Decision): { gate: "action-eligibility"; action: string; reason: "measured-disallowed" } {
  return { gate: "action-eligibility", action: decision.action, reason: "measured-disallowed" };
}

/**
 * Why a target-bearing decision is ambiguous on this page, or undefined if it isn't (#127): the
 * name matches several elements within one role and the decision carries no `nth`. Checked by the
 * loop BEFORE the driver runs — the principle lives once in core, so every consumer's driver gets
 * it — and the message tells the model how to re-decide. Cross-role multi-matches are not
 * ambiguous here: an a11y wrapper pair (link over its own StaticText) is the common benign case,
 * and a real cross-role duplicate is addressable by sending `role`.
 */
export function describeAmbiguity(
  decision: Decision,
  elements: readonly PageElement[],
): string | undefined {
  if (!decision.text || decision.nth !== undefined) return undefined;
  const needle = decision.text.trim().toLowerCase();
  const matches = elements.filter(
    (e) => (!decision.role || e.role === decision.role) && e.name.trim().toLowerCase() === needle,
  );
  if (matches.length < 2) return undefined;
  const byRole = new Map<string, number>();
  for (const m of matches) byRole.set(m.role, (byRole.get(m.role) ?? 0) + 1);
  const dupedRoles = [...byRole.entries()].filter(([, n]) => n > 1).map(([r]) => r);
  if (!dupedRoles.length) return undefined;
  return `${matches.length} elements named "${decision.text}" (${dupedRoles.join("/")}) — add "role" (and the 0-based "nth" shown in the listing if that role still repeats)`;
}
