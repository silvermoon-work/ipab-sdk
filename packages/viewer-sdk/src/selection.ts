import type { McpAppModelContextParams } from "@ipab/mcp-apps-sdk/view";
import {
  DEFAULT_VIEWER_SELECTION_LABELS,
  extractDomSelectionTarget,
  formatCitationTag,
  formatSelectionModelContext,
  VIEWER_TARGET_ATTR,
  type ViewerSelectionItem,
  type ViewerSelectionLabels,
  type ViewerSelectionPayload,
  type ViewerSelectionSnapshot,
  type ViewerSelectionTarget,
} from "./selection-protocol.js";
import type {
  ViewerCitationDirectiveItem,
  ViewerCitationsDirective,
  ViewerSelectionRegion,
} from "./shared-types.js";

export interface ViewerSelectionRuntime {
  readonly current?: {
    readonly meta?: {
      readonly revision?: number;
      readonly bundle?: { readonly cid?: string };
      readonly citations?: ViewerCitationsDirective | null;
    };
  };
  readonly hostContext?: { readonly theme?: string };
  subscribe?(listener: (state: unknown) => void): () => void;
  subscribeHostContext?(
    listener: (context: { readonly theme?: string }) => void,
  ): () => void;
  scheduleModelContext(
    params: McpAppModelContextParams | null,
    options?: { readonly debounceMs?: number },
  ): Promise<void>;
}

export interface ViewerDomSelectionStrategy {
  readonly type: "dom";
  readonly root?: ParentNode;
  readonly onSelectionsChange?: (items: readonly ViewerSelectionItem[]) => void;
  readonly onPickingChange?: (picking: boolean) => void;
  /**
   * Optional pre-focus navigation hook invoked **before** DOM resolution,
   * scrolling, and highlight/pulse rendering for **both** Citations panel
   * Locate clicks and Agent `set_citations` focus directives.
   *
   * Paginated, tabbed, or collapsible views (such as reveal.js slide decks)
   * should use this hook to reveal or navigate to hidden targets synchronously
   * or asynchronously. `scroll: false` only suppresses `scrollIntoView` and
   * never suppresses this hook.
   *
   * Newer focus requests supersede stale in-flight async hooks, throwing or
   * rejected hooks fail safely without corrupting selection state, and
   * `dispose()` cancels pending focus completions.
   */
  readonly onFocusTarget?: (
    locator: string,
    options: { readonly scroll: boolean },
  ) => void | Promise<void>;
  /**
   * Optional predicate to check whether a citation locator still exists in
   * the underlying document.
   *
   * By default, `syncDom()` **preserves** citations whose DOM elements are
   * not currently mounted (e.g., paginated slides, multi-page wikis,
   * collapsed trees, virtual lists), only skipping their overlay highlight
   * while unmounted.
   *
   * Supply `isTargetValid` to prune citations whose targets have genuinely
   * been removed from the underlying document.
   */
  readonly isTargetValid?: (locator: string) => boolean;
  /**
   * Optional predicate controlling whether a matched DOM target's highlight
   * box and `[N]` badge should be rendered on the current page/view.
   * Returning `false` hides the overlay highlight without removing the
   * citation from the list. Call `controller.syncDom()` after page/tab
   * switches to refresh overlays.
   */
  readonly isTargetVisible?: (locator: string, element: Element) => boolean;
}

export interface ViewerCustomSelectionStrategy {
  readonly type: "custom";
  readonly onPickingChange?: (picking: boolean) => void;
  readonly onFocusTarget?: (
    locator: string,
    options?: { readonly scroll: boolean },
  ) => void | Promise<void>;
  readonly onSelectionsChange?: (items: readonly ViewerSelectionItem[]) => void;
}

export type ViewerSelectionStrategy =
  ViewerDomSelectionStrategy | ViewerCustomSelectionStrategy;

export type ViewerSelectionPosition =
  "bottom-right" | "bottom-left" | "top-right" | "top-left";

export type ViewerSelectionTheme = "auto" | "light" | "dark";

/** Custom z-index layers for the Shadow DOM selection UI (`overlay` for highlight boxes & `[N]` badges; `dock` for the floating FAB & Citations panel). */
export interface ViewerSelectionZIndex {
  /** Z-index for the highlight boxes and `[N]` ref badges overlay (defaults to `2147483646`). */
  readonly overlay?: number;
  /** Z-index for the floating FAB and Citations panel dock (defaults to `2147483647`). */
  readonly dock?: number;
}

export interface MountViewerSelectionOptions {
  readonly strategy: ViewerSelectionStrategy;
  readonly host?: Element;
  readonly document?: Document;
  readonly window?: Window;
  readonly position?: ViewerSelectionPosition;
  /**
   * Color theme for the Citations UI (defaults to `"auto"`).
   * - `"auto"`: follows `runtime.hostContext?.theme` (when `"light"` or `"dark"`,
   *   including live updates via `runtime.subscribeHostContext`), falling back
   *   to `@media (prefers-color-scheme: dark)` when no explicit host theme is supplied.
   * - `"light"` / `"dark"`: forces the Citations UI to light or dark theme
   *   regardless of host or OS preference.
   */
  readonly theme?: ViewerSelectionTheme;
  /** Whether users can drag the floating Citations button or panel header to reposition it within the viewport (defaults to `true`). */
  readonly draggable?: boolean;
  readonly zIndex?: ViewerSelectionZIndex;
  readonly labels?: Partial<ViewerSelectionLabels>;
  readonly debounceMs?: number;
  readonly formatContext?: (
    snapshot: ViewerSelectionPayload,
  ) => McpAppModelContextParams | null;
}

export interface ViewerSelectionController {
  getSnapshot(): ViewerSelectionSnapshot;
  setPicking(active: boolean): void;
  setExpanded(expanded: boolean): void;
  setTheme(theme: ViewerSelectionTheme): void;
  toggleTarget(target: ViewerSelectionTarget): boolean;
  addTarget(target: ViewerSelectionTarget): void;
  removeTarget(locator: string): void;
  setTargets(targets: readonly ViewerSelectionTarget[]): void;
  copyReference(locatorOrRef: string | number): Promise<boolean>;
  clear(): void;
  syncDom(): void;
  dispose(): void;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const DRAG_THRESHOLD_PX = 5;
const DOCK_VIEWPORT_MARGIN_PX = 8;

interface SvgIconSpec {
  readonly paths: readonly string[];
  readonly circles?: readonly {
    readonly cx: string;
    readonly cy: string;
    readonly r: string;
  }[];
}

const ICONS = {
  target: {
    circles: [{ cx: "8", cy: "8", r: "4.5" }],
    paths: ["M8 1.5v2.2M8 12.3v2.2M1.5 8h2.2M12.3 8h2.2"],
  },
  crosshair: {
    paths: ["M3 3l4.2 10.2 1.6-3.7 3.7-1.6L3 3z", "M9.5 9.5L13 13"],
  },
  trash: {
    paths: [
      "M2.5 4.2h11",
      "M5.8 4.2V2.8c0-.4.3-.8.8-.8h2.8c.5 0 .8.4.8.8v1.4",
      "M4.2 4.2l.6 8.8c0 .5.4.8.9.8h4.6c.5 0 .9-.3.9-.8l.6-8.8",
    ],
  },
  close: {
    paths: ["M4 4l8 8M12 4l-8 8"],
  },
  arrowUp: {
    paths: ["M8 12.5V3.5", "M4.5 7L8 3.5 11.5 7"],
  },
} as const satisfies Record<string, SvgIconSpec>;

function createIcon(doc: Document, spec: SvgIconSpec): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "15");
  svg.setAttribute("height", "15");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  if ("circles" in spec) {
    for (const c of spec.circles) {
      const circle = doc.createElementNS(SVG_NS, "circle");
      circle.setAttribute("cx", c.cx);
      circle.setAttribute("cy", c.cy);
      circle.setAttribute("r", c.r);
      svg.appendChild(circle);
    }
  }
  for (const d of spec.paths) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

