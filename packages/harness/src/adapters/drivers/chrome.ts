/**
 * Default Driver — drives a real browser via the Chrome DevTools MCP server, which this
 * embeds as a client and spawns over stdio (so `cairn run` is self-contained). Everything
 * Chrome-specific, including parsing the MCP's human-readable text, stays here behind the
 * Driver port (invariant #5).
 */
import { ChromeNetworkLog, networkRows } from "./chrome-network.js";
import { ChromeClickIdentity } from "./chrome-click-identity.js";
import { ChromeDocumentObservation, documentTopology } from "./chrome-documents.js";
import { ChromeCollectionObservation, collectionRows, rootSamplingGuard, type ChromeRootBinding } from "./chrome-collection.js";
import { prepareChromeGuidanceScope } from "./chrome-guidance-scope.js";
import { captureGuidanceScope, compareGuidanceScope, ScopedGuidanceExpired,
  type CapturedGuidanceScope, type PageGuidanceScope, type PageGuidanceScopeFacts } from "../../core/guidance-scope.js";
import { resourceKeyScript, type SelectedItemReceipt } from "./chrome-selected-item.js";
import type { DestinationResourceKey, ResourceKeyObservation, SelectedItemKey } from "../../core/selected-item-evidence.js";
import { DOM_FOREGROUND_PROBE } from "./dom-foreground.js";
import { ChromeHostRoots } from "./chrome-host-roots.js";
import { stripVirtualAXRows } from "./chrome-ax.js";
import { scrollStateScript } from "./chrome-scroll.js";
import { scrollStateKey } from "../../core/action-policy.js";
import type { HostOwnedRootScope } from "./host-owned-roots.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { extractFirstJsonArray, extractFirstJsonObject } from "../../core/json.js";
import { errorKindOf, stepError } from "../../core/errors.js";
import { promotedClickableNames } from "../../core/perception.js";
import { CollectionSelectionError, SelectionNotDispatchedError, validateCollectionTarget } from "../../core/collection.js";
import type { Driver } from "../../core/ports.js";
import type {
  ActionEligibility,
  ConsoleMessage,
  CollectionObservation,
  CollectionDeclaration,
  CollectionTarget,
  CollectionRootCandidate,
  PageCollectionTarget,
  LinkCollectionScope,
  Evidence,
  NetworkRequest,
  PageElement,
  SnapshotOptions,
  ScrollState,
  SettleOptions,
  Target,
} from "../../core/types.js";

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const MCP_COMMAND = "npx";
// Pin the tested release: the parsers below depend on chrome-devtools-mcp's text format.
// Keep its selected-page protocol instead of 1.8's default explicit page-ID routing.
// Override via ChromeDriverOptions.
// `--isolated` gives the harness its own ephemeral browser, so a standalone `cairn run`
// never collides with another chrome-devtools-mcp using the default profile.
const MCP_ARGS = ["-y", "chrome-devtools-mcp@1.8.0", "--isolated", "--no-page-id-routing"];

// Target resolution retries — a late-rendering element (SPA hydration, a just-opened panel) may not
// be in the snapshot on the first look. Retry briefly before failing, so replay doesn't miss it and
// fall to self-heal for a purely timing gap. Zero cost when the element is already present.
const RESOLVE_RETRIES = 3;
const RESOLVE_RETRY_MS = 300;

// A custom dropdown's options render into a portal AFTER it opens — bounded wait for them.
const OPTION_WAIT_MS = 2_000;
const OPTION_POLL_MS = 150;
let nextDriverId = 0;
type RootHandle = { binding: ChromeRootBinding; name: string; role: string; page: string; stamp?: string };

// A roleless clickable region (a card that's a div + cursor:pointer, not a native/ARIA control) is
// invisible to a11y-based perception: the model can't target it and gets drawn to a name-matching
// nav link instead. Promote the label of such a region to a clickable — universally, no framework
// assumptions: cursor:pointer AND an inline/property click handler on a roleless, non-native ancestor.
// Requiring the handler both removes false positives (a pointer-styled decoration) and de-nests for
// free (the handler sits on the region root, not the inner text). Handlers attached another way —
// React delegates onClick at the root, invisible to the DOM — are app/framework knowledge, so a
// consumer driver's job (invariant #1), not this reference driver's. Capped so a busy page can't flood.
const CLICKABLE_HOPS = 6;
const POINTER_SCAN_LIMIT = 64;
/** For each passed element, the id of its nearest roleless `cursor:pointer` ancestor (a clickable
 * region), or -1 — so the driver keeps one label per region (de-nesting). Framework-agnostic. */
const CLICKABLE_PROBE =
  "(...els) => { const seen = new Map(); let next = 0; return els.map((el) => {" +
  " let n = el && el.nodeType === 3 ? el.parentElement : el; let hops = 0;" +
  " while (n && hops++ < " + CLICKABLE_HOPS + ") {" +
  " const cs = getComputedStyle(n);" +
  " const handler = typeof n.onclick === 'function' || n.hasAttribute('onclick');" +
  " if (cs.cursor === 'pointer' && handler && !n.getAttribute('role') &&" +
  " !/^(A|BUTTON|INPUT|SELECT|TEXTAREA|SUMMARY|LABEL|DETAILS|OPTION)$/.test(n.tagName)) {" +
  " if (!seen.has(n)) seen.set(n, next++); return seen.get(n); }" +
  " n = n.parentElement; } return -1; }); }";

/** Facts are keyed by the exact MCP node, never by its accessible name. The DOM supplies
 * geometry/ARIA/cursor facts only; core owns de-nesting, promotion quotas, and ranking.
 * A clipped, offscreen, zero-size, or shadow-tree hit test is unknown, not positive occlusion. */
export function perceptionProbeScript(uids: readonly string[], clickables = true, registry?: string, guard?: string,
  actionOutcomes = false): string {
  return String.raw`(...els) => {
    const ids = ${JSON.stringify(uids)};
    const registry = ${JSON.stringify(registry ?? null)};
    const regions = registry
      ? (globalThis[Symbol.for(registry)] ??= new WeakMap()) : new Map();
    const foreground = (${DOM_FOREGROUND_PROBE})(...els);
    return Object.fromEntries(els.map((raw, i) => {
      const el = raw && raw.nodeType === 3 ? raw.parentElement : raw;
      const facts = foreground[i];
      if (${JSON.stringify(guard ?? null)}) {
        // RootWebArea resolves to Document in MCP. It is covered by this observer too.
        facts.referenceReady = !!el && el.isConnected && el.getRootNode() === document &&
          !!globalThis[Symbol.for(${JSON.stringify(guard ?? "")})]?.observer &&
          !globalThis[Symbol.for(${JSON.stringify(guard ?? "")})]?.overflow;
      }
      if (!el || el.nodeType !== 1 || !el.isConnected) return [ids[i], facts];
      // MCP 1.8 omits some false states from AX text. Read the exact element in this
      // existing batch; a text node must not borrow its parent's state.
      if (${actionOutcomes} && raw === el) {
        // AX can mask password text. Equal masks do not mean equal values. Only
        // tell the adapter whether the existing AX value can be compared; do not
        // return DOM values (including from password fields) to the MCP client.
        if ((el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' &&
             ['text', 'search', 'email', 'url', 'tel'].includes(el.type)) &&
            getComputedStyle(el).webkitTextSecurity === 'none') facts.readableTextValue = true;
        for (const key of ['pressed', 'checked', 'selected', 'expanded', 'disabled']) {
          const value = el.getAttribute('aria-' + key)?.toLowerCase();
          if (value === 'true' || value === 'false') facts[key] = value === 'true';
          else if (value === 'mixed' && (key === 'pressed' || key === 'checked')) facts[key] = 'mixed';
        }
        if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio'))
          facts.checked = el.type === 'checkbox' && el.indeterminate ? 'mixed' : el.checked;
        if (el.tagName === 'OPTION') facts.selected = el.selected;
      }
      // A click, double click or hover is a pointer event, and computed pointer-events:none lets it
      // fall through to whatever lies beneath while the driver still reports success. A descendant
      // that opts back in can receive it and bubble to this node, and a subtree too large to scan
      // stays unknown rather than refused. The scan covers generated ::before and ::after content and
      // open shadow trees, whose nodes count toward that limit. A label that still takes the pointer
      // activates its control, so the subtree of each associated label is scanned the same way and
      // shares the limit. A closed shadow root cannot be read from page script and no read-only probe
      // detects one, so any element that may host a shadow root (a built-in host name or a valid
      // custom element name) and has no readable root may hide a pointer target and leaves the row
      // unknown. Chrome drops an inert subtree from the AX tree, so it never becomes a row.
      const pseudoTakesPointer = node => ['::before', '::after'].some(which => {
        const style = getComputedStyle(node, which);
        return style.content !== 'none' && style.content !== 'normal' && style.pointerEvents !== 'none';
      });
      const shadowHostNames = /^(article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span)$/;
      const reservedNames = /^(annotation-xml|color-profile|font-face|font-face-src|font-face-uri|font-face-format|font-face-name|missing-glyph)$/;
      const mayHideClosedRoot = node => !node.shadowRoot && node.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
        (shadowHostNames.test(node.localName) || node.localName.includes('-') && !reservedNames.test(node.localName));
      const mayTakePointer = node => getComputedStyle(node).pointerEvents !== 'none' ||
        pseudoTakesPointer(node) || mayHideClosedRoot(node);
      const reachableByPointer = () => {
        const seen = new Set();
        const scopes = [];
        for (const root of [el, ...(el.labels ?? [])]) {
          if (mayTakePointer(root)) return true;
          seen.add(root);
          scopes.push(root);
          if (root.shadowRoot) scopes.push(root.shadowRoot);
        }
        let scanned = 0;
        while (scopes.length) {
          for (const node of scopes.pop().querySelectorAll('*')) {
            if (seen.has(node)) continue;
            seen.add(node);
            if (++scanned > ${POINTER_SCAN_LIMIT}) return true;
            if (mayTakePointer(node)) return true;
            if (node.shadowRoot) scopes.push(node.shadowRoot);
          }
        }
        return false;
      };
      if (getComputedStyle(el).pointerEvents === 'none' && !reachableByPointer())
        facts.actions = { click: 'disallowed', doubleClick: 'disallowed', hover: 'disallowed' };
      if (${clickables}) {
        let elAt = el;
        let region;
        for (let hops = 0; elAt && hops < ${CLICKABLE_HOPS}; hops++, elAt = elAt.parentElement) {
          if (/^(button|link|checkbox|radio|switch|combobox|option|menuitem|tab|textbox)$/.test(elAt.getAttribute("role") || "") ||
              /^(A|BUTTON|INPUT|SELECT|TEXTAREA|SUMMARY|LABEL|DETAILS|OPTION)$/.test(elAt.tagName)) {
            region = undefined; break;
          }
          if (elAt.getAttribute("role")) break;
          if (getComputedStyle(elAt).cursor !== "pointer") break;
          region = elAt;
        }
        if (region) {
          if (!regions.has(region)) regions.set(region, ids[i]);
          facts.clickable = true;
          facts.clickableRegion = regions.get(region);
        }
      }
      return [ids[i], facts];
    }));
  }`;
}

const POINTER_ACTIONS = ["click", "doubleClick", "hover"] as const;

/** Keep only the refusals the probe can measure; anything else the page-side script returned is dropped. */
function measuredPointerRefusals(value: unknown): ActionEligibility | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const refused: ActionEligibility = {};
  for (const action of POINTER_ACTIONS)
    if (Object.hasOwn(value, action) && (value as Record<string, unknown>)[action] === "disallowed") refused[action] = "disallowed";
  return Object.keys(refused).length ? refused : undefined;
}

export interface ChromeDriverOptions {
  command?: string;
  args?: string[];
  /** Per-MCP-call timeout (ms). A hung tool call rejects instead of wedging the run. Default 30s. */
  timeoutMs?: number;
  /** Timeout for the initial browser launch/connect (ms). Default 60s (first run may download). */
  connectTimeoutMs?: number;
  /** Measure roleless `cursor:pointer` regions for clickable hints (#132). Default on.
   * Perception snapshots expose clickable/clickableRegion facts and preserve a11y roles;
   * legacy snapshots promote matching StaticText listing roles to button. False disables
   * those hints and legacy promotion; other perception facts and exact refs remain available. */
  promoteClickables?: boolean;
  /** Defaults for every settle, including waits inside type/select and engine replay.
   * Per-call SettleOptions override these fields. */
  settle?: SettleOptions;
  /** Optional exact-node ownership shared with trusted host instrumentation.
   * Top-level light-DOM roots only; active ownership on framed pages fails closed.
   * Does not hide UI, bypass overlays, or isolate hostile page JavaScript. */
  hostOwnedRoots?: HostOwnedRootScope;
}

/**
 * The error a failed MCP tool call becomes. The tool envelope wraps a dead transport and a
 * disabled button alike, so only this driver's own vocabulary decides `transport` (#212):
 * puppeteer's closed-target phrasing, the launch failures the first lazy call surfaces, and
 * network-level tokens — each anchored to its full phrase, because the envelope also carries page
 * text (an open dialog's message is prepended to every error while it is open). Anything else
 * stays untyped and reads as the page's, not the machine's.
 */
export function mcpToolError(name: string, text: string): Error {
  // A JS dialog blocking the action is the page's doing, not the machine's: the connection is
  // healthy, and MCP repeats the dialog's own (page-provided) text inside the error line, so it is
  // recognised BEFORE any transport phrase is looked for. `callAccepting` handles it; a verb that
  // does not accept dialogs (hover) surfaces it untyped.
  return classifyToolError(name, text, isDialogBlocked(text) ? "" : text);
}

