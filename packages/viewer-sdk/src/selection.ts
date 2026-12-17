import type { McpAppModelContextParams } from "@ipab/mcp-apps-sdk/view";
import {
  DEFAULT_VIEWER_SELECTION_LABELS,
  extractDomSelectionTarget,
  formatSelectionFeedbackMessage,
  formatSelectionModelContext,
  VIEWER_TARGET_ATTR,
  type ViewerSelectionItem,
  type ViewerSelectionLabels,
  type ViewerSelectionPayload,
  type ViewerSelectionSnapshot,
  type ViewerSelectionTarget,
} from "./selection-protocol.js";

export interface ViewerSelectionRuntime {
  readonly current?: {
    readonly meta?: {
      readonly revision?: number;
      readonly bundle?: { readonly cid?: string };
    };
  };
  subscribe?(listener: (state: unknown) => void): () => void;
  scheduleModelContext(
    params: McpAppModelContextParams | null,
    options?: { readonly debounceMs?: number },
  ): Promise<void>;
  sendMessage(
    text: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<void>;
}

export interface ViewerDomSelectionStrategy {
  readonly type: "dom";
  readonly root?: ParentNode;
  readonly onSelectionsChange?: (items: readonly ViewerSelectionItem[]) => void;
  readonly onPickingChange?: (picking: boolean) => void;
}

export interface ViewerCustomSelectionStrategy {
  readonly type: "custom";
  readonly onPickingChange?: (picking: boolean) => void;
  readonly onFocusTarget?: (locator: string) => void;
  readonly onSelectionsChange?: (items: readonly ViewerSelectionItem[]) => void;
}

export type ViewerSelectionStrategy =
  ViewerDomSelectionStrategy | ViewerCustomSelectionStrategy;

export type ViewerSelectionPosition =
  "bottom-right" | "bottom-left" | "top-right" | "top-left";

export interface MountViewerSelectionOptions {
  readonly strategy: ViewerSelectionStrategy;
  readonly host?: Element;
  readonly document?: Document;
  readonly window?: Window;
  readonly position?: ViewerSelectionPosition;
  readonly labels?: Partial<ViewerSelectionLabels>;
  readonly debounceMs?: number;
  readonly formatContext?: (
    snapshot: ViewerSelectionPayload,
  ) => McpAppModelContextParams | null;
  readonly formatMessage?: (snapshot: ViewerSelectionPayload) => string;
  readonly onSendError?: (error: unknown) => void;
}

export interface ViewerSelectionController {
  getSnapshot(): ViewerSelectionSnapshot;
  setPicking(active: boolean): void;
  setExpanded(expanded: boolean): void;
  toggleTarget(target: ViewerSelectionTarget): boolean;
  addTarget(target: ViewerSelectionTarget): void;
  removeTarget(locator: string): void;
  setTargets(targets: readonly ViewerSelectionTarget[]): void;
  setComment(locator: string, comment: string): void;
  setNote(note: string): void;
  clear(): void;
  send(): Promise<boolean>;
  syncDom(): void;
  dispose(): void;
}

const SVG_NS = "http://www.w3.org/2000/svg";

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
    circles: [{ cx: "8", cy: "8", r: "5.2" }],
    paths: [
      "M8 1.5v2.2M8 12.3v2.2M1.5 8h2.2M12.3 8h2.2",
      "M8 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z",
    ],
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
  locate: {
    circles: [{ cx: "8", cy: "8", r: "3.5" }],
    paths: ["M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2"],
  },
  send: {
    paths: ["M14 2L7.2 8.8", "M14 2l-4.2 12-2.6-5.2L2 6.2 14 2z"],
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

function createStyles(position: ViewerSelectionPosition): string {
  const dockPos =
    position === "bottom-left"
      ? "bottom: 16px; left: 16px; align-items: flex-start;"
      : position === "top-right"
        ? "top: 16px; right: 16px; align-items: flex-end; flex-direction: column-reverse;"
        : position === "top-left"
          ? "top: 16px; left: 16px; align-items: flex-start; flex-direction: column-reverse;"
          : "bottom: 16px; right: 16px; align-items: flex-end;";

  return `
:host {
  all: initial;
  --ipab-sel-bg: #ffffff;
  --ipab-sel-surface: #f5f6f8;
  --ipab-sel-fg: #18181b;
  --ipab-sel-muted: #64748b;
  --ipab-sel-border: rgba(15, 23, 42, 0.14);
  --ipab-sel-accent: #2563eb;
  --ipab-sel-accent-soft: rgba(37, 99, 235, 0.14);
  --ipab-sel-accent-fg: #ffffff;
  --ipab-sel-danger: #dc2626;
  --ipab-sel-danger-bg: rgba(220, 38, 38, 0.1);
  --ipab-sel-shadow: 0 10px 28px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.08);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: var(--ipab-sel-fg);
}
@media (prefers-color-scheme: dark) {
  :host {
    --ipab-sel-bg: #18181b;
    --ipab-sel-surface: #27272a;
    --ipab-sel-fg: #f4f4f5;
    --ipab-sel-muted: #a1a1aa;
    --ipab-sel-border: rgba(255, 255, 255, 0.14);
    --ipab-sel-accent: #3b82f6;
    --ipab-sel-accent-soft: rgba(59, 130, 246, 0.22);
    --ipab-sel-accent-fg: #ffffff;
    --ipab-sel-danger: #f87171;
    --ipab-sel-danger-bg: rgba(248, 113, 113, 0.14);
    --ipab-sel-shadow: 0 12px 32px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.3);
  }
}
* { box-sizing: border-box; }
.overlay {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483646;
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
  z-index: 2147483647;
  display: flex;
  flex-direction: column;
  gap: 8px;
  ${dockPos}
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
  box-shadow: var(--ipab-sel-shadow);
  cursor: pointer;
  transition: transform 120ms ease, border-color 120ms ease, box-shadow 120ms ease;
}
.fab:hover { border-color: var(--ipab-sel-accent); }
.fab[data-picking="true"] {
  background: var(--ipab-sel-accent);
  color: var(--ipab-sel-accent-fg);
  border-color: var(--ipab-sel-accent);
  box-shadow: 0 0 0 4px var(--ipab-sel-accent-soft), var(--ipab-sel-shadow);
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
  max-height: 420px;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--ipab-sel-border);
  border-radius: 12px;
  background: var(--ipab-sel-bg);
  color: var(--ipab-sel-fg);
  box-shadow: var(--ipab-sel-shadow);
  overflow: hidden;
}
.panel[hidden] { display: none; }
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
.icon-btn.primary {
  background: var(--ipab-sel-accent);
  color: var(--ipab-sel-accent-fg);
}
.icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.list {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.empty {
  padding: 16px 8px;
  text-align: center;
  font-size: 12px;
  color: var(--ipab-sel-muted);
}
.item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 8px;
  border: 1px solid var(--ipab-sel-border);
  border-radius: 8px;
  background: var(--ipab-sel-surface);
}
.item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.item-meta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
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
.input {
  width: 100%;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--ipab-sel-border);
  border-radius: 6px;
  background: var(--ipab-sel-bg);
  color: var(--ipab-sel-fg);
  font-family: inherit;
  font-size: 12px;
}
.input:focus {
  outline: 2px solid var(--ipab-sel-accent-soft);
  border-color: var(--ipab-sel-accent);
}
.error {
  margin: 0 8px 6px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--ipab-sel-danger-bg);
  color: var(--ipab-sel-danger);
  font-size: 11px;
}
.error[hidden] { display: none; }
.footer {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-top: 1px solid var(--ipab-sel-border);
  background: var(--ipab-sel-surface);
}
`;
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

function isTargetSame(
  a: ViewerSelectionTarget,
  b: ViewerSelectionTarget,
): boolean {
  return (
    a.locator === b.locator &&
    a.label === b.label &&
    a.kind === b.kind &&
    a.excerpt === b.excerpt
  );
}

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
  const formatContext = options.formatContext ?? formatSelectionModelContext;
  const formatMessage = options.formatMessage ?? formatSelectionFeedbackMessage;
  const strategy = options.strategy;
  const domRoot: ParentNode =
    strategy.type === "dom" ? (strategy.root ?? doc) : doc;

  let picking = false;
  let expanded = false;
  let sending = false;
  let disposed = false;
  let note = "";
  let sendError: string | null = null;
  let revision: number | null = readRevision(runtime.current);
  let items: ViewerSelectionItem[] = [];
  let hoveredElement: Element | null = null;
  let pulseElement: Element | null = null;
  let pulseTimer: ReturnType<typeof setTimeout> | undefined;

  // Build Shadow DOM host and UI shell
  const hostEl = doc.createElement("div");
  hostEl.setAttribute("data-ipab-selection-host", "");
  const shadow = hostEl.attachShadow({ mode: "open" });

  const styleEl = doc.createElement("style");
  styleEl.textContent = createStyles(position);
  shadow.appendChild(styleEl);

  const overlayEl = doc.createElement("div");
  overlayEl.className = "overlay";
  shadow.appendChild(overlayEl);

  const dockEl = doc.createElement("div");
  dockEl.className = "dock";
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

  const errorEl = doc.createElement("div");
  errorEl.className = "error";
  errorEl.setAttribute("role", "alert");
  errorEl.hidden = true;
  panelEl.appendChild(errorEl);

  const footerEl = doc.createElement("div");
  footerEl.className = "footer";
  panelEl.appendChild(footerEl);

  const noteInput = doc.createElement("input");
  noteInput.type = "text";
  noteInput.className = "input";
  noteInput.placeholder = labels.notePlaceholder;
  noteInput.setAttribute("aria-label", labels.notePlaceholder);
  noteInput.setAttribute("data-field", "note");
  footerEl.appendChild(noteInput);

  const sendBtn = doc.createElement("button");
  sendBtn.type = "button";
  sendBtn.className = "icon-btn primary";
  sendBtn.setAttribute("data-action", "send");
  sendBtn.appendChild(createIcon(doc, ICONS.send));
  footerEl.appendChild(sendBtn);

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

  // Track rendered item rows by locator to preserve input focus while typing
  const itemRows = new Map<
    string,
    {
      readonly row: HTMLDivElement;
      readonly labelEl: HTMLSpanElement;
      readonly kindEl: HTMLSpanElement;
      readonly commentInput: HTMLInputElement;
    }
  >();

  function getPayload(): ViewerSelectionPayload {
    return {
      revision,
      note,
      items: items.map((item) => ({ ...item })),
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
    strategy.onSelectionsChange?.(items.map((item) => ({ ...item })));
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

  function appendRectBox(rect: DOMRect, className: string): void {
    const box = doc.createElement("div");
    box.className = `box ${className}`;
    box.style.left = `${String(rect.left)}px`;
    box.style.top = `${String(rect.top)}px`;
    box.style.width = `${String(rect.width)}px`;
    box.style.height = `${String(rect.height)}px`;
    overlayEl.appendChild(box);
  }

  function renderOverlay(): void {
    overlayEl.textContent = "";
    if (disposed || strategy.type !== "dom") return;

    if (picking || expanded) {
      const domMap = queryDomTargets();
      for (const item of items) {
        const entry = domMap.get(item.locator);
        if (entry) {
          appendRectBox(entry.element.getBoundingClientRect(), "box-selected");
        }
      }
    }

    if (pulseElement && isWithinRoot(pulseElement)) {
      appendRectBox(pulseElement.getBoundingClientRect(), "box-pulse");
    }

    if (picking && hoveredElement && isWithinRoot(hoveredElement)) {
      const hoveredTarget = extractDomSelectionTarget(hoveredElement);
      if (hoveredTarget) {
        const rect = hoveredElement.getBoundingClientRect();
        appendRectBox(rect, "box-hover");

        const pill = doc.createElement("div");
        pill.className = "hover-pill";
        pill.style.left = `${String(Math.max(4, rect.left))}px`;
        pill.style.top = `${String(Math.max(4, rect.top - 24))}px`;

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

  function createItemRow(item: ViewerSelectionItem) {
    const row = doc.createElement("div");
    row.className = "item";
    row.setAttribute("data-locator", item.locator);

    const top = doc.createElement("div");
    top.className = "item-top";
    row.appendChild(top);

    const meta = doc.createElement("div");
    meta.className = "item-meta";
    top.appendChild(meta);

    const labelEl = doc.createElement("span");
    labelEl.className = "item-label";
    labelEl.textContent = item.label;
    meta.appendChild(labelEl);

    const kindEl = doc.createElement("span");
    kindEl.className = "kind-pill";
    if (item.kind) {
      kindEl.textContent = item.kind;
    } else {
      kindEl.hidden = true;
    }
    meta.appendChild(kindEl);

    const rowActions = doc.createElement("div");
    rowActions.className = "actions";
    top.appendChild(rowActions);

    const focusBtn = doc.createElement("button");
    focusBtn.type = "button";
    focusBtn.className = "icon-btn";
    focusBtn.setAttribute("data-action", "focus");
    focusBtn.setAttribute("aria-label", labels.focusTarget);
    focusBtn.title = labels.focusTarget;
    focusBtn.appendChild(createIcon(doc, ICONS.locate));
    focusBtn.addEventListener("click", () => {
      focusTarget(item.locator);
    });
    rowActions.appendChild(focusBtn);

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

    const commentInput = doc.createElement("input");
    commentInput.type = "text";
    commentInput.className = "input";
    commentInput.placeholder = labels.commentPlaceholder;
    commentInput.setAttribute("aria-label", labels.commentPlaceholder);
    commentInput.setAttribute("data-field", "comment");
    commentInput.value = item.comment;
    commentInput.addEventListener("input", () => {
      setComment(item.locator, commentInput.value);
    });
    row.appendChild(commentInput);

    return { row, labelEl, kindEl, commentInput };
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

    const canSend = !sending && (items.length > 0 || note.trim().length > 0);
    clearBtn.disabled = items.length === 0 && note.length === 0;
    sendBtn.disabled = !canSend;
    const sendLabel = sending ? labels.sending : labels.send;
    sendBtn.setAttribute("aria-label", sendLabel);
    sendBtn.title = sendLabel;

    if (noteInput.value !== note) {
      noteInput.value = note;
    }

    if (sendError !== null) {
      errorEl.hidden = false;
      errorEl.textContent = sendError;
    } else {
      errorEl.hidden = true;
      errorEl.textContent = "";
    }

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
          entry.labelEl.textContent = item.label;
          if (item.kind) {
            entry.kindEl.hidden = false;
            entry.kindEl.textContent = item.kind;
          } else {
            entry.kindEl.hidden = true;
            entry.kindEl.textContent = "";
          }
          if (entry.commentInput.value !== item.comment) {
            entry.commentInput.value = item.comment;
          }
        }
        const currentAtIndex = listEl.children[i];
        if (currentAtIndex !== entry.row) {
          listEl.insertBefore(entry.row, currentAtIndex ?? null);
        }
      }
    }

    renderOverlay();
  }

  function focusTarget(locator: string): void {
    if (disposed) return;
    if (strategy.type === "custom") {
      strategy.onFocusTarget?.(locator);
      return;
    }
    const entry = queryDomTargets().get(locator);
    if (!entry) return;
    if (typeof entry.element.scrollIntoView === "function") {
      entry.element.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    pulseElement = entry.element;
    if (pulseTimer !== undefined) {
      clearTimeout(pulseTimer);
    }
    pulseTimer = setTimeout(() => {
      pulseTimer = undefined;
      pulseElement = null;
      renderOverlay();
    }, 900);
    renderOverlay();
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

  if (strategy.type === "dom") {
    win?.addEventListener("resize", onViewportChange);
    win?.addEventListener("scroll", onViewportChange, true);
  }

  // UI event handlers
  fabBtn.addEventListener("click", () => {
    setExpanded(!expanded);
  });
  pickBtn.addEventListener("click", () => {
    setPicking(!picking);
  });
  clearBtn.addEventListener("click", () => {
    clear();
  });
  closeBtn.addEventListener("click", () => {
    setExpanded(false);
  });
  noteInput.addEventListener("input", () => {
    setNote(noteInput.value);
  });
  sendBtn.addEventListener("click", () => {
    void send();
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
  }

  function addTarget(target: ViewerSelectionTarget): void {
    if (isDisposed()) return;
    const index = items.findIndex((item) => item.locator === target.locator);
    if (index >= 0) {
      const existing = items[index]!;
      if (isTargetSame(existing, target)) return;
      items = items.map((item, i) =>
        i === index ? { ...target, comment: existing.comment } : item,
      );
    } else {
      items = [...items, { ...target, comment: "" }];
    }
    sendError = null;
    notifySelectionsChanged();
    render();
    void syncModelContext();
  }

  function removeTarget(locator: string): void {
    if (isDisposed()) return;
    const next = items.filter((item) => item.locator !== locator);
    if (next.length === items.length) return;
    items = next;
    sendError = null;
    notifySelectionsChanged();
    render();
    void syncModelContext();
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
    const commentByLocator = new Map(
      items.map((item) => [item.locator, item.comment]),
    );
    const seen = new Set<string>();
    const next: ViewerSelectionItem[] = [];
    for (const target of targets) {
      if (seen.has(target.locator)) continue;
      seen.add(target.locator);
      next.push({
        ...target,
        comment: commentByLocator.get(target.locator) ?? "",
      });
    }
    items = next;
    sendError = null;
    notifySelectionsChanged();
    render();
    void syncModelContext();
  }

  function setComment(locator: string, comment: string): void {
    if (isDisposed()) return;
    const index = items.findIndex((item) => item.locator === locator);
    if (index < 0) return;
    const existing = items[index]!;
    if (existing.comment === comment) return;
    items = items.map((item, i) => (i === index ? { ...item, comment } : item));
    sendError = null;
    notifySelectionsChanged();
    render();
    void syncModelContext();
  }

  function setNote(nextNote: string): void {
    if (isDisposed() || note === nextNote) return;
    note = nextNote;
    sendError = null;
    render();
    void syncModelContext();
  }

  function clear(): void {
    if (isDisposed()) return;
    const hadItems = items.length > 0;
    const hadContent = hadItems || note.length > 0 || sendError !== null;
    if (!hadContent) return;
    items = [];
    note = "";
    sendError = null;
    if (hadItems) {
      notifySelectionsChanged();
    }
    render();
    void syncModelContext(true);
  }

  async function send(): Promise<boolean> {
    if (isDisposed() || sending) return false;
    const message = formatMessage(getPayload());
    if (message.trim().length === 0) return false;

    sending = true;
    sendError = null;
    render();

    try {
      await runtime.sendMessage(message);
    } catch (error) {
      if (isDisposed()) return false;
      sending = false;
      sendError = labels.sendError;
      options.onSendError?.(error);
      render();
      return false;
    }

    if (isDisposed()) return true;
    const hadItems = items.length > 0;
    const wasPicking = picking;
    sending = false;
    items = [];
    note = "";
    sendError = null;
    picking = false;
    expanded = false;
    updatePickingListeners();
    if (wasPicking) {
      strategy.onPickingChange?.(false);
    }
    if (hadItems) {
      notifySelectionsChanged();
    }
    render();
    await syncModelContext(true);
    return true;
  }

  function syncDom(): void {
    if (isDisposed() || strategy.type !== "dom") return;
    const domMap = queryDomTargets();
    let changed = false;
    const next: ViewerSelectionItem[] = [];
    for (const item of items) {
      const entry = domMap.get(item.locator);
      if (!entry) {
        changed = true;
        continue;
      }
      if (!isTargetSame(item, entry.target)) {
        changed = true;
        next.push({ ...entry.target, comment: item.comment });
      } else {
        next.push(item);
      }
    }
    if (changed) {
      items = next;
      notifySelectionsChanged();
      render();
      void syncModelContext();
    } else {
      renderOverlay();
    }
  }

  const unsubscribeRuntime = runtime.subscribe?.((state) => {
    if (disposed) return;
    const nextRevision = readRevision(state) ?? readRevision(runtime.current);
    const revisionChanged = nextRevision !== revision;
    revision = nextRevision;
    if (strategy.type === "dom") {
      syncDom();
    }
    if (revisionChanged && (items.length > 0 || note.trim().length > 0)) {
      void syncModelContext();
    }
  });

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (pulseTimer !== undefined) {
      clearTimeout(pulseTimer);
      pulseTimer = undefined;
    }
    updatePickingListeners();
    if (strategy.type === "dom") {
      win?.removeEventListener("resize", onViewportChange);
      win?.removeEventListener("scroll", onViewportChange, true);
    }
    unsubscribeRuntime?.();
    itemRows.clear();
    hostEl.remove();
  }

  render();

  return {
    getSnapshot,
    setPicking,
    setExpanded,
    toggleTarget,
    addTarget,
    removeTarget,
    setTargets,
    setComment,
    setNote,
    clear,
    send,
    syncDom,
    dispose,
  };
}