function createStyles(
  position: ViewerSelectionPosition,
  zIndex?: ViewerSelectionZIndex,
): string {
  const overlayZIndex = zIndex?.overlay ?? 2147483646;
  const dockZIndex = zIndex?.dock ?? 2147483647;
  const dockPos =
    position === "bottom-left"
      ? "bottom: 16px; left: 16px; align-items: flex-start;"
      : position === "top-right"
        ? "top: 16px; right: 16px; align-items: flex-end; flex-direction: column-reverse;"
        : position === "top-left"
          ? "top: 16px; left: 16px; align-items: flex-start; flex-direction: column-reverse;"
          : "bottom: 16px; right: 16px; align-items: flex-end;";

  const darkVars = `
  --ipab-sel-bg: #18181b;
  --ipab-sel-surface: #27272a;
  --ipab-sel-fg: #f4f4f5;
  --ipab-sel-muted: #a1a1aa;
  --ipab-sel-border: rgba(255, 255, 255, 0.22);
  --ipab-sel-accent: #3b82f6;
  --ipab-sel-accent-soft: rgba(59, 130, 246, 0.22);
  --ipab-sel-accent-fg: #ffffff;
  --ipab-sel-danger: #f87171;
  --ipab-sel-danger-bg: rgba(248, 113, 113, 0.14);
  --ipab-sel-shadow: 0 14px 36px rgba(0, 0, 0, 0.55), 0 4px 12px rgba(0, 0, 0, 0.4);
  --ipab-sel-float-shadow: 0 16px 40px rgba(0, 0, 0, 0.65), 0 6px 16px rgba(0, 0, 0, 0.48), 0 0 0 1px rgba(255, 255, 255, 0.12);
  --ipab-sel-float-shadow-hover: 0 20px 48px rgba(0, 0, 0, 0.72), 0 8px 20px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(59, 130, 246, 0.45);`;

  return `
:host {
  all: initial;
  --ipab-sel-bg: #ffffff;
  --ipab-sel-surface: #f5f6f8;
  --ipab-sel-fg: #18181b;
  --ipab-sel-muted: #64748b;
  --ipab-sel-border: rgba(15, 23, 42, 0.18);
  --ipab-sel-accent: #2563eb;
  --ipab-sel-accent-soft: rgba(37, 99, 235, 0.14);
  --ipab-sel-accent-fg: #ffffff;
  --ipab-sel-danger: #dc2626;
  --ipab-sel-danger-bg: rgba(220, 38, 38, 0.1);
  --ipab-sel-shadow: 0 12px 30px rgba(15, 23, 42, 0.2), 0 3px 10px rgba(15, 23, 42, 0.12);
  --ipab-sel-float-shadow: 0 14px 36px rgba(15, 23, 42, 0.24), 0 4px 12px rgba(15, 23, 42, 0.14), 0 0 0 1px rgba(15, 23, 42, 0.06);
  --ipab-sel-float-shadow-hover: 0 18px 42px rgba(15, 23, 42, 0.28), 0 6px 16px rgba(15, 23, 42, 0.18), 0 0 0 1px rgba(37, 99, 235, 0.28);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: var(--ipab-sel-fg);
}
:host([data-theme="dark"]) {${darkVars}
}
@media (prefers-color-scheme: dark) {
  :host(:not([data-theme="light"])) {${darkVars}
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.overlay {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: ${String(overlayZIndex)};
}
.box {
  position: fixed;
  border-radius: 4px;
  pointer-events: none;
}
.box-selected {
  border: 2px solid var(--ipab-sel-accent);
  background: var(--ipab-sel-accent-soft);
}
.box-ref-badge {
  position: fixed;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--ipab-sel-accent);
  color: var(--ipab-sel-accent-fg);
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  box-shadow: var(--ipab-sel-shadow);
  pointer-events: none;
}
.box-hover {
  border: 2px dashed var(--ipab-sel-accent);
  background: rgba(37, 99, 235, 0.08);
}
.box-pulse {
  border: 2px solid var(--ipab-sel-accent);
  box-shadow: 0 0 0 4px var(--ipab-sel-accent-soft);
}
.hover-pill {
  position: fixed;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--ipab-sel-accent);
  color: var(--ipab-sel-accent-fg);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.3;
  white-space: nowrap;
  box-shadow: var(--ipab-sel-shadow);
  pointer-events: none;
}
.parent-btn {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.22);
  color: var(--ipab-sel-accent-fg);
  cursor: pointer;
}
.parent-btn:hover { background: rgba(255, 255, 255, 0.34); }
.dock {
  position: fixed;
  z-index: ${String(dockZIndex)};
  display: flex;
  flex-direction: column;
  gap: 8px;
  ${dockPos}
}
.dock[data-draggable="true"] .fab,
.dock[data-draggable="true"] .header {
  touch-action: none;
  user-select: none;
}
.dock[data-draggable="true"] .header {
  cursor: grab;
}
.dock[data-dragging="true"] .fab,
.dock[data-dragging="true"] .header {
  cursor: grabbing;
}
.dock[data-dragging="true"] .fab,
.dock[data-dragging="true"] .panel {
  box-shadow: var(--ipab-sel-float-shadow-hover);
}
.dock[data-dragging="true"] .fab {
  transform: scale(1.03);
}
.fab {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 40px;
  height: 40px;
  padding: 0 11px;
  border: 1px solid var(--ipab-sel-border);
  border-radius: 999px;
  background: var(--ipab-sel-bg);
  color: var(--ipab-sel-fg);
  box-shadow: var(--ipab-sel-float-shadow);
  cursor: pointer;
  transition: transform 120ms ease, border-color 120ms ease, box-shadow 120ms ease;
}
.fab:hover {
  border-color: var(--ipab-sel-accent);
  transform: translateY(-1px);
  box-shadow: var(--ipab-sel-float-shadow-hover);
}
.fab[data-picking="true"] {
  background: var(--ipab-sel-accent);
  color: var(--ipab-sel-accent-fg);
  border-color: var(--ipab-sel-accent);
  box-shadow: 0 0 0 4px var(--ipab-sel-accent-soft), var(--ipab-sel-float-shadow);
}
.badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--ipab-sel-accent);
  color: var(--ipab-sel-accent-fg);
  font-size: 11px;
  font-weight: 600;
}
.fab[data-picking="true"] .badge {
  background: rgba(255, 255, 255, 0.24);
  color: var(--ipab-sel-accent-fg);
}
.panel {
  width: 320px;
  max-width: calc(100vw - 32px);
  max-height: 360px;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--ipab-sel-border);
  border-radius: 12px;
  background: var(--ipab-sel-bg);
  color: var(--ipab-sel-fg);
  box-shadow: var(--ipab-sel-float-shadow);
  overflow: hidden;
  transition: box-shadow 120ms ease;
}
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--ipab-sel-border);
  background: var(--ipab-sel-surface);
}
.count {
  font-size: 12px;
  font-weight: 600;
  color: var(--ipab-sel-muted);
}
.actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--ipab-sel-fg);
  cursor: pointer;
}
.icon-btn:hover:not(:disabled) {
  background: var(--ipab-sel-surface);
  border-color: var(--ipab-sel-border);
}
.icon-btn[aria-pressed="true"] {
  background: var(--ipab-sel-accent);
  color: var(--ipab-sel-accent-fg);
}
.icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.list {
  flex: 1 1 auto;
  min-height: 44px;
  max-height: 240px;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.empty {
  padding: 12px 8px;
  text-align: center;
  font-size: 12px;
  color: var(--ipab-sel-muted);
}
.item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 7px;
  border: 1px solid var(--ipab-sel-border);
  border-radius: 8px;
  background: var(--ipab-sel-surface);
}
.item[data-focused="true"] {
  border-color: var(--ipab-sel-accent);
  background: var(--ipab-sel-accent-soft);
}
.item-focus {
  flex: 1 1 auto;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.item-focus:hover .item-label {
  color: var(--ipab-sel-accent);
}
.ref-badge {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--ipab-sel-accent);
  color: var(--ipab-sel-accent-fg);
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
}
.item-label {
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kind-pill {
  flex: 0 0 auto;
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--ipab-sel-accent-soft);
  color: var(--ipab-sel-accent);
  font-size: 10px;
  font-weight: 600;
}
.hint {
  padding: 6px 10px;
  border-top: 1px solid var(--ipab-sel-border);
  background: var(--ipab-sel-surface);
  color: var(--ipab-sel-muted);
  font-size: 11px;
  line-height: 1.35;
}
`;
}