function classifyToolError(name: string, text: string, diagnostic: string): Error {
  const transport =
    /Protocol error \([^)]*\): (?:Target closed|Session closed)|Session closed\. Most likely|Connection closed\. Most likely|chrome-devtools-mcp transport closed|Failed to launch the browser process|Could not find Chrome|Could not connect to Chrome|net::ERR_[A-Z_]+|\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND)\b/.test(diagnostic);
  const message = `MCP ${name} failed: ${text}`;
  return transport ? stepError("transport", message) : new Error(message);
}

// MCP appends the tool error after the page's dialog text. Neither a dialog title nor
// a control named "Open dialog" should hide a real transport failure or confirm a click.
function scopedInputError(name: string, text: string): Error {
  const split = "\nCall handle_dialog to handle it before continuing.\nError: ";
  const boundary = text.lastIndexOf(split);
  const diagnostic = boundary < 0 ? text : text.slice(boundary + split.length);
  // The server repeats the page-supplied message when an already-open dialog blocks a tool.
  const error = classifyToolError(name, text, /^(?:Error: )?A dialog is open \(/.test(diagnostic) ? "" : diagnostic);
  if (name === "click" && boundary >= 0 && text.startsWith("# Open dialog\nalert: ") && !errorKindOf(error))
    rejectedAlertClicks.set(error, diagnostic.split("\nCause: ")[0]!);
  return error;
}
let nextLinkDeparture = 0;
const rejectedAlertClicks = new WeakMap<Error, string>();
const dialogTrailer = /\n# Open dialog\n(?:alert|beforeunload|confirm|prompt): [\s\S]*\.\nCall handle_dialog to handle it before continuing\.$/;

export class ChromeDevToolsDriver implements Driver {
  private client?: Client;
  private connecting?: Promise<Client>;
  private transport?: StdioClientTransport;
  private observationWaitOverride = false;
  private initialUrl?: string;
  private snapshotCache?: string; // raw take_snapshot text, valid until the next action mutates the page
  private readonly seenPages = new Set<number>();
  private readonly network = new ChromeNetworkLog();
  private closed = false; // close() is terminal — a new session needs a new instance (#98)
  private crashed = false; // transport died mid-run — resuming on a fresh blank browser is worse than failing (#88)
  private lastRaw?: string; // raw snapshot the clickable probe last ran on — re-probe only on change (#132)
  private lastClickable?: Set<string>; // labels of roleless clickable regions, keyed by that raw
  private readonly driverId = ++nextDriverId;
  private observationVersion = 0;
  private settleVersion = 0;
  private observedRows: SnapshotRow[] = [];
  private observedRaw?: string;
  private documentObservation?: ChromeDocumentObservation;
  private observedPage?: string;
  private readonly references = new Map<string, SnapshotRow>();
  private readonly unguarded = new Set<string>();
  private readonly validatedReferenceRevisions = new Map<string, number>();
  private readonly capturedReferenceCohorts = new Set<string>();
  private readonly guardKey = `cairn-observation-guard:${this.driverId}`;
  private guidanceClick?: { ref: string; version: number; page: string; stamp?: string;
    scope: PageGuidanceScope; expected: CapturedGuidanceScope };
  private readonly regionKey = `cairn-clickable-regions:${this.driverId}`;
  private clickArm?: { receipt: ChromeClickIdentity; checkActive?: () => void; consumed: boolean; completed: boolean };
  private beforeOutcomeInput?: () => void;
  private readonly hostRoots?: ChromeHostRoots;
  private observedHostStamp?: string;
  private readonly collectionObservations = new Map<string, ChromeCollectionObservation>();
  private rootSequence = 0;
  private rootObservationVersion = -1;
  private readonly rootBatches = new Map<number, Map<string, RootHandle>>();
  /** The top-level document returned by the guarded click, never a ref taken in a later tab. */
  private linkArrivalDocument?: string;

  constructor(private readonly opts: ChromeDriverOptions = {}) {
    if (opts.hostOwnedRoots) this.hostRoots = new ChromeHostRoots(
      opts.hostOwnedRoots, (name, args) => this.call(name, args, "observation"), parseSnapshotRows,
    );
  }

  private async trackPages(): Promise<void> {
    try {
      const pages = await this.call("list_pages");
      parsePageIds(pages).forEach((id) => this.seenPages.add(id));
      await this.collectNetwork(pages);
    } catch {
      /* best-effort */
    }
  }

  /** If the last action opened a new tab, switch to it — else later actions silently hit the wrong page. */
  private async followNewTab(): Promise<boolean | undefined> {
    try {
      const pages = await this.call("list_pages");
      const entries = parsePageEntries(pages);
      // Retain the originating tab before a popup becomes selected. IDs are page-local.
      // An unavailable observation must not prevent following the actual user action.
      await this.collectNetwork(pages).catch(() => {});
      const followable = followableTab(entries, this.seenPages);
      const hasNewPage = entries.some(entry => !this.seenPages.has(entry.id));
      entries.forEach((e) => this.seenPages.add(e.id));
      if (followable !== undefined) {
        this.invalidateObservation();
        await this.call("select_page", { pageId: followable });
        this.snapshotCache = undefined; // different tab → different DOM
        return true;
      }
      // A popup shell is not ready to follow, but it is still outside same-document evidence.
      return hasNewPage ? true : /^\s*\d+:[^\n]*\[selected\]\s*$/m.test(pages) ? false : undefined;
    } catch {
      /* best-effort */
    }
  }

  /** Reject after `ms` if `p` hasn't settled — so a hung MCP/subprocess never wedges the caller. */
  private async withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(stepError("transport", `${label} timed out after ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async ensureConnected(): Promise<Client> {
    if (this.closed) {
      throw stepError("transport", "driver closed — construct a new ChromeDevToolsDriver for a new session");
    }
    if (this.crashed) {
      throw stepError("transport", "browser session ended mid-run (chrome-devtools-mcp transport closed) — rerun with a new driver");
    }
    if (this.client) return this.client;
    // Cold observe() asks for pages, network and console concurrently. Share both the
    // transport connection and capability negotiation before publishing the client.
    if (!this.connecting) {
      this.connecting = this.connect().finally(() => { this.connecting = undefined; });
    }
    return this.connecting;
  }

  private async connect(): Promise<Client> {
    const client = new Client({ name: "cairn-harness", version: "0.0.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: this.opts.command ?? MCP_COMMAND,
      args: this.opts.args ?? MCP_ARGS,
    });
    this.transport = transport; // close() also owns an initialization still in flight
    // An unexpected transport close mid-run is fatal for this session: a silent reconnect would
    // resume the run on a fresh browser (about:blank, empty storage) and fail confusingly (#88).
    transport.onclose = () => {
      if (this.transport === transport) {
        this.transport = undefined;
        if (this.client === client) {
          this.client = undefined;
          this.crashed = true;
        }
      }
    };
    try {
      await this.withTimeout(
        client.connect(transport),
        this.opts.connectTimeoutMs ?? 60_000,
        "chrome-devtools-mcp connect",
      );
      if (this.closed || this.transport !== transport) throw stepError("transport", "browser session ended during MCP initialization");
      this.observationWaitOverride = await this.supportsObservationWaitOverride(client);
      if (this.closed || this.transport !== transport) throw stepError("transport", "browser session ended during MCP initialization");
    } catch (err) {
      // Clear ownership before intentional cleanup, and do not close a transport that
      // close() or its own onclose callback has already released.
      if (this.transport === transport) {
        this.transport = undefined;
        await transport.close().catch(() => {});
      }
      throw stepError("transport", `failed to start chrome-devtools-mcp: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.client = client;
    return client;
  }

  /** Negotiate once, before the first tool call; custom/older servers keep ordinary waits. */
  private async supportsObservationWaitOverride(client: Client): Promise<boolean> {
    if (typeof client.listTools !== "function") return false;
    try {
      const listing = await this.withTimeout(client.listTools(), this.opts.timeoutMs ?? 30_000, "MCP tools/list");
      const tool = Array.isArray(listing?.tools)
        ? listing.tools.find(candidate => candidate?.name === "evaluate_script") : undefined;
      const property = tool?.inputSchema?.properties?.waitForStableDom;
      return property !== null && typeof property === "object" && "type" in property && property.type === "boolean";
    } catch (err) {
      // Optional schema discovery may be unsupported, but a dead or timed-out connection
      // must fail initialization and close its transport rather than pretend to be legacy.
      if (errorKindOf(err) === "transport") throw err;
      if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) throw err;
      if (err instanceof Error && (/Connection closed|Not connected|MCP error -32000/.test(err.message) ||
          errorKindOf(mcpToolError("tools/list", err.message)) === "transport")) throw err;
      return false;
    }
  }

  private async call(name: string, args: Record<string, unknown> = {}, purpose?: "observation" | "capture" | "scoped-input",
    beforeSend?: () => void): Promise<string> {
    // Capture the arm before connecting. Clearing the arm after a budget stop must
    // not release an already-scheduled input that is still waiting for the client.
    const input = ["navigate_page", "click", "fill", "hover", "press_key", "handle_dialog"].includes(name)
      ? this.beforeOutcomeInput : undefined;
    const client = await this.ensureConnected();
    // Let initial rendering settle before the guard starts retaining cohort mutations.
    // Unsupported servers keep their existing observation protocol.
    if (purpose === "capture" && name === "evaluate_script" && this.observationWaitOverride) {
      await this.call("evaluate_script", { function: "() => ({})" });
    }
    // Guard/facts/validation keep navigation detection; readiness and actual inputs keep
    // ordinary waiting. Read-only scripts can still observe a partially rendered page.
    const toolArgs = (purpose === "observation" || purpose === "capture") && name === "evaluate_script" && this.observationWaitOverride
      ? { ...args, waitForStableDom: false } : args;
    let res: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
    beforeSend?.();
    input?.();
    try {
      res = (await this.withTimeout(
        client.callTool({ name, arguments: toolArgs }),
        this.opts.timeoutMs ?? 30_000,
        `MCP ${name}`,
      )) as typeof res;
    } catch (err) {
      if (purpose === "scoped-input" && err instanceof Error && ["AbortError", "BudgetExceededError"].includes(err.name)) throw err;
      // The SDK rejects raw, without an envelope, when the stdio transport dies under an in-flight
      // call (`MCP error -32000: Connection closed`, `Not connected`) — the very call that saw the
      // browser go. Type it here; the next call would hit `crashed` and be typed anyway.
      if (err instanceof Error && !errorKindOf(err) && /Connection closed|Not connected|MCP error -32000/.test(err.message)) {
        throw stepError("transport", `MCP ${name} failed: ${err.message}`);
      }
      throw err;
    }
    const text = (res.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    if (res.isError) throw purpose === "scoped-input" ? scopedInputError(name, text) : mcpToolError(name, text);
    return text;
  }

  async goto(url: string): Promise<void> {
    this.invalidateObservation();
    if (this.initialUrl === undefined) this.initialUrl = url;
    // accept beforeunload so leaving a dirty form/page doesn't hang on a dialog.
    await this.call("navigate_page", { type: "url", url, handleBeforeUnload: "accept" });
    this.snapshotCache = undefined;
    await this.trackPages();
  }

  armActionOutcomeIdentity(beforeClick?: (identity: string | undefined) => void, checkActive?: () => void): void {
    this.clickArm = { receipt: new ChromeClickIdentity((source, uids) =>
      this.call("evaluate_script", { function: source, ...(uids && { args: uids }) }, "observation"), beforeClick),
      checkActive, consumed: false, completed: false };
  }

  armActionOutcomeDispatch(beforeSend: () => void): void { this.beforeOutcomeInput = beforeSend; }
  clearActionOutcomeDispatch(): void { this.beforeOutcomeInput = undefined; }

  takeActionOutcomeIdentity(): string | undefined {
    const arm = this.clickArm;
    this.clickArm = undefined;
    return arm?.completed ? arm.receipt.confirmed : undefined;
  }

  async click(target: Target, ref?: string, checkBeforeDispatch?: () => void): Promise<void> {
    const arm = this.clickArm;
    const outcome = arm && !arm.consumed ? arm.receipt : undefined;
    if (arm) { arm.completed = false; arm.consumed = true; }
    if (ref?.startsWith("cairn-guidance:")) {
      await this.clickGuidance(ref, checkBeforeDispatch, outcome);
      if (arm && outcome) arm.completed = true;
      return;
    }
    // For an exact binding, probe the original node BEFORE the final reference check.
    // The optional probe must not open another gap after validation.
    const original = ref && this.references.get(ref);
    if (outcome && original) await outcome.prepare(original.uid);
    const uid = await this.actionUid(target, ref);
    if (outcome && ref === undefined) await outcome.prepare(uid);
    const collection = ref === undefined ? undefined : this.collectionObservations.get(ref);
    this.invalidateObservation();
    if (!arm || !outcome) {
      await this.callAccepting("click", { uid }, collection);
      return;
    }
    await this.checkInputTarget(uid, collection);
    let alertFailure: Error | undefined;
    try {
      await this.acknowledgedClick(uid, () => outcome.beforeSend(), arm.checkActive);
    } catch (error) {
      // MCP 1.8 can time out waiting for a click's handler to finish when it
      // opened alert(). Closing an alert carries no user choice. It still does
      // not prove the click happened: verify the original receipt after closing.
      const expected = `Failed to interact with the element with uid ${uid}. The element did not become interactive within the configured timeout.`;
      if (!(error instanceof Error) || rejectedAlertClicks.get(error) !== expected) throw error;
      await this.call("handle_dialog", { action: "accept" }, "scoped-input", arm.checkActive);
      alertFailure = error;
    }
    await outcome.finish();
    if (alertFailure && !outcome.confirmed) throw alertFailure;
    await this.followNewTab();
    arm.completed = true;
  }

  private async clickGuidance(ref: string, check?: () => void, outcome?: ChromeClickIdentity): Promise<void> {
    const unavailable = () => new ScopedGuidanceExpired({ scopeStatus: "scope-unverifiable" });
    const receipt = this.guidanceClick;
    if (!receipt || receipt.ref !== ref || await this.selectedPage("guidance") !== receipt.page) throw unavailable();
    const { scope, stamp, version, expected } = receipt;
    let uid: string;
    try {
      await this.hostRoots?.assertStamp(stamp);
      const raw = await this.captureSnapshot({ verbose: true });
      const plan = this.guidanceMeasurement(raw, scope, version, stamp);
      if (!plan) throw unavailable();
      // Resolve and check ownership on the fresh AX handle. The live DOM comparison
      // runs last; a cached UID or a fallback locator can never submit this click.
      if (plan.uid) await this.hostRoots?.assertNode(plan.uid, true, stamp);
      if (outcome && plan.uid) await outcome.prepare(plan.uid);
      if (await this.selectedPage("guidance") !== receipt.page || this.guidanceClick !== receipt) throw unavailable();
      const facts = await plan.measure();
      const problem = compareGuidanceScope(expected, captureGuidanceScope(scope, facts));
      if (problem) throw new ScopedGuidanceExpired(problem);
      if (!plan.uid || this.guidanceClick !== receipt) throw unavailable();
      uid = plan.uid;
    } catch (err) {
      // No input has been sent. A stale ownership stamp or an unresolvable AX handle
      // expires this decision, not the run. Transport and caller failures keep their cause.
      if (errorKindOf(err) === "transport" || err instanceof ScopedGuidanceExpired ||
          (err instanceof Error && ["AbortError", "BudgetExceededError"].includes(err.name))) throw err;
      throw unavailable();
    }
    await this.acknowledgedClick(uid, () => {
      if (this.guidanceClick !== receipt) throw unavailable();
      outcome?.beforeSend();
      check?.();
      this.invalidateObservation();
    }, check);
    if (outcome) await outcome.finish();
    await this.followNewTab();
  }

  private async acknowledgedClick(uid: string, beforeSend: () => void, beforeDialog?: () => void) {
    const reply = await this.call("click", { uid }, "scoped-input", beforeSend);
    // A dialog block also accompanies failed MCP calls (including clicks the server
    // never executed). Only act on it in an acknowledged click reply.
    if (reply.startsWith("Successfully clicked on the element\n") &&
        dialogTrailer.test(reply)) {
      await this.call("handle_dialog", { action: "accept" }, "scoped-input", beforeDialog);
    }
  }

  /** Same-document evidence only. A missing receipt never retries or replaces the click. */
  async clickWithSelectedItemEvidence(target: Target, ref: string, source: SelectedItemKey): Promise<ResourceKeyObservation> {
    const capturedCollection = this.collectionObservations.get(ref);
    let receipt: SelectedItemReceipt | undefined, dispatched = false;
    let observed: ResourceKeyObservation = { complete: false };
    try {
      const uid = await this.actionUid(target, ref);
      const collection = this.collectionObservations.get(ref);
      if (!collection) throw new CollectionSelectionError("unsupported", "selected-item evidence requires a collection reference");
      const knownSource = await this.knownSourcePage() !== undefined;
      if (collection.choice && !knownSource) throw new CollectionSelectionError("incomplete", "choice requires an observed source page");
      receipt = await collection.prepareSelectedItemKey(uid, source);
      if (collection.choice && !receipt.ready) throw new SelectionNotDispatchedError(ref);
      this.invalidateObservation();
      const changedPage = await this.callAccepting("click", { uid }, collection, async () => {
        // Read and dispose in the source document before the engine selects a popup.
        // A full navigation loses its receipt via pagehide and cannot supply evidence.
        try { observed = await receipt!.finish().catch(() => ({ complete: false })); }
        finally { await receipt!.dispose().catch(() => {}); }
      }, () => { dispatched = true; });
      // Capturing before tab-following must not turn an unsupported new-tab flow green.
      return knownSource && changedPage === false ? observed : { complete: false };
    } catch (error) {
      // Only the local adapter can attest that no mutation was submitted. A transport
      // failure, dialog failure or missing post-click receipt never permits reselection.
      if (!dispatched && capturedCollection?.choice && error instanceof CollectionSelectionError && error.code === "stale")
        throw new SelectionNotDispatchedError(ref);
      throw error;
    } finally {
      await receipt?.dispose().catch(() => {});
    }
  }

  /** Hosts can attach to an already loaded page without calling goto(). Establish the
   * pre-click tab set so an existing tab is not mistaken for the click's popup. */
  private async knownSourcePage(): Promise<number | undefined> {
    const pagesBefore = await this.call("list_pages").catch(() => "");
    const entriesBefore = parsePageEntries(pagesBefore);
    const sourceId = selectedPageId(pagesBefore);
    if (sourceId === undefined || !entriesBefore.some(entry => entry.id === sourceId)) return undefined;
    entriesBefore.forEach(entry => this.seenPages.add(entry.id));
    return sourceId;
  }

  /** The source key is the selected link's href, read by the final guard immediately before the
   * click. The receipt is a document nonce planted by that same guard: if it survives the click, no
   * new document committed and nothing is confirmed. Request the resulting document's exact ref
   * from the click itself: a later evaluate_script in a different tab cannot resolve that ref. */
  async clickLinkWithDestination(target: Target, ref: string): Promise<ResourceKeyObservation> {
    this.linkArrivalDocument = undefined;
    const uid = await this.actionUid(target, ref);
    const collection = this.collectionObservations.get(ref);
    if (!collection?.links) throw new CollectionSelectionError("unsupported", "a link destination requires a link collection reference");
    const sourcePage = await this.knownSourcePage();
    const departure = `cairn-link-departure:${this.driverId}:${nextLinkDeparture++}`;
    const nonce = `Symbol.for(${JSON.stringify(departure)})`;
    let href: string | undefined;
    this.invalidateObservation();
    let documentUid: string | undefined;
    const changedPage = await this.callAccepting("click", { uid, includeSnapshot: true },
      { validate: async (uid: string) => (href = await collection.validate(uid, departure)) },
      reply => { documentUid = clickedDocumentUid(reply); });
    if (href === undefined || sourcePage === undefined || changedPage !== false || !documentUid) return { complete: false };
    const read = await this.call("evaluate_script", {
      args: [documentUid],
      function: `doc => { if (doc !== document || window !== window.top) return {};
        const stayed = globalThis[${nonce}] === true; delete globalThis[${nonce}]; return {stayed}; }`,
    }, "observation").then(raw => extractFirstJsonObject(raw) as { stayed?: unknown } | undefined, () => undefined);
    if (read?.stayed !== false) return { complete: false };
    this.linkArrivalDocument = documentUid;
    return { complete: true, value: href };
  }

  /** Read the URL at the after-step boundary, using the document that supplied the marker read. */
  async readLinkArrival(): Promise<ResourceKeyObservation> {
    if (!this.linkArrivalDocument) return { complete: false };
    const raw = await this.call("evaluate_script", {
      args: [this.linkArrivalDocument],
      function: `doc => { if (doc !== document || window !== window.top) return {};
        const url = new URL(doc.URL); url.hash = '';
        return url.protocol === 'http:' || url.protocol === 'https:' ? {value: url.href} : {}; }`,
    }, "observation").catch(() => "");
    const url = (extractFirstJsonObject(raw) as { value?: unknown } | undefined)?.value;
    return typeof url === "string" && url.length > 0 && url.length <= 256 ? { complete: true, value: url } : { complete: false };
  }

  async readResourceKey(destination: DestinationResourceKey): Promise<ResourceKeyObservation> {
    const observed = extractFirstJsonObject(await this.call("evaluate_script", {
      function: resourceKeyScript(destination, this.opts.hostOwnedRoots?.key),
    }, "observation")) as ResourceKeyObservation | undefined;
    return observed?.complete === true && typeof observed.value === "string" && observed.value.trim() && observed.value.length <= 256
      ? { complete: true, value: observed.value } : { complete: false };
  }

  async doubleClick(target: Target, ref?: string): Promise<void> {
    const uid = await this.actionUid(target, ref);
    const collection = ref === undefined ? undefined : this.collectionObservations.get(ref);
    this.invalidateObservation();
    await this.callAccepting("click", { uid, dblClick: true }, collection);
  }

  /**
   * Run an interactive MCP action, accepting any JS dialog it triggers. A `confirm`/`alert`/`prompt`
   * opens a dialog the MCP can't interact through (no per-action hook) — the call errors and the run
   * would wedge. The action's own handler already fired, so accept the dialog and treat it as done
   * (#17). Generic over the action, so a dialog from a click, a form submit (Enter), a select, etc.
   * is handled the same way — no per-verb special-casing.
   */
  private async callAccepting(name: string, args: Record<string, unknown>, guard?: Pick<ChromeCollectionObservation, "validate">,
    beforeFollow?: (reply?: string) => void | Promise<void>, onDispatch?: () => void): Promise<boolean | undefined> {
    const outcome = this.beforeOutcomeInput;
    if (typeof args.uid === "string") await this.checkInputTarget(args.uid, guard);
    let reply: string | undefined;
    try {
      // Selected-item's retry marker is conservative from here; the optional
      // outcome hook in call() separately checks the actual MCP send boundary.
      onDispatch?.();
      reply = await this.call(name, args, outcome ? "scoped-input" : undefined);
      if (outcome && reply.startsWith("Successfully ") && dialogTrailer.test(reply))
        await this.call("handle_dialog", { action: "accept" }, "scoped-input");
    } catch (err) {
      if (outcome || !isOpenDialog(err)) throw err;
      await this.call("handle_dialog", { action: "accept" });
    } finally {
      // Evidence cleanup never dispatches another action and precedes any tab switch.
      await beforeFollow?.(reply);
    }
    // Any interactive verb can open a tab (Enter submit, select onchange) — not just click (#89).
    return this.followNewTab();
  }

  private async checkInputTarget(uid: string, guard?: Pick<ChromeCollectionObservation, "validate">) {
    await this.hostRoots?.assertNode(uid, true, this.hostRoots.stamp);
    if (guard) await guard.validate(uid);
  }

  async hover(target: Target, ref?: string): Promise<void> {
    const uid = await this.actionUid(target, ref);
    const collection = ref === undefined ? undefined : this.collectionObservations.get(ref);
    this.invalidateObservation();
    await this.hostRoots?.assertNode(uid, true, this.hostRoots.stamp);
    if (collection) await collection.validate(uid);
    await this.call("hover", { uid });
    await this.collectNetwork().catch(() => {});
  }

  async type(target: Target, text: string, ref?: string): Promise<void> {
    const uid = await this.actionUid(target, ref);
    const collection = ref === undefined ? undefined : this.collectionObservations.get(ref);
    this.invalidateObservation();
    await this.callAccepting("fill", { uid, value: text }, collection);
    // Let the app apply the input (controlled inputs, validation) before the next action — otherwise
    // a fast submit races an un-committed field. settle's idle floor gives that beat (readiness, #64).
    await this.settle();
  }

  async select(target: Target, value: string, ref?: string): Promise<void> {
    const uid = await this.actionUid(target, ref, true);
    const collection = ref === undefined ? undefined : this.collectionObservations.get(ref);
    // native <select>: chrome-devtools-mcp's `fill` sets .value — the special case (an OS chrome
    // whose option list can't be clicked), kept as a fast path.
    if (await this.isNativeSelect(uid)) {
      this.invalidateObservation();
      await this.callAccepting("fill", { uid, value }, collection);
      this.snapshotCache = undefined;
      await this.settle();
      return;
    }
    // Opening a custom popup starts a second targeted interaction. The legacy option
    // resolver cannot prove that continuation still belongs to this exact collection
    // member and its prerequisites. Refuse before opening, not after a partial mutation.
    if (collection) throw new CollectionSelectionError("unsupported", "collection select requires a native select control; custom popup continuation is not supported");
    // Custom ARIA dropdown (a11y role `combobox`, but a real button + listbox popup): the general
    // case. Open it → wait for ITS options → click the one named `value`. `fill` would no-op here,
    // which used to make discover thrash. One `select` step still freezes as a single stable unit
    // (the control), so replay drives open→pick deterministically (no LLM).
    // Resolution already refreshed the compact watermark before any verbose retry.
    // Taking another compact snapshot here can retire a verbose-only opener UID.
    // Validate ownership without changing MCP's last captured node mapping.
    const watermark = this.snapshotCache ?? await this.getSnapshot();
    await this.hostRoots?.assertStamp(this.hostRoots.stamp);
    const before = new Set(parseSnapshotRows(watermark).map((r) => r.uid));
    this.invalidateObservation();
    await this.callAccepting("click", { uid }, collection); // activate/open
    this.snapshotCache = undefined;
    const optionUid = await this.awaitNewOption(value, before);
    if (!optionUid) {
      throw stepError("resolution", `select "${value}": no matching option appeared after opening the dropdown`);
    }
    await this.callAccepting("click", { uid: optionUid });
    this.snapshotCache = undefined;
    await this.settle();
  }

  /** The `value`'s `option` row among rows that appeared AFTER the dropdown opened — the watermark
   * (`before`) keeps a native <select>'s always-present options elsewhere from being mismatched.
   * Exact name wins; else a single substring; several exact matches is ambiguous → nothing (#127).
   * Deterministic string matching, no LLM (invariant #4). */
  private async awaitNewOption(value: string, before: ReadonlySet<string>): Promise<string | undefined> {
    const needle = value.trim().toLowerCase();
    const deadline = Date.now() + OPTION_WAIT_MS;
    for (;;) {
      this.snapshotCache = undefined;
      const fresh = parseSnapshotRows(await this.getSnapshot()).filter(
        (r) => !before.has(r.uid) && r.role === "option",
      );
      const exact = fresh.filter((r) => r.name.trim().toLowerCase() === needle);
      if (exact.length === 1) return exact[0]!.uid;
      if (exact.length === 0) {
        const subs = fresh.filter((r) => r.name.trim().toLowerCase().includes(needle));
        if (subs.length === 1) return subs[0]!.uid;
      }
      if (Date.now() >= deadline) return undefined;
      await delay(OPTION_POLL_MS);
    }
  }

  /** Whether the resolved element is a real native `<select>` (vs a custom ARIA combobox that shares
   * the a11y role but no-ops on `fill`). Decided by the element's tag, not its a11y role — both render
   * as `combobox` — via an in-page probe. Best-effort: an unreachable probe treats it as non-native. */
  private async isNativeSelect(uid: string): Promise<boolean> {
    try {
      const reply = await this.call("evaluate_script", {
        function: "(el) => ({ tag: el ? el.tagName : null })",
        args: [uid],
      });
      return (extractFirstJsonObject(reply) as { tag?: unknown } | undefined)?.tag === "SELECT";
    } catch {
      return false;
    }
  }

  async pressKey(key: string): Promise<void> {
    await this.hostRoots?.keyboard(key);
    this.invalidateObservation();
    // a form submit (Enter) can trigger a confirm() — handle it like any other action.
    await this.callAccepting("press_key", { key });
    this.snapshotCache = undefined;
  }

  async scroll(direction: "down" | "up" = "down"): Promise<void> {
    this.invalidateObservation();
    const sign = direction === "up" ? "-" : "";
    await this.call("evaluate_script", {
      function: `() => { window.scrollBy(0, ${sign}window.innerHeight * 0.9); }`,
    }, undefined, this.beforeOutcomeInput);
    await this.collectNetwork().catch(() => {});
    this.snapshotCache = undefined;
  }

  async scrollState(): Promise<ScrollState | undefined> {
    try {
      const reply = await this.call("evaluate_script", {
        function: scrollStateScript(`cairn-scroll:${this.driverId}`, this.opts.hostOwnedRoots?.key),
      }, "observation");
      const state = extractFirstJsonObject(reply) as ScrollState | undefined;
      if (scrollStateKey(state) === undefined) return undefined;
      // A DOM walker cannot see closed shadow roots. Probe the actual AX nodes too;
      // inaccessible/virtual/unresolved nodes are unknown, never evidence of full coverage.
      const raw = await this.captureSnapshot({ verbose: true });
      if (documentTopology(raw).framed) return undefined;
      // Include unnamed wrappers/scrollers too, not just the named candidate parser.
      const uids = [...raw.matchAll(/^\s*uid=(\S+)\s+\w+/gm)].map(match => match[1]!);
      if (!uids.length || uids.length > 4096 || new Set(uids).size !== uids.length) return undefined;
      for (let i = 0; i < uids.length; i += 64) {
        const coverage = extractFirstJsonObject(await this.call("evaluate_script", {
          function: "(...nodes) => ({ covered: nodes.every(n => n && n.isConnected && n.getRootNode() === document) })",
          args: uids.slice(i, i + 64),
        }, "observation")) as { covered?: boolean } | undefined;
        if (coverage?.covered !== true) return undefined;
      }
      const after = extractFirstJsonObject(await this.call("evaluate_script", {
        function: scrollStateScript(`cairn-scroll:${this.driverId}`, this.opts.hostOwnedRoots?.key),
      }, "observation")) as ScrollState | undefined;
      return scrollStateKey(after) === scrollStateKey(state) ? state : undefined;
    } catch (error) {
      if (errorKindOf(error) === "transport") throw error;
      return undefined;
    }
  }

  async screenshot(): Promise<string | undefined> {
    try {
      const client = await this.ensureConnected();
      const res = (await this.withTimeout(
        client.callTool({ name: "take_screenshot", arguments: { format: "png" } }),
        this.opts.timeoutMs ?? 30_000,
        "MCP take_screenshot",
      )) as { content?: Array<{ type: string; data?: string; mimeType?: string }> };
      const img = (res.content ?? []).find((c) => c.type === "image" && typeof c.data === "string");
      return img?.data ? `data:${img.mimeType ?? "image/png"};base64,${img.data}` : undefined;
    } catch {
      return undefined; // screenshots are best-effort; never fail a run
    }
  }

  /** Cache the page snapshot so resolve + the discover loop don't both re-fetch it; actions invalidate it. */
  private async getSnapshot(): Promise<string> {
    // Registration need not mutate the DOM. Never reuse a pre-registration pool.
    if (this.hostRoots || this.snapshotCache === undefined) this.snapshotCache = await this.captureSnapshot();
    return this.snapshotCache;
  }

  private async captureSnapshot(args?: Record<string, unknown>): Promise<string> {
    const stamp = await this.hostRoots?.assertStamp();
    const raw = await this.call("take_snapshot", args);
    // Normalize virtual AX rows for every consumer, including document guards,
    // fresh-ref validation and empty/no ownership scopes. A list marker must not
    // poison the guard coverage of unrelated real application controls.
    return stripVirtualAXRows(this.hostRoots ? await this.hostRoots.filter(raw, stamp) : raw);
  }

  async snapshot(options?: SnapshotOptions): Promise<PageElement[]> {
    return this.readSnapshot(options, "ordinary");
  }

  async snapshotForTask(options: SnapshotOptions): Promise<PageElement[]> {
    // A normal perception capture starts a new mutation guard. Keep the guard that
    // belongs to the model's decision: dispatch must still validate its original ref.
    const version = this.observationVersion;
    const raw = await this.captureSnapshot({ verbose: true });
    const stamp = this.hostRoots?.stamp;
    const elements = parseElements(raw, options.actionOutcomes);
    const named = parseSnapshotRows(raw).filter(row => row.name.trim());
    const topology = documentTopology(raw);
    const unguarded = new Set<string>();
    const facts = await this.probePerceptionFacts(named, topology.valid ? topology.membership : undefined, options.actionOutcomes, unguarded);
    await this.hostRoots?.assertStamp(stamp);
    if (version !== this.observationVersion) throw stepError("resolution", "task observation superseded");
    return elements.map((element, i) => {
      const row = named[i]!;
      const ref = `cairn:${this.driverId}:${version}:${row.uid}`;
      const original = this.references.get(ref);
      const { readableTextValue, ...measured } = facts.get(row.uid) ?? {};
      if (options.actionOutcomes && /^(textbox|searchbox)$/.test(row.role) && !readableTextValue) delete element.value;
      return { ...measured, ...element, ...(!unguarded.size && original?.role === row.role && original.name === row.name ? { ref } : {}) };
    });
  }

  private async readSnapshot(options: SnapshotOptions | undefined, purpose: "ordinary" | "guidance"): Promise<PageElement[]> {
    // Always observe fresh — a waitFor poll runs no actions, so a kept cache would never see
    // self-rendered content (#85). The cache still serves locate() within the same turn.
    this.invalidateObservation();
    const version = this.observationVersion;
    const assertCapture = () => {
      if (this.observationVersion !== version) throw stepError("resolution", "observation capture superseded");
    };
    let guarded = false;
    if (options?.perception) {
      // Install before capture so changed sibling order cannot freeze an already-stale ordinal.
      try {
        await this.call("evaluate_script", { function: this.startObservationGuard() }, "capture");
        guarded = true;
      } catch (err) {
        if (errorKindOf(err) === "transport") throw err;
        // A browser that cannot install the guard can still supply ordinary candidates.
      }
    }
    // Perception has a larger candidate pool than ordinary lookup and select's watermark.
    // Keep its full tree local so those compact-snapshot consumers retain their ordinals.
    let raw = options?.perception
      ? await this.captureSnapshot({ verbose: true })
      : await this.getSnapshot();
    const hostStamp = this.hostRoots?.stamp;
    assertCapture();
    let documentCoverage = true;
    if (options?.perception && documentTopology(raw).framed) {
      documentCoverage = false;
      if (guarded && documentTopology(raw).valid) {
        try {
          const observation = new ChromeDocumentObservation(
            (name, args) => name === "take_snapshot" ? this.captureSnapshot(args) : this.call(name, args, "observation"), this.guardKey, parseSnapshotRows,
          );
          raw = await observation.start(raw);
          assertCapture();
          this.documentObservation = observation;
          documentCoverage = true;
        } catch (err) {
          if (errorKindOf(err) === "transport") throw err;
        }
      }
    }
    assertCapture();
    const els = parseElements(raw, options?.actionOutcomes);
    // A compact listing has no DOM measurement to distinguish masked controls.
    if (options?.actionOutcomes && !options.perception)
      for (const el of els) if (/^(textbox|searchbox)$/.test(el.role)) delete el.value;
    if (options?.perception) {
      const page = await this.selectedPage(purpose);
      assertCapture();
      this.observedPage = page;
      this.observedRows = parseSnapshotRows(raw);
      this.observedRaw = raw;
      const named = this.observedRows.filter((row) => row.name.trim());
      const topology = documentTopology(raw);
      const facts = await this.probePerceptionFacts(named, topology.valid ? topology.membership : undefined, options?.actionOutcomes);
      assertCapture();
      if (this.documentObservation) {
        const currentPage = await this.selectedPage(purpose);
        assertCapture();
        if (currentPage === undefined || currentPage !== page) throw stepError("resolution", "observation page changed during capture");
      }
      await this.hostRoots?.assertStamp(hostStamp);
      assertCapture();
      this.observedHostStamp = hostStamp;
      return els.map((element, i) => {
        const row = named[i]!;
        const ref = `cairn:${this.driverId}:${version}:${row.uid}`;
        // A failed page measurement preserves candidates but cannot promise exact identity.
        // All candidate bindings share the captured ordinal pool. An unguarded shadow/frame row can
        // change the ordinal of a document row too, so coverage must hold for the whole capture.
        const addressable = guarded && documentCoverage && page !== undefined && this.unguarded.size === 0;
        if (addressable) this.references.set(ref, row);
        // Keep an explicit AX state (including inherited disabled). DOM facts fill
        // only values that MCP omitted from its text representation.
        const { readableTextValue, ...measured } = facts.get(row.uid) ?? {};
        if (options.actionOutcomes && /^(textbox|searchbox)$/.test(row.role) && !readableTextValue) delete element.value;
        return { ...measured, ...element, ...(addressable ? { ref } : {}) };
      });
    }
    if (this.opts.promoteClickables === false) {
      await this.hostRoots?.assertStamp(hostStamp);
      return els;
    }
    // Overlay clickable-region promotion (#132) — re-probe only when the raw tree changed, so a
    // waitFor poll on a static page adds no cost. The label's a11y role stays StaticText for
    // resolution (a click on it bubbles to the region); only the listing shows it as clickable.
    if (raw !== this.lastRaw) {
      this.lastRaw = raw;
      this.lastClickable = await this.probeClickableLabels(raw);
    }
    const clickable = this.lastClickable;
    if (clickable && clickable.size) {
      for (const el of els) {
        if (el.role === "StaticText" && clickable.has(el.name.trim())) el.role = "button";
      }
    }
    await this.hostRoots?.assertStamp(hostStamp);
    return els;
  }

  private guidanceMeasurement(raw: string, scope: PageGuidanceScope, version: number, stamp?: string, listing?: ReadonlyMap<string, PageElement>) {
    if (this.opts.hostOwnedRoots && stamp === undefined) return;
    return prepareChromeGuidanceScope(raw, listing, scope, this.guardKey, version,
      (source, uids) => this.call("evaluate_script", { function: source, args: uids }, "observation"),
      this.opts.hostOwnedRoots && stamp !== undefined ? { key: this.opts.hostOwnedRoots.key, stamp } : undefined);
  }

  async snapshotWithGuidanceScope(scope: PageGuidanceScope, options?: SnapshotOptions): Promise<{ elements: PageElement[]; facts?: PageGuidanceScopeFacts; targetRef?: string }> {
    const version = this.observationVersion + 1;
    const elements = await this.readSnapshot({ ...options, perception: true }, "guidance");
    const raw = this.observedRaw, page = this.observedPage, stamp = this.observedHostStamp;
    if (this.observationVersion !== version || !raw || page === undefined) return { elements };
    const listing = new Map(this.observedRows.filter(r => r.name.trim()).map((r, i) => [r.uid, elements[i]!]));
    try {
      const plan = this.guidanceMeasurement(raw, scope, version, stamp, listing);
      if (!plan) return { elements };
      const facts = await plan.measure();
      if (!facts || await this.selectedPage("guidance") !== page) return { elements };
      await this.hostRoots?.assertStamp(stamp);
      if (this.observationVersion !== version) return { elements };
      const expected = captureGuidanceScope(scope, facts);
      if (!plan.uid || "error" in expected || expected.blocked) return { elements, facts };
      // The engine uses this only after the final fresh capture. Never publish this receipt
      // in the listing, freeze it, or re-resolve its name through fuzzy lookup on expiry.
      const ref = `cairn-guidance:${this.driverId}:${version}`;
      this.guidanceClick = { ref, version, page, stamp, scope, expected };
      return { elements, facts, targetRef:ref };
    } catch (err) {
      if (errorKindOf(err) === "transport") throw err;
      // A partial measurement cannot relax the ordinary freshness check.
    }
    return { elements };
  }

  /** Collection position is explicit frozen intent, never an inferred global duplicate ordinal. */
  observeCollection(selection: CollectionTarget): Promise<CollectionObservation> {
    return this.observeDeclaration(selection);
  }

  /** Use a private sampling guard: the next action may use a ref from the
   * model's existing observation. Do not publish or replace any action refs. */
  async observeCollectionMembership(selection: CollectionTarget) {
    const rule = validateCollectionTarget({collection:selection});
    if (!rule.from || rule.readerId !== undefined)
      throw new CollectionSelectionError("unsupported", "expected a built-in append declaration");
    const guard = this.guardKey + ":append";
    const page = await this.selectedPage();
    await this.call("evaluate_script", {function:rootSamplingGuard(guard, 0)}, "capture");
    try {
      const raw = await this.captureSnapshot({verbose:true}), stamp = this.hostRoots?.stamp;
      const observation = new ChromeCollectionObservation(rule, (tool,args) => this.call(tool,args,"observation"),
        () => this.captureSnapshot({verbose:true}), guard, "append", this.opts.hostOwnedRoots?.key, stamp,
        undefined, this.guardKey + ":member-identities");
      const members = await observation.membership(raw);
      if (page === undefined || await this.selectedPage() !== page)
        throw new CollectionSelectionError("stale", "collection page changed");
      await this.hostRoots?.assertStamp(stamp);
      return members;
    } finally {
      await this.call("evaluate_script", {function:`() => {globalThis[Symbol.for(${JSON.stringify(guard)})]?.dispose(); return {};}`}, "observation");
    }
  }

  async observeCollectionRoots(selection: PageCollectionTarget): Promise<{ candidates: CollectionRootCandidate[] }> {
    if (selection.readerId !== undefined)
      throw new CollectionSelectionError("unsupported", "the built-in Chrome reader does not serve a declared readerId");
    const version = this.observationVersion, batch = ++this.rootSequence;
    if (this.rootObservationVersion !== version) {
      this.rootBatches.clear();
      this.rootObservationVersion = version;
    }
    const page = await this.selectedPage("guidance");
    if (page === undefined) throw new CollectionSelectionError("incomplete", "root capture requires a selected page");
    // Do not reset the ordinary perception guard: the model may ignore all root offers
    // and act on an ordinary ref from the same prompt. Each enumeration owns its guard.
    const guard = `${this.guardKey}:roots`, registry = `${this.guardKey}:root-identities`;
    await this.call("evaluate_script", {function:rootSamplingGuard(guard, batch)}, "capture");
    try {
      const raw = await this.captureSnapshot({ verbose:true }), stamp = this.hostRoots?.stamp;
      if (documentTopology(raw).framed) return {candidates:[]};
      let roots: ReturnType<typeof collectionRows>;
      try { roots = collectionRows(raw).filter(row => row.role === selection.root.role); }
      catch (error) {
        if (error instanceof CollectionSelectionError) return {candidates:[]};
        throw error;
      }
      const counts = new Map<string, number>();
      for (const {name} of roots) counts.set(name, (counts.get(name) ?? 0) + 1);
      const named = roots.map(({ name }, i) => ({ name, position:i + 1 }))
        .filter(({ name }) => name.trim() && name.length <= 512 && counts.get(name) === 1);
      // Do not bias the model toward the first 128 or block an unrelated navigation.
      if (named.length > 128) return {candidates:[]};
      const candidates: CollectionRootCandidate[] = [];
      const handles = new Map<string, RootHandle>();
      for (const {name, position} of named) {
        const id = `root:${this.driverId}:${batch}:${position}`;
        const namedSelection: CollectionTarget = {...selection, root:{role:selection.root.role, name}};
        const observation = new ChromeCollectionObservation(namedSelection, (tool, args) => this.call(tool, args, "observation"),
          () => this.captureSnapshot({verbose:true}), guard, id, this.opts.hostOwnedRoots?.key, stamp);
        const identity = await observation.captureRoot(raw, registry);
        if (identity === undefined) continue;
        candidates.push({id, name, position});
        handles.set(id, {binding:{registry, identity}, name, role:selection.root.role, page, stamp});
      }
      if (await this.selectedPage("guidance") !== page || this.observationVersion !== version)
        throw new CollectionSelectionError("stale", "root capture was superseded");
      await this.hostRoots?.assertStamp(stamp);
      const finished = extractFirstJsonObject(await this.call("evaluate_script", {function:`() => {
        const s = globalThis[Symbol.for(${JSON.stringify(guard)})];
        s?.retain(s.observer.takeRecords()); return {unchanged: s?.version === ${batch} && !s.overflow && s.records.length === 0};
      }`}, "observation")) as {unchanged?: unknown} | undefined;
      if (finished?.unchanged !== true || this.observationVersion !== version) return {candidates:[]};
      // At most 16 pending declarations can contribute batches to one decision.
      if (this.rootBatches.size >= 16) this.rootBatches.delete(this.rootBatches.keys().next().value!);
      this.rootBatches.set(batch, handles);
      return {candidates};
    } finally {
      await this.call("evaluate_script", {function:`() => { const key = Symbol.for(${JSON.stringify(guard)});
        if (globalThis[key]?.version === ${batch}) globalThis[key].dispose();
        return {}; }`}, "observation");
    }
  }

  async observeCollectionAtRoot(selection: CollectionTarget, rootId: string): Promise<CollectionObservation> {
    const handle = Array.from(this.rootBatches.values(), handles => handles.get(rootId)).find(Boolean);
    if (!handle || handle.name !== selection.root.name || handle.role !== selection.root.role ||
        handle.page !== await this.selectedPage("guidance")) throw new CollectionSelectionError("stale", "chosen collection root is unavailable");
    await this.hostRoots?.assertStamp(handle.stamp);
    return this.observeDeclaration(selection, handle);
  }

  observeLinkCollection(selection: LinkCollectionScope): Promise<CollectionObservation> {
    return this.observeDeclaration(selection);
  }

  private async observeDeclaration(selection: CollectionDeclaration, rootHandle?: RootHandle): Promise<CollectionObservation> {
    const declaration = validateCollectionTarget({ collection: selection });
    // No reader registry: serving a declared ID with the built-in reader would be a silent default.
    if (declaration.readerId !== undefined)
      throw new CollectionSelectionError("unsupported", "the built-in Chrome reader does not serve a declared readerId");
    const elements = await this.snapshot({ perception: true });
    const version = this.observationVersion, page = this.observedPage, stamp = this.observedHostStamp;
    if (rootHandle && (stamp !== rootHandle.stamp || page !== rootHandle.page))
      throw new CollectionSelectionError("stale", "collection page or ownership changed");
    if (!this.observedRaw || page === undefined) throw new CollectionSelectionError("incomplete", "guarded collection capture is unavailable");
    const candidates = new Map<string, PageElement>(), boundRows = new Map<string, SnapshotRow>();
    const named = this.observedRows.filter(row => row.name.trim());
    const measured = new Map(named.map((row, index) => [row.uid, elements[index]!]));
    for (const row of collectionRows(this.observedRaw)) {
      const element = measured.get(row.uid);
      // These refs have scoped membership, not page-global positional semantics. An unrelated
      // input's shadow text may withhold ordinary refs without invalidating a complete light-DOM
      // collection. Publish only after the separate collection guard proves its entire scope;
      // locateRef deliberately refuses to turn these into unsafe global ordinal locators.
      const ref = `cairn-collection:${this.driverId}:${version}:${row.uid}`;
      candidates.set(row.uid, { ...element, name: row.name, role: row.role, ref });
      boundRows.set(ref, row);
    }
    const observation = new ChromeCollectionObservation(declaration,
      (name, args) => this.call(name, args, "observation"),
      async () => {
        // The dispatch guard outlives invalidateObservation by one action, but never its page
        // or host ownership policy. Captures also retain the exact sanitized candidate boundary.
        if (await this.selectedPage() !== page) throw new CollectionSelectionError("stale", "active page changed");
        await this.hostRoots?.assertStamp(stamp);
        const raw = await this.captureSnapshot({ verbose: true });
        if (await this.selectedPage() !== page) throw new CollectionSelectionError("stale", "active page changed during capture");
        await this.hostRoots?.assertStamp(stamp);
        return raw;
      }, this.guardKey, `${this.driverId}:${version}`, this.opts.hostOwnedRoots?.key, stamp, rootHandle?.binding);
    try {
      const result = await observation.start(this.observedRaw, candidates);
      // Predicate choice is decided by core using complete explicit candidate facts.
      // Its exact selected ref is revalidated by actionUid and again at dispatch.
      const chosen = declaration.index === undefined ? undefined : result.items[declaration.index];
      const chosenRow = chosen?.target?.ref && boundRows.get(chosen.target.ref);
      const covered = result.complete || result.verifiedPrefixLength !== undefined;
      if (!covered && rootHandle) throw new CollectionSelectionError("stale", "chosen collection root could not be verified");
      if (covered && chosenRow && !chosen.disabled && !chosen.target?.occluded) await observation.validate(chosenRow.uid);
      if (this.observationVersion !== version || await this.selectedPage() !== page) {
        throw new CollectionSelectionError("stale", "collection capture was superseded");
      }
      await this.hostRoots?.assertStamp(stamp);
      if (this.observationVersion !== version) throw new CollectionSelectionError("stale", "collection capture was superseded before publication");
      if (covered) for (const item of result.items) {
        if (item.target?.ref) {
          this.references.set(item.target.ref, boundRows.get(item.target.ref)!);
          this.collectionObservations.set(item.target.ref, observation);
        }
      }
      return result;
    } catch (error) {
      this.invalidateObservation();
      throw error;
    }
  }

  private async probePerceptionFacts(rows: SnapshotRow[], membership?: Map<string, number>, actionOutcomes = false, unguarded = this.unguarded) {
    const facts = new Map<string, Partial<PageElement> & { readableTextValue?: true }>();
    if (!rows.length) return facts;
    const measure = async (batch: SnapshotRow[]): Promise<void> => {
      const uids = batch.map((row) => row.uid);
      let reply: string;
      try {
        reply = await this.call("evaluate_script", {
          function: perceptionProbeScript(uids, this.opts.promoteClickables !== false, this.regionKey, this.guardKey, actionOutcomes),
          args: uids,
        }, "observation");
      } catch (err) {
        if (errorKindOf(err) === "transport") throw err;
        const message = err instanceof Error ? err.message : "";
        const isolatedNodeFailure = !isDialogBlocked(message) &&
          /^(?:MCP evaluate_script failed: )?(?:Error: )?(?:Elements from different frames (?:can't|cannot) be evaluated together\.?|Element uid "[^"\r\n]+" not found on page \S+\.|Element with uid \S+ no longer exists on the page\.)(?:\nCause: [\s\S]*)?$/.test(message);
        if (!isolatedNodeFailure) {
          // A global tool/schema failure will not improve by retrying every subset.
          // Keep its candidates, but do not claim facts or exact identity for this batch.
          for (const uid of uids) unguarded.add(uid);
          return;
        }
        // MCP refuses mixed-frame batches and detached UIDs. Split by original rows; one
        // unsupported node must not erase measurable main-page facts. Region IDs use the
        // first candidate UID in a page-local WeakMap, so they survive batch boundaries.
        if (batch.length > 1) {
          const middle = Math.ceil(batch.length / 2);
          await measure(batch.slice(0, middle));
          await measure(batch.slice(middle));
        } else {
          unguarded.add(batch[0]!.uid);
        }
        return;
      }
      const reported = extractFirstJsonObject(reply) as Record<string, unknown> | undefined;
      for (const uid of uids) {
        const value = reported?.[uid];
        if (!value || typeof value !== "object") { unguarded.add(uid); continue; }
        const raw = value as Record<string, unknown>;
        if (raw.referenceReady !== true) unguarded.add(uid);
        const row: Partial<PageElement> & { readableTextValue?: true } = {};
        if (typeof raw.inActivePopup === "boolean") row.inActivePopup = raw.inActivePopup;
        if (typeof raw.occluded === "boolean") row.occluded = raw.occluded;
        const actions = measuredPointerRefusals(raw.actions);
        if (actions) row.actions = actions;
        if (actionOutcomes) {
          if (raw.readableTextValue === true) row.readableTextValue = true;
          for (const key of ["pressed", "checked"] as const)
            if (typeof raw[key] === "boolean" || raw[key] === "mixed") row[key] = raw[key];
          for (const key of ["selected", "expanded", "disabled"] as const)
            if (typeof raw[key] === "boolean") row[key] = raw[key];
        }
        if (this.opts.promoteClickables !== false) {
          if (typeof raw.clickable === "boolean") row.clickable = raw.clickable;
          if (typeof raw.clickableRegion === "string") row.clickableRegion = raw.clickableRegion;
        }
        facts.set(uid, row);
      }
    };
    // The full tree already identifies document contexts. Start with compatible batches
    // instead of paying for known mixed-frame failures and recursively discovering them.
    // Incomplete topology keeps the ordinary isolation path, preserving every candidate.
    if (membership && rows.every(row => membership.has(row.uid))) {
      const documents = new Map<number, SnapshotRow[]>();
      for (const row of rows) {
        const document = membership.get(row.uid)!;
        const batch = documents.get(document) ?? [];
        batch.push(row);
        documents.set(document, batch);
      }
      for (const batch of documents.values()) await measure(batch);
    } else {
      await measure(rows);
    }
    return facts;
  }

  private startObservationGuard(): string {
    return `() => {
      const key = Symbol.for(${JSON.stringify(this.guardKey)});
      globalThis[key]?.observer?.disconnect();
      // Keep records rather than one page-wide invalidation bit. Validation protects the
      // selected role cohort, then uses a fresh AX capture for indirect dependencies.
      const state = { version: ${this.observationVersion}, url:globalThis.location?.href,
        records: [], cohorts: new Map(), overflow: false, observer: undefined, retain: undefined };
      state.retain = records => {
        if (state.overflow) return;
        // An expired observation may remain in the page until the next capture. Bound retained
        // DOM references even when that page keeps mutating and the Driver performs no work.
        if (state.records.length + records.length > 4096) {
          state.overflow = true;
          state.records.length = 0;
          state.cohorts.clear();
          state.collections?.clear();
          state.observer.disconnect();
          return;
        }
        state.records.push(...records);
      };
      state.observer = new MutationObserver(records => state.retain(records));
      state.observer.observe(document, {
        subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true,
      });
      globalThis[key] = state;
      globalThis[Symbol.for(${JSON.stringify(this.regionKey)})] = new WeakMap();
      return {};
    }`;
  }

  /** Labels of roleless `cursor:pointer` regions (#132), one per region (de-nested), capped.
   * Candidates = named StaticText rows (a region's visible label); the DOM probe reports each one's
   * clickable-region id. Best-effort — a failed probe promotes nothing. Uses only web-universal
   * signals (invariant #1). */
  private async probeClickableLabels(raw: string): Promise<Set<string>> {
    const candidates = parseSnapshotRows(raw).filter((r) => r.role === "StaticText" && r.name.trim());
    if (!candidates.length) return new Set();
    try {
      const reply = await this.call("evaluate_script", {
        function: CLICKABLE_PROBE,
        args: candidates.map((r) => r.uid),
      });
      const regions = extractFirstJsonArray(reply);
      if (!Array.isArray(regions)) return new Set();
      return promotedClickableNames(candidates, regions);
    } catch {
      return new Set();
    }
  }

  private async collectNetwork(pages?: string): Promise<void> {
    pages ??= await this.call("list_pages");
    const network = await this.call("list_network_requests", { includePreservedRequests: true });
    this.network.collect(pages, network);
  }

  async settle(options: SettleOptions = {}): Promise<void> {
    // Chrome defers low-priority resources (favicon, web fonts) past the usual 500ms
    // "network-idle" window, so the idle threshold is generous — missing a late request
    // would mean missing a real failure. Tune via SettleOptions.
    const config = { ...this.opts.settle, ...options };
    const duration = (value: number | undefined, fallback: number) =>
      value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
    const idleMs = duration(config.idleMs, 1_000);
    const timeoutMs = duration(config.timeoutMs, 10_000);
    const pollMs = Math.max(1, duration(config.pollMs, 250));
    const ignore = config.ignoreRequests ?? [];
    const deadline = Date.now() + timeoutMs;
    let windowStart = Date.now();
    let previous: string | undefined;
    const probe = this.settleProbe(++this.settleVersion, timeoutMs);
    // A late render may invalidate the lookup cache even though no action ran.
    this.snapshotCache = undefined;
    try {
      while (Date.now() < deadline) {
        const [pages, network, dom] = await this.withTimeout(Promise.all([
          this.call("list_pages"),
          this.call("list_network_requests", { includePreservedRequests: true }),
          this.call("evaluate_script", { function: probe }, "observation").catch(() => ""),
        ]), Math.max(0, deadline - Date.now()), "settle");
        this.network.collect(pages, network);
        // Only the current listing gates readiness. Evicted pending rows stay unknown in
        // cumulative evidence, and a failed fetch (also status 0) is no longer in flight.
        const rows = networkRows(network).filter(({ request }) => !ignore.some(url => request.url.includes(url)));
        const state = extractFirstJsonObject(dom) as Record<string, unknown> | undefined;
        const signature = JSON.stringify([
          pages.match(/^\s*\d+:[^\n]*\[selected\](?:\s|$)/m)?.[0],
          rows.map(({ id, pending, request }) => [id, request.status, pending]),
          state?.documentEpoch, state?.revision, state?.ready,
        ]);
        if (signature !== previous || rows.some(row => row.pending) || state?.ready === false) {
          previous = signature;
          windowStart = Date.now();
        } else if (Date.now() - windowStart >= idleMs) {
          return;
        }
        await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())));
      }
    } catch {
      // best-effort: settling must never fail a run (port contract).
    } finally {
      this.snapshotCache = undefined;
    }
  }

  /** Separate from exact-reference guards: retain only a revision, never nodes or records.
   * The page timer cleans up even if a tool hangs or the host stops waiting. */
  private settleProbe(version: number, timeoutMs: number): string {
    return `() => {
      const key = Symbol.for(${JSON.stringify(`cairn:settle:${this.driverId}`)});
      const sessions = globalThis[key] ??= new Map();
      let state = sessions.get(${version});
      if (!state) {
        state = { revision: 0 };
        state.observer = new MutationObserver(() => state.revision++);
        state.observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
        state.timer = setTimeout(() => {
          state.observer.disconnect();
          sessions.delete(${version});
          if (!sessions.size && globalThis[key] === sessions) delete globalThis[key];
        }, ${Math.max(1, timeoutMs)});
        sessions.set(${version}, state);
      }
      if (state.observer.takeRecords().length) state.revision++;
      return { ready: document.readyState !== "loading", revision: state.revision, documentEpoch: performance.timeOrigin };
    }`;
  }

  async observe(): Promise<Evidence> {
    const [pages, network, console] = await Promise.all([
      this.call("list_pages"),
      this.call("list_network_requests", { includePreservedRequests: true }),
      this.call("list_console_messages"),
    ]);

    this.network.collect(pages, network);
    const finalUrl = parseSelectedUrl(pages);
    const navigated = finalUrl !== undefined && isNavigation(this.initialUrl, finalUrl);

    return {
      execution: { actions: [], navigated, finalUrl, blocked: false },
      perception: {},
      logic: { requests: this.network.snapshot(), console: parseConsole(console) },
    };
  }

  async close(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = undefined; // clear first so onclose treats this as an intentional close
    this.transport = undefined;
    this.closed = true;
    this.seenPages.clear();
    this.network.clear();
    this.invalidateObservation();
    this.initialUrl = undefined;
    this.lastRaw = undefined;
    this.lastClickable = undefined;
    await client?.close().catch(() => {});
    await transport?.close().catch(() => {}); // also kill the subprocess on partial/abnormal state
  }

  async locate(target: Target): Promise<Target> {
    if ("collection" in target) return { collection: validateCollectionTarget(target) };
    const rows = parseSnapshotRows(await this.getSnapshot());
    const uid = (this.hostRoots?.active && target.selector ? await this.resolveSelectorUid(rows, target.selector) : undefined)
      ?? await this.resolveVisible(rows, target);
    if (!uid) return target; // can't enrich right now — freeze what we have
    await this.hostRoots?.assertNode(uid, false, this.hostRoots.stamp);
    const row = rows.find((r) => r.uid === uid)!;
    const index = rows.filter((r) => r.role === row.role).findIndex((r) => r.uid === uid);
    // Duplicate accessible names (a list UI: "Accept" ×N) make first-match resolution ambiguous —
    // record the 0-based position among the same-named so the frozen target says WHICH one (#92).
    // Computed over exactly the pool replay's name stage will use (same role, same frozen name),
    // and skipped when the frozen text was only a substring match (the pools would differ).
    const frozenText = (target.text ?? row.name).trim().toLowerCase();
    const dupes = rows.filter((r) => r.role === row.role && r.name.toLowerCase() === frozenText);
    const nth = dupes.length > 1 ? dupes.findIndex((r) => r.uid === uid) : -1;
    return { ...target, text: target.text ?? row.name, role: row.role, index, ...(nth >= 0 ? { nth } : {}) };
  }

  async locateRef(ref: string): Promise<Target> {
    if (this.collectionObservations.has(ref)) {
      throw new CollectionSelectionError("unsupported", "retain the collection declaration instead of freezing an observation ref");
    }
    const row = await this.referenceRow(ref);
    try {
      // Replay starts with the compact pool. Capture it explicitly so the full-tree
      // selection is re-anchored to current replay ordinals before freezing.
      const raw = await this.captureSnapshot();
      const rows = parseSnapshotRows(raw);
      const matches = rows.filter((candidate) => candidate.uid === row.uid);
      if (matches.length !== 1 || matches[0]!.role !== row.role || matches[0]!.name !== row.name) {
        throw stepError("resolution", "observation ref has no unchanged node in the compact snapshot — take a fresh snapshot");
      }
      const index = rows.filter((candidate) => candidate.role === row.role).findIndex((candidate) => candidate.uid === row.uid);
      const dupes = rows.filter((candidate) => candidate.role === row.role && candidate.name.toLowerCase() === row.name.trim().toLowerCase());
      const nth = dupes.length > 1 ? dupes.findIndex((candidate) => candidate.uid === row.uid) : undefined;
      const target = { text: row.name, role: row.role, index, ...(nth !== undefined ? { nth } : {}) };
      if (resolveTargetUid(rows, target) !== row.uid) {
        throw stepError("resolution", "observation ref has no replayable compact locator — take a fresh snapshot");
      }
      // Capture awaited browser work: reject mutations, page changes, and superseded refs
      // before returning a durable ordinal or publishing the compact cache.
      await this.referenceRow(ref);
      if (this.references.get(ref) !== row) {
        throw stepError("resolution", "observation ref expired before publishing the compact locator");
      }
      this.snapshotCache = raw;
      return target;
    } catch (err) {
      this.invalidateObservation();
      throw err;
    }
  }

  private async referenceRow(ref: string): Promise<SnapshotRow> {
    const row = this.references.get(ref);
    const choice = this.collectionObservations.get(ref)?.choice;
    if (!row) throw stepError("resolution", "unknown or expired observation ref — take a fresh snapshot");
    const page = await this.selectedPage();
    if (page === undefined || page !== this.observedPage) {
      this.invalidateObservation();
      throw stepError("resolution", "observation ref expired: active page continuity is unavailable");
    }
    try {
      await this.hostRoots?.assertNode(row.uid, false, this.observedHostStamp);
      const collection = this.collectionObservations.get(ref);
      if (collection) {
        await collection.validate(row.uid);
        const currentPage = await this.selectedPage();
        if (this.references.get(ref) !== row || this.collectionObservations.get(ref) !== collection ||
            currentPage === undefined || currentPage !== this.observedPage) {
          throw new CollectionSelectionError("stale", "collection observation was superseded during validation");
        }
        await this.hostRoots?.assertStamp(this.observedHostStamp);
        return row;
      }
      if (this.documentObservation) {
        const observation = this.documentObservation;
        await observation.validate(row);
        const currentPage = await this.selectedPage();
        if (this.references.get(ref) !== row || this.documentObservation !== observation ||
            currentPage === undefined || currentPage !== this.observedPage) throw new Error("observation superseded during document validation");
        await this.hostRoots?.assertStamp(this.observedHostStamp);
        return row;
      }
      // Include unnamed peers: role/index counts them as well. These are the captured
      // backend nodes, never a search by text or a reconstruction of implicit ARIA roles.
      const cohort = this.observedRows.filter(candidate => candidate.role === row.role);
      const validateNodes = async (currentCohort?: SnapshotRow[]): Promise<{ connected?: unknown; revision?: unknown }> => {
        const reply = await this.call("evaluate_script", {
          function: `(selected, ...peers) => {
            const state = globalThis[Symbol.for(${JSON.stringify(this.guardKey)})];
            if (!state?.observer || state.overflow) return { connected: false };
            state.retain(state.observer.takeRecords());
            if (state.overflow) return { connected: false };
            const key = ${JSON.stringify(ref)};
            let captured = state.cohorts.get(key);
            if (!captured) {
              if (${currentCohort !== undefined}) return { connected: false };
              const ids = ${JSON.stringify(cohort.map(candidate => candidate.uid))};
              if (peers.length !== ids.length) return { connected: false };
              captured = new Map(ids.map((uid, index) => [uid, peers[index]]));
              state.cohorts.set(key, captured);
            }
            // MCP's compact snapshot can discard verbose-only UID mappings. Retain original
            // cohort DOM objects in this observation, but resolve the selected UID afresh
            // and require that it is still the very same captured backend node.
            const nodes = [...captured.values()];
            // A verbose-only peer can receive a new UID after compact capture. Its fresh UID
            // must resolve to the saved original DOM object at the same cohort position.
            if (${currentCohort !== undefined} &&
                (peers.length !== nodes.length || peers.some((node, index) => node !== nodes[index]))) {
              return { connected: false };
            }
            const connected = selected === captured.get(${JSON.stringify(row.uid)}) &&
              nodes.length > 0 && nodes.every(node =>
                !!node && node.isConnected && node.getRootNode() === document);
            if (!connected) return { connected: false };
            const elements = nodes.map(node => node.nodeType === 3 ? node.parentElement : node);
            const contains = (parent, child) => parent === child || parent.contains?.(child);
            const inside = node => elements.some(element => contains(element, node));
            const ancestor = node => elements.some(element => contains(node, element));
            const tags = new Set(elements.filter(node => node.nodeType === 1).map(node => node.tagName));
            const role = ${JSON.stringify(row.role)};
            const couldJoinCohort = node => {
              if (node.nodeType !== 1) return false;
              // Matching a known cohort tag is conservative, not a tag-to-role calculator.
              // Other ways of acquiring this role are checked in the fresh accessibility tree.
              return [node, ...node.querySelectorAll('*')].some(element =>
                tags.has(element.tagName) || (element.getAttribute('role') || '').split(/\\s+/).includes(role));
            };
            const affectsCohort = record => {
              if (record.type === 'childList') {
                if (inside(record.target)) return true;
                return [...record.removedNodes].some(node => ancestor(node) || couldJoinCohort(node)) ||
                  [...record.addedNodes].some(node => ancestor(node) || couldJoinCohort(node));
              }
              if (inside(record.target) || (record.type === 'attributes' && ancestor(record.target))) return true;
              return record.type === 'attributes' && record.attributeName === 'role' &&
                [record.oldValue || '', record.target.getAttribute('role') || ''].some(value => value.split(/\\s+/).includes(role));
            };
            return { connected: !state.records.some(affectsCohort), revision: state.records.length };
          }`,
          args: [row.uid, ...(currentCohort?.map(candidate => candidate.uid) ??
            (this.capturedReferenceCohorts.has(ref) ? [] : cohort.map(candidate => candidate.uid)))],
        }, "observation");
        const result = extractFirstJsonObject(reply) as { connected?: unknown; revision?: unknown } | undefined;
        if (result?.connected !== true) {
          throw new Error("observed node or its positional cohort changed");
        }
        if (this.references.get(ref) !== row) throw new Error("observation superseded while retaining its cohort");
        this.capturedReferenceCohorts.add(ref);
        return result;
      };
      let validation = await validateNodes();
      if (typeof validation.revision === "number" &&
          validation.revision !== (this.validatedReferenceRevisions.get(ref) ?? 0)) {
        // A sibling's CSS class or an external aria-labelledby target can change a node's
        // accessibility without touching it. Ask the browser for semantics instead of
        // implementing accessible-name/implicit-role inference in this DOM guard.
        const projection = (rows: SnapshotRow[]) => rows
          .filter(candidate => candidate.role === row.role)
          .map(({ role, name }) => ({ role, name }));
        const expected = JSON.stringify(projection(this.observedRows));
        let stable = false;
        // Bound verification work. This admits completed unrelated updates, including updates
        // during compact capture, but still fails closed if every fresh AX capture overlaps
        // another mutation. DOM locality alone cannot prove arbitrary CSS/ARIA effects harmless.
        for (let attempt = 0; attempt < 2; attempt++) {
          const raw = await this.captureSnapshot({ verbose: true });
          const refreshed = parseSnapshotRows(raw).filter(candidate => candidate.role === row.role);
          if (JSON.stringify(projection(refreshed)) !== expected) {
            throw new Error("observed accessibility cohort changed");
          }
          const after = await validateNodes(refreshed);
          if (after.revision === validation.revision) {
            validation = after;
            stable = true;
            break;
          }
          validation = after;
        }
        if (!stable) throw new Error("observation could not validate a stable accessibility cohort");
        if (this.references.get(ref) !== row) throw new Error("observation superseded during accessibility validation");
        this.validatedReferenceRevisions.set(ref, validation.revision as number);
      }
      await this.hostRoots?.assertNode(row.uid, false, this.observedHostStamp);
    } catch (err) {
      this.invalidateObservation();
      if (errorKindOf(err) === "transport" || errorKindOf(err) === "handler") throw err;
      if (choice && err instanceof CollectionSelectionError && err.code === "stale") throw err;
      throw stepError("resolution", `observation ref expired: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (this.references.get(ref) !== row) {
      throw stepError("resolution", "observation ref expired while validating the node");
    }
    return row;
  }

  private async actionUid(target: Target, ref?: string, refreshWatermark = false): Promise<string> {
    if ("collection" in target) {
      validateCollectionTarget(target);
      throw new CollectionSelectionError("unsupported", "resolve collection intent through the step handler before direct dispatch");
    }
    const uid = ref === undefined ? await this.resolveUid(target, refreshWatermark) : (await this.referenceRow(ref)).uid;
    await this.hostRoots?.assertNode(uid, false, ref === undefined ? this.hostRoots.stamp : this.observedHostStamp);
    return uid;
  }

  private async selectedPage(purpose: "ordinary" | "guidance" = "ordinary"): Promise<string | undefined> {
    try {
      // Include the URL as well as the tab ID: navigation can retain the selected tab.
      return (await this.call("list_pages")).match(/^\s*(\d+:[^\n]*\[selected\])\s*$/m)?.[1];
    } catch (err) {
      // Legacy perception keeps candidates without refs; scoped guidance must not
      // count a disconnected browser as another expired decision.
      if (purpose === "guidance" && errorKindOf(err) === "transport") throw err;
      return undefined;
    }
  }

  private invalidateObservation(): void {
    this.observationVersion++;
    this.guidanceClick = undefined;
    this.references.clear();
    this.collectionObservations.clear();
    this.documentObservation = undefined;
    this.validatedReferenceRevisions.clear();
    this.capturedReferenceCohorts.clear();
    this.unguarded.clear();
    this.observedRows = [];
    this.observedRaw = undefined;
    this.observedPage = undefined;
    this.observedHostStamp = undefined;
    this.snapshotCache = undefined;
  }

  private async resolveUid(target: Target, refreshWatermark = false): Promise<string> {
    // `nth` is a position within one pool. The verbose tree adds rows the compact tree collapses (a
    // StaticText under a named control), so a role-less position taken over it can land on a
    // different node than over the compact tree, and which tree a replay used depended only on
    // whether attempt 0 missed (#229). A role-less positional target therefore retries over the
    // compact tree. With a role the added rows never enter the pool, and the verbose retry keeps
    // finding a same-role row MCP omitted from the compact snapshot (a portal option).
    const positional = target.nth !== undefined && !target.role;
    let raw = await this.getSnapshot();
    for (let attempt = 0; ; attempt++) {
      const rows = parseSnapshotRows(raw);
      const uid =
        (target.selector ? await this.resolveSelectorUid(rows, target.selector) : undefined) ??
        (await this.resolveVisible(rows, target));
      if (uid) return uid;
      if (attempt >= RESOLVE_RETRIES) {
        // Retries may outlive the compact nodes. A later decision must capture again,
        // not dispatch a UID that an intervening render removed from MCP's latest mapping.
        this.snapshotCache = undefined;
        throw stepError("resolution", describeResolutionMiss(rows, target));
      }
      await delay(RESOLVE_RETRY_MS);
      // Refresh select's before-open watermark after changes during the retry wait.
      // Capture compact BEFORE verbose: compact can retire verbose-only MCP UIDs,
      // so the resolving capture must remain last before dispatch.
      if (refreshWatermark || positional) {
        this.snapshotCache = undefined;
        raw = await this.getSnapshot();
      }
      // A target discovered in the full tree (notably a portal option) may be omitted by MCP's
      // compact snapshot even when present. Keep this retry local to resolution;
      // the ordinary cache retains the compact pool, refreshed above for select.
      if (!positional) raw = await this.captureSnapshot({ verbose: true });
    }
  }

  /**
   * `resolveTargetUid`, plus a hit test when the name is ambiguous ACROSS roles (#176). That case
   * resolves by tree order today — deliberately, because an a11y wrapper pair (link "X" over
   * StaticText "X") is two rows for one element — but the same shape covers a real failure: a
   * modal's button and a background nav link share a name, and tree order picks the background
   * link, navigating away instead of submitting. `role=dialog` is absent on plenty of real modals,
   * so the reachable candidate is the signal: a backdrop-covered or hidden element fails a
   * center-point hit test, the wrapper pair still answers with its own element's role.
   *
   * The probe reports a ROLE, not an element: the MCP text interface has no uid → DOM mapping, so
   * the answer is fed back through the existing role narrowing instead of joined positionally.
   * Nothing reachable, an unmapped role, or a page that refuses the script leaves the current
   * tree-order behavior untouched (fail-safe), and replay stays model-free either way (invariant #4).
   */
  private async resolveVisible(rows: SnapshotRow[], target: Target): Promise<string | undefined> {
    const candidates = crossRoleCandidates(rows, target);
    if (!candidates.length) return resolveTargetUid(rows, target); // no probe when nothing is ambiguous
    // The document-wide legacy probe must not pick a role from owned UI. With active
    // ownership, measure only the exact same-name nodes already in the sanitized pool.
    const probe = this.hostRoots?.active
      ? await this.hostRoots.reachable(rows.filter(row => row.name.toLowerCase() === target.text!.trim().toLowerCase()))
      : await this.probeReachableRoles(target.text!);
    const role = probedRole(candidates, probe);
    return resolveTargetUid(rows, role ? { ...target, role } : target);
  }

  /** Roles of the same-named elements a center-point hit test actually reaches; [] on any failure. */
  private async probeReachableRoles(
    text: string,
  ): Promise<{ reachable: string[]; occluded: string[]; unknown: string[] }> {
    const strings = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((r): r is string => typeof r === "string") : [];
    try {
      const reply = await this.call("evaluate_script", { function: reachableRolesProbeScript(text) });
      const probe = extractFirstJsonObject(reply) as
        | { reachable?: unknown; occluded?: unknown; unknown?: unknown }
        | undefined;
      return {
        reachable: strings(probe?.reachable),
        occluded: strings(probe?.occluded),
        unknown: strings(probe?.unknown),
      };
    } catch {
      return { reachable: [], occluded: [], unknown: [] };
    }
  }

  /** Resolve a CSS selector to a snapshot uid: read the element's accessible name in-page, then
   * join it back to the a11y snapshot (the MCP text interface has no direct CSS→uid mapping). */
  private async resolveSelectorUid(rows: SnapshotRow[], selector: string): Promise<string | undefined> {
    if (this.hostRoots?.active) return this.hostRoots.selector(rows, selector);
    try {
      const reply = await this.call("evaluate_script", { function: selectorProbeScript(selector) });
      const probe = extractFirstJsonObject(reply) as { name?: unknown } | undefined;
      const name = typeof probe?.name === "string" ? probe.name.trim() : "";
      return name ? resolveTargetUid(rows, { text: name }) : undefined;
    } catch {
      return undefined; // fall through to text/role locators, then self-heal
    }
  }
}

// --- parsers for chrome-devtools-mcp's text output -------------------------------

/** True if MCP's error text says a JS dialog (confirm/alert/prompt) is open and blocking. */
export function isDialogBlocked(text: string): boolean {
  return /open dialog/i.test(text) || /handle_dialog/i.test(text);
}

/** True if an MCP error means a click opened a JS dialog (confirm/alert/prompt) that now blocks. */
export function isOpenDialog(err: unknown): boolean {
  return isDialogBlocked(err instanceof Error ? err.message : String(err));
}

/** `uid=1_3 link "Learn more" …` → {role:"link", name:"Learn more"} for named rows, with form
 * state (#93) parsed from the attribute tail: booleans render bare (`checked`, `disabled` — not
 * the `checkable`/`disableable` capability tokens), strings as `attr="…"`. */
export function parseElements(snapshot: string, actionOutcomes = false): PageElement[] {
  const out: PageElement[] = [];
  for (const line of snapshot.split("\n")) {
    const m = line.match(/uid=\S+\s+(\w+)\s+"([^"]*)"/);
    if (!m || !m[2]!.trim()) continue;
    const el: PageElement = { role: m[1]!, name: m[2]! };
    // Only the tail after the quoted name — a name like "I have checked the box" must not match.
    const tail = line.slice(m.index! + m[0].length);
    if (!actionOutcomes) {
      // Keep legacy listing, prompt and replay assertion semantics when not opted in.
      if (/(?:^|\s)checked="mixed"/.test(tail)) el.checked = "mixed";
      else if (/(?:^|\s)checked(?:\s|$)/.test(tail)) el.checked = true;
      if (/(?:^|\s)disabled(?:\s|$)/.test(tail)) el.disabled = true;
      const value = tail.match(/(?:^|\s)value="([^"]*)"/);
      if (value) el.value = value[1]!;
      out.push(el);
      continue;
    }
    // Parse entire attributes so state words inside a description are not evidence.
    // MCP writes expandable/selectable for both boolean values, then expanded/selected
    // only when true. There is no corresponding capability token for pressed=false.
    const attrs = tail.replace(/ \[selected in the DevTools Elements panel\]$/, "");
    const token = /\s+([\w-]+)(?:="([^"]*)")?(?=\s|$)/y;
    let at = 0;
    while (at < attrs.length) {
      // MCP 1.8 prints string values without escaping their quotes. On a textbox
      // value is the last AX property. Use only the already exposed AX text (which
      // masks passwords); never read a raw input.value into the observation.
      if (/^(textbox|searchbox)$/.test(el.role) && attrs.startsWith(' value="', at) && attrs.endsWith('"')) {
        const text = attrs.slice(at + 8, -1);
        // A later property (e.g. valuemin on a custom control) is ambiguous here.
        if (!/"\s+[\w-]+="/.test(text)) el.value = text;
        break;
      }
      token.lastIndex = at;
      const match = token.exec(attrs);
      if (!match) break; // No resynchronizing inside malformed quoted text.
      at = token.lastIndex;
      const [, key, attr] = match;
      if ((key === "pressed" || key === "checked") && (attr === undefined || attr === "mixed"))
        el[key] = attr === "mixed" ? "mixed" : true;
      if (key === "value" && attr !== undefined) el.value = attr;
      if (attr !== undefined) continue;
      if (key === "checkable") el.checked ??= false;
      if (key === "disableable") el.disabled ??= false;
      if (key === "disabled") el.disabled = true;
      if (key === "selectable") el.selected ??= false;
      if (key === "selected") el.selected = true;
      if (key === "expandable") el.expanded ??= false;
      if (key === "expanded") el.expanded = true;
    }
    out.push(el);
  }
  return out;
}

export interface SnapshotRow {
  uid: string;
  role: string;
  name: string;
}

/** `uid=1_3 link "Learn more" …` → ordered {uid, role, name} rows (the role-adjacent quoted name). */
export function parseSnapshotRows(snapshot: string): SnapshotRow[] {
  const rows: SnapshotRow[] = [];
  for (const line of snapshot.split("\n")) {
    const m = line.match(/uid=(\S+)\s+(\w+)\s+"([^"]*)"/);
    if (m) rows.push({ uid: m[1]!, role: m[2]!, name: m[3]! });
  }
  return rows;
}

/**
 * Multi-locator resolution. Prefers the accessible name (exact over substring, role-aware if
 * known); `nth` addresses the Nth name match when several elements carry the same name (#92).
 * If the name no longer matches, falls back to role + structural index so a renamed control still
 * resolves WITHOUT the LLM — but only when that fallback is unambiguous (P3): with several same-role
 * candidates a reorder would silently select the wrong element, so it yields nothing and lets
 * self-heal pick by intent instead.
 */
export function resolveTargetUid(rows: SnapshotRow[], target: Target): string | undefined {
  const roleOk = (r: SnapshotRow) => !target.role || r.role === target.role;
  if (target.text) {
    const needle = target.text.trim().toLowerCase();
    const exacts = rows.filter((r) => roleOk(r) && r.name.toLowerCase() === needle);
    const subs = rows.filter((r) => roleOk(r) && r.name.trim() !== "" && r.name.toLowerCase().includes(needle));
    if (target.nth !== undefined) {
      // An explicit position among identically-named elements. Out of range (the list shrank or
      // renamed) yields nothing: never guess a neighbor. A substring may name the pool too, but only
      // when its matches are identical to each other; the Nth of differently-named partial matches
      // is a differently-named element, which is a guess (#229).
      const pool = exacts.length ? exacts : new Set(subs.map((r) => r.name.toLowerCase())).size === 1 ? subs : [];
      return pool[target.nth]?.uid;
    }
    // Several exact matches within ONE role is a guess like any other (#127) — the class the
    // (nth=K) prompt markers name. Yield nothing: discovery re-decides with role/nth, replay
    // falls to self-heal. Cross-role multi-matches keep tree-order-first: an a11y tree routinely
    // shows a wrapper pair (link "X" over StaticText "X") where either uid acts on the same thing,
    // and the model can already disambiguate real cross-role duplicates by sending "role".
    if (exacts.length === 1) return exacts[0]!.uid;
    if (exacts.length > 1) {
      return hasSameRoleDupes(exacts) ? undefined : exacts[0]!.uid;
    }
    // Substring fallback only when it's unambiguous — several partial matches is a guess (like the
    // positional guard below), so yield nothing and let self-heal pick by intent instead of mis-clicking.
    if (subs.length === 1) return subs[0]!.uid;
  }
  if (target.role && target.index !== undefined) {
    const sameRole = rows.filter((r) => r.role === target.role);
    // A positional fallback after a name miss is a guess — trust it only when unambiguous.
    if (target.text && sameRole.length > 1) return undefined;
    return sameRole[target.index]?.uid;
  }
  return undefined;
}

/**
 * The distinct roles of the exact name matches that `resolveTargetUid` would settle by TREE ORDER —
 * the cross-role ambiguity it deliberately does not refuse (#127). Empty when the target already
 * says which element it means (`role`/`nth`), when the name resolves without a guess, or when the
 * matches repeat a role (that class is refused, not guessed).
 */
export function crossRoleCandidates(rows: SnapshotRow[], target: Target): string[] {
  if (!target.text || target.role || target.nth !== undefined) return [];
  const needle = target.text.trim().toLowerCase();
  const exacts = rows.filter((r) => r.name.toLowerCase() === needle);
  if (exacts.length < 2 || hasSameRoleDupes(exacts)) return [];
  return [...new Set(exacts.map((r) => r.role))];
}

/**
 * The one role to narrow a cross-role ambiguity by — and only on evidence. Narrowing requires that
 * every candidate role was accounted for by the probe, that none of them is merely unmeasured, and
 * that exactly one is reachable. Anything else abstains and the caller keeps the existing
 * tree-order behavior, which is what this did before #176.
 */
export function probedRole(
  candidates: readonly string[],
  probe: { reachable: readonly string[]; occluded?: readonly string[]; unknown?: readonly string[] },
): string | undefined {
  const { reachable, occluded = [], unknown = [] } = probe;
  // Every candidate must be accounted for. A role the probe placed in no bucket is one it never
  // saw — inside a shadow root or an iframe, named by `aria-labelledby`, or mapped to a role this
  // script spells differently — and "the one I could see" is then a guess, wrong in exactly the
  // case this exists to fix: the real target hidden from the probe, a visible decoy beside it.
  const seen = new Set([...reachable, ...occluded, ...unknown]);
  if (!candidates.every((r) => seen.has(r))) return undefined;
  if (unknown.some((r) => candidates.includes(r))) return undefined;
  const hits = [...new Set(reachable)].filter((r) => candidates.includes(r));
  return hits.length === 1 ? hits[0] : undefined;
}

/**
 * In-page probe over the elements named `text`, sorted by what a center-point hit test can say:
 * `reachable` (the point lands on it), `occluded` (it lands on something else — a backdrop), and
 * `unknown` (below the fold, zero-size, nothing at the point, or scrolled out of its own
 * `overflow` container). The split matters because the driver clicks through puppeteer's `Locator`,
 * which scrolls the target into view first — the window and any clipping ancestor alike — and the
 * a11y snapshot it narrows is unfiltered by viewport. So a control the viewer cannot see right now
 * is still a perfectly good click target, and treating it as unreachable would narrow onto a
 * visible decoy instead. Only being covered where it does sit is evidence. `value` is read for inputs, since `<input type="submit" value="Continue">`
 * is the common modal submit and carries its name nowhere else.
 *
 * All three buckets are returned, including the one the caller then ignores: `occluded` is how the
 * caller tells "the page hid it" from "this probe never saw it". The probe's reach is narrower than
 * the a11y tree in four known ways — it does not enter shadow roots or iframes, its name is a
 * short approximation (no `aria-labelledby`, no `<label for>`, no `alt`), and its role mapping is
 * coarser (`input[type=number]` is `spinbutton` in the tree, `textbox` here). A candidate the probe
 * cannot account for at all lands in none of the buckets, and `probedRole` refuses to narrow on
 * that — which is cheaper and safer than teaching this script to compute accessible names.
 */
export function reachableRolesProbeScript(text: string): string {
  return (
    `() => { const want = ${JSON.stringify(text.trim().toLowerCase())}; ` +
    `const norm = (s) => (s || "").replace(/\\s+/g, " ").trim().toLowerCase(); ` +
    `const named = (el) => norm(el.getAttribute("aria-label") || el.getAttribute("title") || ` +
    `(el.tagName.toLowerCase() === "input" ? el.getAttribute("value") : null) || el.textContent); ` +
    `const roleOf = (el) => { const explicit = el.getAttribute("role"); if (explicit) return explicit.trim(); ` +
    `const tag = el.tagName.toLowerCase(); const type = (el.getAttribute("type") || "").toLowerCase(); ` +
    `if (tag === "a") return el.hasAttribute("href") ? "link" : "generic"; ` +
    `if (tag === "button" || tag === "summary") return "button"; ` +
    `if (tag === "input") { if (type === "checkbox" || type === "radio") return type; ` +
    `return ["submit", "button", "reset", "image"].includes(type) ? "button" : "textbox"; } ` +
    `if (tag === "textarea") return "textbox"; if (tag === "select") return "combobox"; return "generic"; }; ` +
    // "reachable" / "occluded" / "unknown" — the driver clicks through puppeteer's Locator, which
    // scrolls first, so a control below the fold is not unreachable, it is unmeasured. Only a hit
    // test that lands on something ELSE is evidence of occlusion.
    // A candidate whose centre falls outside one of its own scroll containers is clipped, not
    // covered: puppeteer scrolls that container and clicks it. The walk stops before <body>, or a
    // page that scrolls at the root would turn every real occlusion — a modal backdrop lives in the
    // body too — into an abstention.
    `const clippedByOwnBox = (el, x, y) => { ` +
    `if (getComputedStyle(el).position === "fixed") return false; ` +
    `for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) { ` +
    `const st = getComputedStyle(p); ` +
    `if (st.position === "fixed") return false; ` +
    `if (!/(auto|scroll|overlay|hidden)/.test(st.overflowY + " " + st.overflowX)) continue; ` +
    `const b = p.getBoundingClientRect(); ` +
    `if (x < b.left || x > b.right || y < b.top || y > b.bottom) return true; } return false; }; ` +
    `const classify = (el) => { const r = el.getBoundingClientRect(); ` +
    `if (!r.width || !r.height) return "unknown"; ` +
    `const x = r.left + r.width / 2, y = r.top + r.height / 2; ` +
    `if (clippedByOwnBox(el, x, y)) return "unknown"; ` +
    `if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return "unknown"; ` +
    `const top = document.elementFromPoint(x, y); if (!top) return "unknown"; ` +
    `return top === el || el.contains(top) ? "reachable" : "occluded"; }; ` +
    `const buckets = { reachable: [], occluded: [], unknown: [] }; ` +
    `for (const el of document.querySelectorAll("a,button,summary,input,textarea,select,[role]")) { ` +
    `if (named(el) !== want) continue; const bucket = buckets[classify(el)]; const role = roleOf(el); ` +
    `if (!bucket.includes(role)) bucket.push(role); } ` +
    `return buckets; }`
  );
}

/** True when two or more rows share one role — the ambiguity class the resolver refuses (#127). */
function hasSameRoleDupes(rows: SnapshotRow[]): boolean {
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.role)) return true;
    seen.add(r.role);
  }
  return false;
}

/** Why a target failed to resolve — ambiguity is named (with the fix) so a discover failure tells
 * the model HOW to re-decide instead of reading as "element doesn't exist" (#127). */
export function describeResolutionMiss(rows: SnapshotRow[], target: Target): string {
  if (target.text && target.nth === undefined) {
    const needle = target.text.trim().toLowerCase();
    const exacts = rows.filter(
      (r) => (!target.role || r.role === target.role) && r.name.toLowerCase() === needle,
    );
    if (exacts.length > 1 && hasSameRoleDupes(exacts)) {
      const roles = [...new Set(exacts.map((r) => r.role))].join("/");
      return `${exacts.length} elements named "${target.text}" (${roles}) — add "role" (and 0-based "nth" if that role still repeats)`;
    }
  }
  if (target.text && target.nth !== undefined) {
    // nth counts identically-named elements (#229). When none carries the name exactly and the
    // partial matches differ, say which names exist, so the fix is visible.
    const needle = target.text.trim().toLowerCase();
    const roleOk = (r: SnapshotRow) => !target.role || r.role === target.role;
    const exact = rows.some((r) => roleOk(r) && r.name.toLowerCase() === needle);
    const partial = [...new Set(rows.filter((r) => roleOk(r) && r.name.toLowerCase().includes(needle)).map((r) => r.name))];
    if (!exact && partial.length > 1) {
      return `no element named exactly "${target.text}"; "nth" counts identical names, and the partial matches differ: ${partial.map((n) => `"${n}"`).join(", ")}`;
    }
  }
  return `no element matching ${JSON.stringify(target)}`;
}

/** Resolve a uid by accessible name only (exact over substring) — used by the discover snapshot path. */
export function findUidByName(snapshot: string, text: string): string | undefined {
  return resolveTargetUid(parseSnapshotRows(snapshot), { text });
}

/** `reqid=5 GET https://… [200]` → NetworkRequest[]; a non-numeric status (`[pending]` = in-flight) → 0. */
export function parseNetwork(text: string): NetworkRequest[] {
  return networkRows(text).map(row => row.request);
}

/** `msgid=1 [error] message (1 args)` → {type:"error", text:"message"}. */
export function parseConsole(text: string): ConsoleMessage[] {
  const out: ConsoleMessage[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^msgid=\d+\s+\[(\w+)\]\s+(.*)$/);
    if (m) out.push({ type: m[1]!.toLowerCase(), text: m[2]!.replace(/\s*\(\d+ args?\)\s*$/, "").trim() });
  }
  return out;
}

/** Canonicalize a url for comparison: drop a trailing slash and the hash. */
export function normalizeUrl(u: string): string {
  try {
    const url = new URL(u);
    return `${url.origin}${url.pathname.replace(/\/$/, "")}${url.search}`;
  } catch {
    return u.replace(/[/#]+$/, "");
  }
}

/** True only if the page genuinely moved — not just a trailing-slash difference. */
export function isNavigation(initialUrl: string | undefined, finalUrl: string): boolean {
  if (initialUrl === undefined) return true;
  return normalizeUrl(initialUrl) !== normalizeUrl(finalUrl);
}

/** In-page probe returning the selector-matched element's accessible name as JSON (or null). */
export function selectorProbeScript(selector: string): string {
  return (
    `() => { const el = document.querySelector(${JSON.stringify(selector)}); ` +
    `return el ? { name: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim() } : null; }`
  );
}

/** `4: Example Domain (…) [selected]` → page ids [4]. Ids are stable, increasing numbers. */
export function parsePageIds(text: string): number[] {
  return parsePageEntries(text).map((e) => e.id);
}

export interface PageEntry {
  id: number;
  url?: string;
}

/** `2: Example Domain (https://example.com/) [selected]` / `1: about:blank` → {id, url}. */
export function parsePageEntries(text: string): PageEntry[] {
  const out: PageEntry[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+):\s*(.*)$/);
    if (!m) continue;
    const rest = m[2]!;
    const paren = rest.match(/\((https?:\/\/[^)]+)\)/);
    const bare = rest.match(/^(\S+:\S*)/);
    out.push({ id: Number(m[1]), url: paren?.[1] ?? bare?.[1] });
  }
  return out;
}

/** The newest unseen tab that is a real page — a fresh `about:blank`/url-less tab is not a
 * destination to follow (#89), it's a popup shell or a page still initialising. */
export function followableTab(entries: PageEntry[], seen: ReadonlySet<number>): number | undefined {
  const real = entries.filter((e) => !seen.has(e.id) && e.url && e.url !== "about:blank");
  return real.length ? Math.max(...real.map((e) => e.id)) : undefined;
}

/** Only the root of the snapshot attached to this click can identify its document. Do not
 * search AX names or descend into frames if the MCP reply lacks an unambiguous root. */
function clickedDocumentUid(reply: string | undefined): string | undefined {
  const sections = reply?.split(/^## Latest page snapshot\r?\n/m);
  return sections?.length === 2 ? /^uid=(\d+_\d+) RootWebArea\b/.exec(sections[1]!)?.[1] : undefined;
}

/** `2: Example Domain (https://example.com/) [selected]` → 2. */
function selectedPageId(text: string): number | undefined {
  const id = text.match(/^\s*(\d+):[^\n]*\[selected\]\s*$/m)?.[1];
  return id === undefined ? undefined : Number(id);
}

/** `2: Example Domain (https://example.com/) [selected]` → the selected page's url. */
export function parseSelectedUrl(text: string): string | undefined {
  for (const line of text.split("\n")) {
    if (!line.includes("[selected]")) continue;
    const paren = line.match(/\((https?:\/\/[^)]+)\)/);
    if (paren) return paren[1];
    const bare = line.match(/:\s*(\S+)\s*\[selected\]/);
    if (bare) return bare[1];
  }
  return undefined;
}