function normalizeTheme(value: unknown): "light" | "dark" | null {
  if (value === "dark" || value === "light") return value;
  return null;
}

function readRevision(state: unknown): number | null {
  if (state === null || typeof state !== "object") return null;
  const meta = (state as { readonly meta?: unknown }).meta;
  if (meta === null || typeof meta !== "object") return null;
  const revision = (meta as { readonly revision?: unknown }).revision;
  return typeof revision === "number" && Number.isFinite(revision)
    ? revision
    : null;
}

function readBundleCid(state: unknown): string | null {
  if (state === null || typeof state !== "object") return null;
  const meta = (state as { readonly meta?: unknown }).meta;
  if (meta === null || typeof meta !== "object") return null;
  const bundle = (meta as { readonly bundle?: unknown }).bundle;
  if (bundle === null || typeof bundle !== "object") return null;
  const cid = (bundle as { readonly cid?: unknown }).cid;
  return typeof cid === "string" && cid.length > 0 ? cid : null;
}

function readCitationsDirective(
  state: unknown,
): ViewerCitationsDirective | null {
  if (state === null || typeof state !== "object") return null;
  const meta = (state as { readonly meta?: unknown }).meta;
  if (meta === null || typeof meta !== "object") return null;
  const citations = (meta as { readonly citations?: unknown }).citations;
  if (citations === null || typeof citations !== "object") return null;
  const seq = (citations as { readonly seq?: unknown }).seq;
  const rawCitations = (citations as { readonly citations?: unknown })
    .citations;
  if (
    typeof seq !== "number" ||
    !Number.isFinite(seq) ||
    (rawCitations !== undefined && !Array.isArray(rawCitations))
  ) {
    return null;
  }
  return citations as ViewerCitationsDirective;
}

interface ClipBounds {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

interface ClippedRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

const OVERFLOW_CLIP_VALUES = new Set(["hidden", "clip", "scroll", "auto"]);

function isJsdomZeroRect(rect: ClippedRect): boolean {
  return (
    rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0
  );
}

function resolveTargetRect(
  elementRect: DOMRect,
  region?: ViewerSelectionRegion,
): ClippedRect {
  if (!region || isJsdomZeroRect(elementRect)) {
    return {
      left: elementRect.left,
      top: elementRect.top,
      right: elementRect.right,
      bottom: elementRect.bottom,
      width: elementRect.width,
      height: elementRect.height,
    };
  }
  const left =
    region.unit === "px"
      ? elementRect.left + region.x
      : elementRect.left + region.x * elementRect.width;
  const top =
    region.unit === "px"
      ? elementRect.top + region.y
      : elementRect.top + region.y * elementRect.height;
  const width =
    region.unit === "px" ? region.width : region.width * elementRect.width;
  const height =
    region.unit === "px" ? region.height : region.height * elementRect.height;
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

function clipRectToBounds(
  rect: ClippedRect,
  bounds: ClipBounds,
): ClippedRect | null {
  if (isJsdomZeroRect(rect)) {
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    };
  }
  const left = Math.max(rect.left, bounds.left);
  const top = Math.max(rect.top, bounds.top);
  const right = Math.min(rect.right, bounds.right);
  const bottom = Math.min(rect.bottom, bounds.bottom);
  if (right <= left || bottom <= top) {
    return null;
  }
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

function cloneRegion(region: ViewerSelectionRegion): ViewerSelectionRegion {
  return {
    x: region.x,
    y: region.y,
    width: region.width,
    height: region.height,
    ...(region.unit !== undefined ? { unit: region.unit } : {}),
  };
}

function cloneSelectionItem(item: ViewerSelectionItem): ViewerSelectionItem {
  return {
    ...item,
    ...(item.region ? { region: cloneRegion(item.region) } : {}),
  };
}

function isRegionSame(
  a: ViewerSelectionRegion | undefined,
  b: ViewerSelectionRegion | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    a.unit === b.unit
  );
}

function isTargetSame(
  a: ViewerSelectionTarget,
  b: ViewerSelectionTarget,
): boolean {
  return (
    a.locator === b.locator &&
    a.label === b.label &&
    a.kind === b.kind &&
    a.excerpt === b.excerpt &&
    isRegionSame(a.region, b.region)
  );
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

/**
 * Mounts the Shadow DOM citations overlay, floating FAB, and Citations panel for a Viewer View.
 *
 * Same-bundle revision updates preserve surviving citations (keeping unmounted
 * DOM targets unless pruned via `isTargetValid`), while `load_bundle` to a new
 * `bundle.cid` auto-clears stale citations.
 */
export function mountViewerSelection(
  runtime: ViewerSelectionRuntime,
  options: MountViewerSelectionOptions,
): ViewerSelectionController {
  const globals = globalThis as unknown as {
    readonly document?: Document;
    readonly window?: Window;
  };
  const rawDoc = options.document ?? globals.document;
  const win = options.window ?? globals.window;
  if (!rawDoc) {
    throw new Error("Viewer selection requires a browser document.");
  }
  const doc: Document = rawDoc;

  const hostParent = options.host ?? doc.body;
  const labels: ViewerSelectionLabels = {
    ...DEFAULT_VIEWER_SELECTION_LABELS,
    ...options.labels,
  };
  const position: ViewerSelectionPosition = options.position ?? "bottom-right";
  const draggable = options.draggable !== false;
  const formatContext = options.formatContext ?? formatSelectionModelContext;
  const strategy = options.strategy;
  const domRoot: ParentNode =
    strategy.type === "dom" ? (strategy.root ?? doc) : doc;

  let picking = false;
  let expanded = false;
  let disposed = false;
  let themeOption: ViewerSelectionTheme = options.theme ?? "auto";
  let hostTheme: "light" | "dark" | null = normalizeTheme(
    runtime.hostContext?.theme,
  );
  let nextRef = 1;
  let lastDirectiveSeq = 0;
  let revision: number | null = readRevision(runtime.current);
  let bundleCid: string | null = readBundleCid(runtime.current);
  let items: ViewerSelectionItem[] = [];
  let focusedLocator: string | null = null;
  let focusRequestSeq = 0;
  let hoveredElement: Element | null = null;
  let pulseElement: Element | null = null;
  let pulseLocator: string | null = null;
  let pulseTimer: ReturnType<typeof setTimeout> | undefined;

  // Build Shadow DOM host and UI shell
  const hostEl = doc.createElement("div");
  hostEl.setAttribute("data-ipab-selection-host", "");
  const shadow = hostEl.attachShadow({ mode: "open" });

  function applyTheme(): void {
    const resolved = themeOption === "auto" ? hostTheme : themeOption;
    if (resolved) {
      hostEl.setAttribute("data-theme", resolved);
    } else {
      hostEl.removeAttribute("data-theme");
    }
  }
  applyTheme();

  const styleEl = doc.createElement("style");
  styleEl.textContent = createStyles(position, options.zIndex);
  shadow.appendChild(styleEl);

  const overlayEl = doc.createElement("div");
  overlayEl.className = "overlay";
  shadow.appendChild(overlayEl);

  const dockEl = doc.createElement("div");
  dockEl.className = "dock";
  if (draggable) {
    dockEl.setAttribute("data-draggable", "true");
  }
  shadow.appendChild(dockEl);

  const panelEl = doc.createElement("div");
  panelEl.className = "panel";
  panelEl.hidden = true;
  dockEl.appendChild(panelEl);

  const headerEl = doc.createElement("div");
  headerEl.className = "header";
  panelEl.appendChild(headerEl);

  const countEl = doc.createElement("span");
  countEl.className = "count";
  headerEl.appendChild(countEl);

  const actionsEl = doc.createElement("div");
  actionsEl.className = "actions";
  headerEl.appendChild(actionsEl);

  const pickBtn = doc.createElement("button");
  pickBtn.type = "button";
  pickBtn.className = "icon-btn";
  pickBtn.setAttribute("data-action", "pick");
  pickBtn.appendChild(createIcon(doc, ICONS.crosshair));
  actionsEl.appendChild(pickBtn);

  const clearBtn = doc.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "icon-btn";
  clearBtn.setAttribute("data-action", "clear");
  clearBtn.setAttribute("aria-label", labels.clearAll);
  clearBtn.title = labels.clearAll;
  clearBtn.appendChild(createIcon(doc, ICONS.trash));
  actionsEl.appendChild(clearBtn);

  const closeBtn = doc.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-btn";
  closeBtn.setAttribute("data-action", "close");
  closeBtn.setAttribute("aria-label", labels.closePanel);
  closeBtn.title = labels.closePanel;
  closeBtn.appendChild(createIcon(doc, ICONS.close));
  actionsEl.appendChild(closeBtn);

  const listEl = doc.createElement("div");
  listEl.className = "list";
  panelEl.appendChild(listEl);

  const hintEl = doc.createElement("div");
  hintEl.className = "hint";
  hintEl.setAttribute("data-role", "usage-hint");
  hintEl.textContent = labels.usageHint;
  hintEl.hidden = true;
  panelEl.appendChild(hintEl);

  const fabBtn = doc.createElement("button");
  fabBtn.type = "button";
  fabBtn.className = "fab";
  fabBtn.setAttribute("data-action", "toggle-panel");
  fabBtn.setAttribute("aria-label", labels.togglePanel);
  fabBtn.title = labels.togglePanel;
  fabBtn.appendChild(createIcon(doc, ICONS.target));

  const badgeEl = doc.createElement("span");
  badgeEl.className = "badge";
  badgeEl.hidden = true;
  fabBtn.appendChild(badgeEl);
  dockEl.appendChild(fabBtn);

  hostParent.appendChild(hostEl);

  const itemRows = new Map<
    string,
    {
      readonly row: HTMLDivElement;
      readonly focusBtn: HTMLButtonElement;
      readonly refBadgeEl: HTMLSpanElement;
      readonly labelEl: HTMLSpanElement;
      readonly kindEl: HTMLSpanElement;
    }
  >();

  function getPayload(): ViewerSelectionPayload {
    return {
      revision,
      bundleCid,
      items: items.map(cloneSelectionItem),
    };
  }

  function getSnapshot(): ViewerSelectionSnapshot {
    return {
      ...getPayload(),
      picking,
      expanded,
    };
  }

  function syncModelContext(immediate = false): Promise<void> {
    if (disposed) return Promise.resolve();
    const params = formatContext(getPayload());
    const debounceMs = immediate ? 0 : options.debounceMs;
    return runtime
      .scheduleModelContext(
        params,
        debounceMs !== undefined ? { debounceMs } : undefined,
      )
      .catch(() => {
        /* Model context sync failures must not break selection UI. */
      });
  }

  function notifySelectionsChanged(): void {
    strategy.onSelectionsChange?.(items.map(cloneSelectionItem));
  }

  async function copyReference(
    locatorOrRef: string | number,
  ): Promise<boolean> {
    if (isDisposed()) return false;
    const item =
      typeof locatorOrRef === "number"
        ? items.find((entry) => entry.ref === locatorOrRef)
        : items.find((entry) => entry.locator === locatorOrRef);
    if (!item) return false;

    const nav = (win?.navigator ?? globalThis.navigator) as
      | {
          readonly clipboard?: {
            readonly writeText?: (text: string) => Promise<void>;
          };
        }
      | undefined;
    const writeText = nav?.clipboard?.writeText;
    if (typeof writeText !== "function") {
      return false;
    }

    try {
      await writeText.call(nav?.clipboard, formatCitationTag(item.ref));
    } catch {
      return false;
    }

    return true;
  }

  function isInsideHost(event: Event): boolean {
    if (typeof event.composedPath === "function") {
      if (event.composedPath().includes(hostEl)) return true;
    }
    const target = event.target;
    return target instanceof Node && hostEl.contains(target);
  }

  function isWithinRoot(el: Element): boolean {
    if (domRoot === doc) return true;
    return domRoot.contains(el);
  }

  function findTargetElement(start: EventTarget | null): Element | null {
    if (!(start instanceof Node)) return null;
    let current: Element | null =
      start instanceof Element ? start : start.parentElement;
    while (current !== null) {
      if (!isWithinRoot(current)) return null;
      if (
        current.hasAttribute(VIEWER_TARGET_ATTR) &&
        extractDomSelectionTarget(current) !== null
      ) {
        return current;
      }
      current = current.parentElement;
    }
    return null;
  }

  function findParentTargetElement(el: Element): Element | null {
    let current = el.parentElement;
    while (current !== null) {
      if (!isWithinRoot(current)) return null;
      if (
        current.hasAttribute(VIEWER_TARGET_ATTR) &&
        extractDomSelectionTarget(current) !== null
      ) {
        return current;
      }
      current = current.parentElement;
    }
    return null;
  }

  function queryDomTargets(): Map<
    string,
    { readonly element: Element; readonly target: ViewerSelectionTarget }
  > {
    const map = new Map<
      string,
      { readonly element: Element; readonly target: ViewerSelectionTarget }
    >();
    const nodes = domRoot.querySelectorAll(`[${VIEWER_TARGET_ATTR}]`);
    for (const node of nodes) {
      const target = extractDomSelectionTarget(node);
      if (target && !map.has(target.locator)) {
        map.set(target.locator, { element: node, target });
      }
    }
    return map;
  }

  function getViewportSize(): {
    readonly width: number;
    readonly height: number;
  } {
    const width =
      win && win.innerWidth > 0
        ? win.innerWidth
        : doc.documentElement.clientWidth;
    const height =
      win && win.innerHeight > 0
        ? win.innerHeight
        : doc.documentElement.clientHeight;
    return { width, height };
  }

  function computeVisibleClipRect(element: Element): ClipBounds {
    const { width: viewportWidth, height: viewportHeight } = getViewportSize();
    const clip: ClipBounds = {
      top: 0,
      left: 0,
      right: viewportWidth,
      bottom: viewportHeight,
    };

    const getStyle = win ? win.getComputedStyle.bind(win) : undefined;
    if (!getStyle) return clip;

    let ancestor = element.parentElement;
    while (ancestor && ancestor !== doc.documentElement) {
      const style = getStyle(ancestor);
      const ox = style.overflowX || style.overflow;
      const oy = style.overflowY || style.overflow;
      const clipX = OVERFLOW_CLIP_VALUES.has(ox);
      const clipY = OVERFLOW_CLIP_VALUES.has(oy);
      if (clipX || clipY) {
        const aRect = ancestor.getBoundingClientRect();
        if (!isJsdomZeroRect(aRect)) {
          if (clipX) {
            clip.left = Math.max(clip.left, aRect.left);
            clip.right = Math.min(clip.right, aRect.right);
          }
          if (clipY) {
            clip.top = Math.max(clip.top, aRect.top);
            clip.bottom = Math.min(clip.bottom, aRect.bottom);
          }
        }
      }
      ancestor = ancestor.parentElement;
    }

    return clip;
  }

  function appendRectBox(rect: ClippedRect, className: string): void {
    const box = doc.createElement("div");
    box.className = `box ${className}`;
    box.style.left = `${String(rect.left)}px`;
    box.style.top = `${String(rect.top)}px`;
    box.style.width = `${String(rect.width)}px`;
    box.style.height = `${String(rect.height)}px`;
    overlayEl.appendChild(box);
  }

  function isElementVisiblyRendered(element: Element): boolean {
    const getStyle = win ? win.getComputedStyle.bind(win) : undefined;
    let current: Element | null = element;
    while (current !== null) {
      if (
        current.hasAttribute("hidden") ||
        current.hasAttribute("inert") ||
        current.getAttribute("aria-hidden") === "true"
      ) {
        return false;
      }
      if (getStyle) {
        const style = getStyle(current);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          style.opacity === "0"
        ) {
          return false;
        }
      }
      current = current.parentElement;
    }
    return true;
  }

  function shouldRenderTargetOverlay(
    locator: string,
    element: Element,
  ): boolean {
    if (
      strategy.type === "dom" &&
      strategy.isTargetVisible &&
      !strategy.isTargetVisible(locator, element)
    ) {
      return false;
    }
    return isElementVisiblyRendered(element);
  }

  function renderOverlay(): void {
    overlayEl.textContent = "";
    if (disposed || strategy.type !== "dom") return;

    if (picking || expanded) {
      const domMap = queryDomTargets();
      for (const item of items) {
        const entry = domMap.get(item.locator);
        if (entry) {
          if (!shouldRenderTargetOverlay(item.locator, entry.element)) {
            continue;
          }
          const bounds = computeVisibleClipRect(entry.element);
          const targetRect = resolveTargetRect(
            entry.element.getBoundingClientRect(),
            item.region,
          );
          const clipped = clipRectToBounds(targetRect, bounds);
          if (!clipped) continue;
          appendRectBox(clipped, "box-selected");
          const refBadge = doc.createElement("div");
          refBadge.className = "box-ref-badge";
          refBadge.textContent = formatCitationTag(item.ref);
          refBadge.style.left = `${String(Math.max(bounds.left + 2, clipped.left))}px`;
          refBadge.style.top = `${String(Math.max(bounds.top + 2, clipped.top - 9))}px`;
          overlayEl.appendChild(refBadge);
        }
      }
    }

    if (pulseElement && isWithinRoot(pulseElement)) {
      if (
        pulseLocator === null ||
        shouldRenderTargetOverlay(pulseLocator, pulseElement)
      ) {
        const bounds = computeVisibleClipRect(pulseElement);
        const matchedItem =
          pulseLocator !== null
            ? items.find((item) => item.locator === pulseLocator)
            : undefined;
        const pulseRect = resolveTargetRect(
          pulseElement.getBoundingClientRect(),
          matchedItem?.region,
        );
        const clipped = clipRectToBounds(pulseRect, bounds);
        if (clipped) {
          appendRectBox(clipped, "box-pulse");
        }
      }
    }

    if (picking && hoveredElement && isWithinRoot(hoveredElement)) {
      const hoveredTarget = extractDomSelectionTarget(hoveredElement);
      if (
        hoveredTarget &&
        shouldRenderTargetOverlay(hoveredTarget.locator, hoveredElement)
      ) {
        const bounds = computeVisibleClipRect(hoveredElement);
        const clipped = clipRectToBounds(
          hoveredElement.getBoundingClientRect(),
          bounds,
        );
        if (clipped) {
          appendRectBox(clipped, "box-hover");

          const pill = doc.createElement("div");
          pill.className = "hover-pill";
          pill.style.left = `${String(Math.max(bounds.left + 2, clipped.left))}px`;
          pill.style.top = `${String(Math.max(bounds.top + 2, clipped.top - 24))}px`;

          const pillText = doc.createElement("span");
          pillText.textContent = hoveredTarget.label;
          pill.appendChild(pillText);

          const parentEl = findParentTargetElement(hoveredElement);
          if (parentEl) {
            const parentTarget = extractDomSelectionTarget(parentEl);
            if (parentTarget) {
              const parentBtn = doc.createElement("button");
              parentBtn.type = "button";
              parentBtn.className = "parent-btn";
              parentBtn.setAttribute("data-action", "select-parent");
              parentBtn.setAttribute("aria-label", labels.selectParent);
              parentBtn.title = `${labels.selectParent}: ${parentTarget.label}`;
              parentBtn.appendChild(createIcon(doc, ICONS.arrowUp));
              parentBtn.addEventListener("click", (event) => {
                event.preventDefault();
                event.stopPropagation();
                hoveredElement = parentEl;
                toggleTarget(parentTarget);
              });
              pill.appendChild(parentBtn);
            }
          }

          overlayEl.appendChild(pill);
        }
      }
    }
  }

  function updateFocusedRowAttributes(): void {
    for (const [locator, entry] of itemRows) {
      entry.row.setAttribute(
        "data-focused",
        String(locator === focusedLocator),
      );
    }
  }

  function createItemRow(item: ViewerSelectionItem) {
    const tag = formatCitationTag(item.ref);
    const row = doc.createElement("div");
    row.className = "item";
    row.setAttribute("data-locator", item.locator);
    row.setAttribute("data-ref", String(item.ref));
    row.setAttribute("data-focused", String(item.locator === focusedLocator));

    const focusBtn = doc.createElement("button");
    focusBtn.type = "button";
    focusBtn.className = "item-focus";
    focusBtn.setAttribute("data-action", "focus");
    focusBtn.title = `${labels.focusTarget} ${tag}`;
    focusBtn.addEventListener("click", () => {
      focusTarget(item.locator);
    });
    row.appendChild(focusBtn);

    const refBadgeEl = doc.createElement("span");
    refBadgeEl.className = "ref-badge";
    refBadgeEl.textContent = tag;
    focusBtn.appendChild(refBadgeEl);

    const labelEl = doc.createElement("span");
    labelEl.className = "item-label";
    labelEl.textContent = item.label;
    focusBtn.appendChild(labelEl);

    const kindEl = doc.createElement("span");
    kindEl.className = "kind-pill";
    if (item.kind) {
      kindEl.textContent = item.kind;
    } else {
      kindEl.hidden = true;
    }
    focusBtn.appendChild(kindEl);

    const rowActions = doc.createElement("div");
    rowActions.className = "actions";
    row.appendChild(rowActions);

    const removeBtn = doc.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "icon-btn";
    removeBtn.setAttribute("data-action", "remove");
    removeBtn.setAttribute("aria-label", labels.removeTarget);
    removeBtn.title = labels.removeTarget;
    removeBtn.appendChild(createIcon(doc, ICONS.close));
    removeBtn.addEventListener("click", () => {
      removeTarget(item.locator);
    });
    rowActions.appendChild(removeBtn);

    return { row, focusBtn, refBadgeEl, labelEl, kindEl };
  }

  function render(): void {
    if (disposed) return;

    fabBtn.setAttribute("data-picking", String(picking));
    fabBtn.setAttribute("aria-expanded", String(expanded));
    if (items.length > 0) {
      badgeEl.hidden = false;
      badgeEl.textContent = String(items.length);
    } else {
      badgeEl.hidden = true;
      badgeEl.textContent = "";
    }

    panelEl.hidden = !expanded;
    countEl.textContent = labels.pickedCount(items.length);

    const pickLabel = picking ? labels.stopPicking : labels.startPicking;
    pickBtn.setAttribute("aria-pressed", String(picking));
    pickBtn.setAttribute("aria-label", pickLabel);
    pickBtn.title = pickLabel;

    clearBtn.disabled = items.length === 0;
    hintEl.hidden = items.length === 0;

    // Reconcile item rows
    const activeLocators = new Set(items.map((item) => item.locator));
    for (const [locator, entry] of itemRows) {
      if (!activeLocators.has(locator)) {
        entry.row.remove();
        itemRows.delete(locator);
      }
    }

    const existingEmpty = listEl.querySelector(".empty");
    if (items.length === 0) {
      if (!existingEmpty) {
        const emptyEl = doc.createElement("div");
        emptyEl.className = "empty";
        emptyEl.textContent = labels.emptyHint;
        listEl.appendChild(emptyEl);
      }
    } else {
      existingEmpty?.remove();
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (!item) continue;
        let entry = itemRows.get(item.locator);
        if (!entry) {
          entry = createItemRow(item);
          itemRows.set(item.locator, entry);
        } else {
          const tag = formatCitationTag(item.ref);
          entry.refBadgeEl.textContent = tag;
          entry.labelEl.textContent = item.label;
          entry.focusBtn.title = `${labels.focusTarget} ${tag}`;
          if (item.kind) {
            entry.kindEl.hidden = false;
            entry.kindEl.textContent = item.kind;
          } else {
            entry.kindEl.hidden = true;
            entry.kindEl.textContent = "";
          }
          entry.row.setAttribute(
            "data-focused",
            String(item.locator === focusedLocator),
          );
        }
        const currentAtIndex = listEl.children[i];
        if (currentAtIndex !== entry.row) {
          listEl.insertBefore(entry.row, currentAtIndex ?? null);
        }
      }
    }

    renderOverlay();
  }

  function focusTarget(
    locator: string,
    focusOptions?: { readonly scroll?: boolean },
  ): void {
    if (disposed) return;
    const seq = ++focusRequestSeq;
    const scroll = focusOptions?.scroll !== false;

    const markFocused = (): void => {
      focusedLocator = locator;
      updateFocusedRowAttributes();
      if (expanded) {
        const rowEntry = itemRows.get(locator);
        if (rowEntry && typeof rowEntry.row.scrollIntoView === "function") {
          rowEntry.row.scrollIntoView({ block: "nearest" });
        }
      }
    };

    if (strategy.type === "custom") {
      const completeCustomFocus = (): void => {
        if (disposed || seq !== focusRequestSeq) return;
        markFocused();
      };
      let hookResult: void | Promise<void>;
      try {
        hookResult = strategy.onFocusTarget?.(locator, { scroll });
      } catch {
        /* Safe failure: keep citations and focus state intact */
        return;
      }
      if (isThenable(hookResult)) {
        void Promise.resolve(hookResult).then(
          () => {
            completeCustomFocus();
          },
          () => {
            /* Safe failure: keep citations and focus state intact */
          },
        );
        return;
      }
      completeCustomFocus();
      return;
    }

    const completeDomFocus = (): void => {
      if (disposed || seq !== focusRequestSeq) return;
      const entry = queryDomTargets().get(locator);
      if (!entry) {
        renderOverlay();
        return;
      }
      markFocused();
      if (scroll && typeof entry.element.scrollIntoView === "function") {
        entry.element.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      pulseElement = entry.element;
      pulseLocator = locator;
      if (pulseTimer !== undefined) {
        clearTimeout(pulseTimer);
      }
      pulseTimer = setTimeout(() => {
        pulseTimer = undefined;
        pulseElement = null;
        pulseLocator = null;
        renderOverlay();
      }, 900);
      renderOverlay();
    };

    let hookResult: void | Promise<void>;
    try {
      hookResult = strategy.onFocusTarget?.(locator, { scroll });
    } catch {
      return;
    }
    if (isThenable(hookResult)) {
      void Promise.resolve(hookResult).then(
        () => {
          completeDomFocus();
        },
        () => {
          /* Safe failure: keep citations and focus state intact */
        },
      );
      return;
    }
    completeDomFocus();
  }

  // DOM picking event handlers
  function onRootMouseMove(event: Event): void {
    if (!picking || disposed || isInsideHost(event)) return;
    const found = findTargetElement(event.target);
    if (found !== hoveredElement) {
      hoveredElement = found;
      renderOverlay();
    }
  }

  function onRootClick(event: Event): void {
    if (!picking || disposed || isInsideHost(event)) return;
    const found = findTargetElement(event.target);
    if (!found) return;
    event.preventDefault();
    event.stopPropagation();

    const mouseEvent = event as MouseEvent;
    const chosenEl = mouseEvent.altKey
      ? (findParentTargetElement(found) ?? found)
      : found;
    const target = extractDomSelectionTarget(chosenEl);
    if (target) {
      toggleTarget(target);
    }
  }

  function onDocumentKeyDown(event: KeyboardEvent): void {
    if (!picking || disposed) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setPicking(false);
    }
  }

  function onViewportChange(): void {
    if (disposed || strategy.type !== "dom") return;
    if (picking || expanded || pulseElement !== null) {
      renderOverlay();
    }
  }

  // Draggable dock state & handlers
  interface DragSession {
    readonly handle: HTMLElement;
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly startFabLeft: number;
    readonly startFabTop: number;
    readonly fromFab: boolean;
    moved: boolean;
  }

  let dragSession: DragSession | null = null;
  let customFabPos: { readonly left: number; readonly top: number } | null =
    null;
  let suppressNextFabClick = false;
  let suppressClickTimer: ReturnType<typeof setTimeout> | undefined;
  const dragEventTarget: EventTarget = win ?? doc;

  function applyFabAnchoredDockPosition(
    rawFabLeft: number,
    rawFabTop: number,
  ): void {
    const { width: viewportWidth, height: viewportHeight } = getViewportSize();
    const fabRect = fabBtn.getBoundingClientRect();
    const dockRect = dockEl.getBoundingClientRect();
    const margin = DOCK_VIEWPORT_MARGIN_PX;

    const fabW = fabRect.width;
    const fabH = fabRect.height;
    const maxFabLeft = Math.max(margin, viewportWidth - fabW - margin);
    const maxFabTop = Math.max(margin, viewportHeight - fabH - margin);
    const fabLeft = Math.min(Math.max(rawFabLeft, margin), maxFabLeft);
    const fabTop = Math.min(Math.max(rawFabTop, margin), maxFabTop);
    customFabPos = { left: fabLeft, top: fabTop };

    const fabCenterX = fabLeft + fabW / 2;
    const fabCenterY = fabTop + fabH / 2;

    const maxDockHorizontal = Math.max(
      margin,
      viewportWidth - dockRect.width - margin,
    );
    if (fabCenterX >= viewportWidth / 2) {
      dockEl.style.alignItems = "flex-end";
      const desiredRight = viewportWidth - (fabLeft + fabW);
      const right = Math.min(Math.max(desiredRight, margin), maxDockHorizontal);
      dockEl.style.right = `${String(right)}px`;
      dockEl.style.left = "auto";
    } else {
      dockEl.style.alignItems = "flex-start";
      const left = Math.min(Math.max(fabLeft, margin), maxDockHorizontal);
      dockEl.style.left = `${String(left)}px`;
      dockEl.style.right = "auto";
    }

    const maxDockVertical = Math.max(
      margin,
      viewportHeight - dockRect.height - margin,
    );
    if (fabCenterY >= viewportHeight / 2) {
      dockEl.style.flexDirection = "column";
      const desiredBottom = viewportHeight - (fabTop + fabH);
      const bottom = Math.min(Math.max(desiredBottom, margin), maxDockVertical);
      dockEl.style.bottom = `${String(bottom)}px`;
      dockEl.style.top = "auto";
    } else {
      dockEl.style.flexDirection = "column-reverse";
      const top = Math.min(Math.max(fabTop, margin), maxDockVertical);
      dockEl.style.top = `${String(top)}px`;
      dockEl.style.bottom = "auto";
    }
  }

  function cleanupDragSession(): void {
    if (!dragSession) return;
    const { handle, pointerId } = dragSession;
    dragSession = null;
    dockEl.removeAttribute("data-dragging");
    dragEventTarget.removeEventListener("pointermove", onDragPointerMove);
    dragEventTarget.removeEventListener("pointerup", onDragPointerEnd);
    dragEventTarget.removeEventListener("pointercancel", onDragPointerEnd);
    if (typeof handle.releasePointerCapture === "function") {
      try {
        handle.releasePointerCapture(pointerId);
      } catch {
        /* Ignore if pointer capture was already released. */
      }
    }
  }

  function onDragPointerMove(event: Event): void {
    if (!dragSession || disposed) return;
    const pe = event as PointerEvent;
    const pointerId = typeof pe.pointerId === "number" ? pe.pointerId : 0;
    if (pointerId !== dragSession.pointerId) return;
    const dx = pe.clientX - dragSession.startX;
    const dy = pe.clientY - dragSession.startY;
    if (!dragSession.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      dragSession.moved = true;
      dockEl.setAttribute("data-dragging", "true");
      if (dragSession.fromFab) {
        suppressNextFabClick = true;
      }
    }
    applyFabAnchoredDockPosition(
      dragSession.startFabLeft + dx,
      dragSession.startFabTop + dy,
    );
  }

  function onDragPointerEnd(event: Event): void {
    if (!dragSession) return;
    const pe = event as PointerEvent;
    const pointerId = typeof pe.pointerId === "number" ? pe.pointerId : 0;
    if (pointerId !== dragSession.pointerId) return;
    const { moved, fromFab } = dragSession;
    cleanupDragSession();
    if (moved && fromFab) {
      if (suppressClickTimer !== undefined) {
        clearTimeout(suppressClickTimer);
      }
      suppressClickTimer = setTimeout(() => {
        suppressClickTimer = undefined;
        suppressNextFabClick = false;
      }, 0);
    }
  }

  function startDrag(
    handle: HTMLElement,
    fromFab: boolean,
    event: Event,
  ): void {
    if (disposed || !draggable || dragSession !== null) return;
    const pe = event as PointerEvent;
    if (pe.button !== 0) return;
    if (!fromFab) {
      const target = pe.target;
      const targetEl =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      if (targetEl?.closest("button") !== null) return;
    }

    suppressNextFabClick = false;
    const fabRect = fabBtn.getBoundingClientRect();
    const pointerId = typeof pe.pointerId === "number" ? pe.pointerId : 0;
    dragSession = {
      handle,
      pointerId,
      startX: pe.clientX,
      startY: pe.clientY,
      startFabLeft: customFabPos ? customFabPos.left : fabRect.left,
      startFabTop: customFabPos ? customFabPos.top : fabRect.top,
      fromFab,
      moved: false,
    };

    if (typeof handle.setPointerCapture === "function") {
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        /* Ignore synthetic pointer events without an active pointer. */
      }
    }
    dragEventTarget.addEventListener("pointermove", onDragPointerMove);
    dragEventTarget.addEventListener("pointerup", onDragPointerEnd);
    dragEventTarget.addEventListener("pointercancel", onDragPointerEnd);
  }

  function onFabPointerDown(event: Event): void {
    startDrag(fabBtn, true, event);
  }

  function onHeaderPointerDown(event: Event): void {
    startDrag(headerEl, false, event);
  }

  function onWindowResize(): void {
    if (disposed) return;
    if (customFabPos !== null) {
      applyFabAnchoredDockPosition(customFabPos.left, customFabPos.top);
    }
    onViewportChange();
  }

  let pickingListenersAttached = false;
  function updatePickingListeners(): void {
    if (picking && !pickingListenersAttached && !disposed) {
      pickingListenersAttached = true;
      if (strategy.type === "dom") {
        domRoot.addEventListener("mousemove", onRootMouseMove, true);
        domRoot.addEventListener("click", onRootClick, true);
      }
      doc.addEventListener("keydown", onDocumentKeyDown, true);
    } else if ((!picking || disposed) && pickingListenersAttached) {
      pickingListenersAttached = false;
      if (strategy.type === "dom") {
        domRoot.removeEventListener("mousemove", onRootMouseMove, true);
        domRoot.removeEventListener("click", onRootClick, true);
      }
      doc.removeEventListener("keydown", onDocumentKeyDown, true);
      hoveredElement = null;
    }
  }

  if (strategy.type === "dom" || draggable) {
    win?.addEventListener("resize", onWindowResize);
  }
  if (strategy.type === "dom") {
    win?.addEventListener("scroll", onViewportChange, true);
  }
  if (draggable) {
    fabBtn.addEventListener("pointerdown", onFabPointerDown);
    headerEl.addEventListener("pointerdown", onHeaderPointerDown);
  }

  // UI event handlers
  fabBtn.addEventListener("click", () => {
    if (suppressNextFabClick) {
      suppressNextFabClick = false;
      return;
    }
    const next = !expanded;
    setExpanded(next);
    setPicking(next);
  });
  pickBtn.addEventListener("click", () => {
    setPicking(!picking);
  });
  clearBtn.addEventListener("click", () => {
    clear();
  });
  closeBtn.addEventListener("click", () => {
    setExpanded(false);
    setPicking(false);
  });

  // Controller methods
  function isDisposed(): boolean {
    return disposed;
  }

  function setPicking(active: boolean): void {
    if (isDisposed() || picking === active) return;
    picking = active;
    if (!active) {
      hoveredElement = null;
    }
    updatePickingListeners();
    strategy.onPickingChange?.(picking);
    render();
  }

  function setExpanded(next: boolean): void {
    if (isDisposed() || expanded === next) return;
    expanded = next;
    render();
    if (customFabPos !== null) {
      applyFabAnchoredDockPosition(customFabPos.left, customFabPos.top);
    }
  }

  function setTheme(next: ViewerSelectionTheme): void {
    if (isDisposed()) return;
    themeOption = next;
    applyTheme();
  }

  function addTarget(target: ViewerSelectionTarget): void {
    if (isDisposed()) return;
    const index = items.findIndex((item) => item.locator === target.locator);
    if (index >= 0) {
      const existing = items[index]!;
      if (isTargetSame(existing, target)) return;
      items = items.map((item, i) =>
        i === index
          ? cloneSelectionItem({ ...target, ref: existing.ref })
          : item,
      );
    } else {
      items = [...items, cloneSelectionItem({ ...target, ref: nextRef })];
      nextRef += 1;
    }
    notifySelectionsChanged();
    render();
    void syncModelContext();
  }

  function removeTarget(locator: string): void {
    if (isDisposed()) return;
    const next = items.filter((item) => item.locator !== locator);
    if (next.length === items.length) return;
    items = next;
    if (focusedLocator === locator) {
      focusedLocator = null;
    }
    if (items.length === 0) {
      nextRef = 1;
    }
    notifySelectionsChanged();
    render();
    void syncModelContext(items.length === 0);
  }

  function toggleTarget(target: ViewerSelectionTarget): boolean {
    if (isDisposed()) return false;
    const exists = items.some((item) => item.locator === target.locator);
    if (exists) {
      removeTarget(target.locator);
      return false;
    }
    addTarget(target);
    return true;
  }

  function setTargets(targets: readonly ViewerSelectionTarget[]): void {
    if (isDisposed()) return;
    const refByLocator = new Map(items.map((item) => [item.locator, item.ref]));
    const seen = new Set<string>();
    const next: ViewerSelectionItem[] = [];
    for (const target of targets) {
      if (seen.has(target.locator)) continue;
      seen.add(target.locator);
      const existingRef = refByLocator.get(target.locator);
      const ref = existingRef ?? nextRef++;
      next.push(cloneSelectionItem({ ...target, ref }));
    }
    items = next;
    if (items.length === 0) {
      nextRef = 1;
    }
    notifySelectionsChanged();
    render();
    void syncModelContext(items.length === 0);
  }

  function clear(): void {
    if (isDisposed() || items.length === 0) return;
    items = [];
    focusedLocator = null;
    pulseLocator = null;
    nextRef = 1;
    notifySelectionsChanged();
    render();
    void syncModelContext(true);
  }

  function syncDom(): void {
    if (isDisposed() || strategy.type !== "dom") return;
    const domMap = queryDomTargets();
    let changed = false;
    const next: ViewerSelectionItem[] = [];
    for (const item of items) {
      const entry = domMap.get(item.locator);
      if (!entry) {
        if (strategy.isTargetValid && !strategy.isTargetValid(item.locator)) {
          changed = true;
          continue;
        }
        next.push(item);
        continue;
      }
      const nextTarget: ViewerSelectionTarget = item.region
        ? { ...entry.target, region: cloneRegion(item.region) }
        : entry.target;
      if (!isTargetSame(item, nextTarget)) {
        changed = true;
        next.push({ ...nextTarget, ref: item.ref });
      } else {
        next.push(item);
      }
    }
    if (changed) {
      items = next;
      if (
        focusedLocator !== null &&
        !items.some((item) => item.locator === focusedLocator)
      ) {
        focusedLocator = null;
      }
      if (items.length === 0) {
        nextRef = 1;
      }
      notifySelectionsChanged();
      render();
      void syncModelContext(items.length === 0);
    } else {
      renderOverlay();
    }
  }

  function applyCitationsDirective(directive: ViewerCitationsDirective): void {
    if (disposed || directive.seq <= lastDirectiveSeq) return;
    lastDirectiveSeq = directive.seq;

    const citationsChanged = directive.citations !== undefined;
    if (directive.citations !== undefined) {
      const domMap = strategy.type === "dom" ? queryDomTargets() : null;
      const seenLocators = new Set<string>();
      const deduped: ViewerCitationDirectiveItem[] = [];
      for (const entry of directive.citations) {
        if (!entry.locator || seenLocators.has(entry.locator)) continue;
        seenLocators.add(entry.locator);
        deduped.push(entry);
      }

      const reservedRefs = new Set<number>();
      for (const entry of deduped) {
        if (
          typeof entry.ref === "number" &&
          Number.isInteger(entry.ref) &&
          entry.ref > 0 &&
          !reservedRefs.has(entry.ref)
        ) {
          reservedRefs.add(entry.ref);
        }
      }

      const assignedRefs = new Set<number>();
      let autoRef = 1;
      function allocateRef(preferred?: number): number {
        if (
          typeof preferred === "number" &&
          Number.isInteger(preferred) &&
          preferred > 0 &&
          !assignedRefs.has(preferred)
        ) {
          assignedRefs.add(preferred);
          return preferred;
        }
        while (assignedRefs.has(autoRef) || reservedRefs.has(autoRef)) {
          autoRef += 1;
        }
        const ref = autoRef;
        assignedRefs.add(ref);
        autoRef += 1;
        return ref;
      }

      const nextItems: ViewerSelectionItem[] = [];
      for (const entry of deduped) {
        const domTarget = domMap?.get(entry.locator)?.target;
        const label = entry.label ?? domTarget?.label ?? entry.locator;
        const kind = entry.kind ?? domTarget?.kind;
        const excerpt = entry.excerpt ?? domTarget?.excerpt;
        const region = entry.region ? cloneRegion(entry.region) : undefined;
        const ref = allocateRef(entry.ref);
        nextItems.push({
          ref,
          locator: entry.locator,
          label,
          ...(kind !== undefined ? { kind } : {}),
          ...(excerpt !== undefined ? { excerpt } : {}),
          ...(region !== undefined ? { region } : {}),
        });
      }

      items = nextItems;
      nextRef =
        nextItems.length > 0
          ? Math.max(...nextItems.map((item) => item.ref)) + 1
          : 1;
      if (
        items.length === 0 ||
        (focusedLocator !== null &&
          !items.some((item) => item.locator === focusedLocator))
      ) {
        focusedLocator = null;
      }
      if (items.length === 0) {
        pulseLocator = null;
      }
    }

    let pickingChanged = false;
    if (directive.panelOpen !== undefined) {
      expanded = directive.panelOpen;
      if (!expanded && directive.picking === undefined && picking) {
        picking = false;
        hoveredElement = null;
        updatePickingListeners();
        pickingChanged = true;
      }
    }

    if (directive.picking !== undefined && directive.picking !== picking) {
      picking = directive.picking;
      if (!picking) {
        hoveredElement = null;
      }
      updatePickingListeners();
      pickingChanged = true;
    }

    if (pickingChanged) {
      strategy.onPickingChange?.(picking);
    }

    if (citationsChanged) {
      notifySelectionsChanged();
    }
    render();
    if (directive.panelOpen !== undefined && customFabPos !== null) {
      applyFabAnchoredDockPosition(customFabPos.left, customFabPos.top);
    }
    if (citationsChanged) {
      void syncModelContext(items.length === 0);
    }

    let targetFocusLocator: string | null = null;
    if (typeof directive.focus === "number") {
      targetFocusLocator =
        items.find((item) => item.ref === directive.focus)?.locator ?? null;
    } else if (typeof directive.focus === "string") {
      targetFocusLocator = directive.focus;
    } else if (
      directive.citations !== undefined &&
      items.length > 0 &&
      directive.scroll !== false
    ) {
      targetFocusLocator = items[0]!.locator;
    }

    if (targetFocusLocator !== null) {
      focusTarget(targetFocusLocator, { scroll: directive.scroll !== false });
    }
  }

  const unsubscribeRuntime = runtime.subscribe?.((state) => {
    if (disposed) return;
    const nextRevision = readRevision(state) ?? readRevision(runtime.current);
    const nextBundleCid =
      readBundleCid(state) ?? readBundleCid(runtime.current);
    const bundleChanged =
      bundleCid !== null &&
      nextBundleCid !== null &&
      nextBundleCid !== bundleCid;
    const revisionChanged = nextRevision !== revision;
    bundleCid = nextBundleCid;
    revision = nextRevision;

    if (bundleChanged) {
      clear();
      return;
    }

    const directive =
      readCitationsDirective(state) ?? readCitationsDirective(runtime.current);
    if (directive && directive.seq > lastDirectiveSeq) {
      applyCitationsDirective(directive);
      return;
    }

    if (strategy.type === "dom") {
      syncDom();
    }
    if (revisionChanged && items.length > 0) {
      void syncModelContext();
    }
  });

  const unsubscribeHostContext = runtime.subscribeHostContext?.((ctx) => {
    if (disposed) return;
    hostTheme = normalizeTheme(ctx.theme);
    applyTheme();
  });

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    focusRequestSeq += 1;
    pulseElement = null;
    pulseLocator = null;
    cleanupDragSession();
    if (suppressClickTimer !== undefined) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = undefined;
    }
    if (pulseTimer !== undefined) {
      clearTimeout(pulseTimer);
      pulseTimer = undefined;
    }
    updatePickingListeners();
    if (draggable) {
      fabBtn.removeEventListener("pointerdown", onFabPointerDown);
      headerEl.removeEventListener("pointerdown", onHeaderPointerDown);
    }
    if (strategy.type === "dom" || draggable) {
      win?.removeEventListener("resize", onWindowResize);
    }
    if (strategy.type === "dom") {
      win?.removeEventListener("scroll", onViewportChange, true);
    }
    unsubscribeRuntime?.();
    unsubscribeHostContext?.();
    itemRows.clear();
    hostEl.remove();
  }

  render();

  const initialDirective = readCitationsDirective(runtime.current);
  if (initialDirective && initialDirective.seq > 0) {
    applyCitationsDirective(initialDirective);
  }

  return {
    getSnapshot,
    setPicking,
    setExpanded,
    setTheme,
    toggleTarget,
    addTarget,
    removeTarget,
    setTargets,
    copyReference,
    clear,
    syncDom,
    dispose,
  };
}
