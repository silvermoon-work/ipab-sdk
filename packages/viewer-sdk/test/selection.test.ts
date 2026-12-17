// @vitest-environment jsdom
import type { McpAppModelContextParams } from "@ipab/mcp-apps-sdk/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_VIEWER_SELECTION_LABELS,
  extractDomSelectionTarget,
  formatCitationTag,
  formatSelectionModelContext,
  VIEWER_EXCERPT_ATTR,
  VIEWER_KIND_ATTR,
  VIEWER_LABEL_ATTR,
  VIEWER_TARGET_ATTR,
} from "../src/selection-protocol.js";
import {
  mountViewerSelection,
  type ViewerSelectionRuntime,
} from "../src/selection.js";

function createMockRuntime(
  initialRevision = 1,
  initialBundleCid = "bafy-test",
) {
  let revision = initialRevision;
  let bundleCid = initialBundleCid;
  const listeners = new Set<(state: unknown) => void>();
  const scheduleModelContext = vi.fn<
    (
      params: McpAppModelContextParams | null,
      options?: { readonly debounceMs?: number },
    ) => Promise<void>
  >(() => Promise.resolve());

  const runtime: ViewerSelectionRuntime = {
    get current() {
      return { meta: { revision, bundle: { cid: bundleCid } } };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    scheduleModelContext,
  };

  function emitRevision(nextRevision: number): void {
    revision = nextRevision;
    const state = { meta: { revision, bundle: { cid: bundleCid } } };
    for (const listener of [...listeners]) {
      listener(state);
    }
  }

  function emitBundle(nextBundleCid: string, nextRevision = 0): void {
    bundleCid = nextBundleCid;
    revision = nextRevision;
    const state = { meta: { revision, bundle: { cid: bundleCid } } };
    for (const listener of [...listeners]) {
      listener(state);
    }
  }

  return { runtime, scheduleModelContext, emitRevision, emitBundle };
}

function getShadow(): ShadowRoot {
  const host = document.querySelector("[data-ipab-selection-host]");
  if (!host?.shadowRoot) {
    throw new Error("Selection Shadow DOM host not found");
  }
  return host.shadowRoot;
}

function stubClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("selection-protocol helpers", { tags: ["unit"] }, () => {
  it("extracts DOM selection targets with fallbacks and truncation", () => {
    const plain = document.createElement("div");
    expect(extractDomSelectionTarget(plain)).toBeNull();

    const emptyAttr = document.createElement("div");
    emptyAttr.setAttribute(VIEWER_TARGET_ATTR, "   ");
    expect(extractDomSelectionTarget(emptyAttr)).toBeNull();

    const full = document.createElement("section");
    full.setAttribute(VIEWER_TARGET_ATTR, " sec-1 ");
    full.setAttribute(VIEWER_LABEL_ATTR, "  Hero   Banner  ");
    full.setAttribute(VIEWER_KIND_ATTR, " section ");
    full.setAttribute(VIEWER_EXCERPT_ATTR, `  ${"x".repeat(200)}  `);
    const extracted = extractDomSelectionTarget(full);
    expect(extracted?.locator).toBe("sec-1");
    expect(extracted?.label).toBe("Hero Banner");
    expect(extracted?.kind).toBe("section");
    expect(extracted?.excerpt?.length).toBeLessThanOrEqual(160);
    expect(extracted?.excerpt?.endsWith("…")).toBe(true);

    const textFallback = document.createElement("p");
    textFallback.setAttribute(VIEWER_TARGET_ATTR, "p-1");
    textFallback.textContent = "  Compact   paragraph   text  ";
    expect(extractDomSelectionTarget(textFallback)).toEqual({
      locator: "p-1",
      label: "Compact paragraph text",
    });

    const locatorFallback = document.createElement("div");
    locatorFallback.setAttribute(VIEWER_TARGET_ATTR, "box-9");
    expect(extractDomSelectionTarget(locatorFallback)).toEqual({
      locator: "box-9",
      label: "box-9",
    });
  });

  it("formats [1]/[2] citation tags and model context cleanly", () => {
    expect(formatCitationTag(1)).toBe("[1]");
    expect(formatCitationTag(12)).toBe("[12]");
    expect(DEFAULT_VIEWER_SELECTION_LABELS.pickedCount(0)).toBe("Citations");
    expect(DEFAULT_VIEWER_SELECTION_LABELS.pickedCount(3)).toBe("3 cited");

    expect(
      formatSelectionModelContext({
        revision: 1,
        bundleCid: "bafy-empty",
        items: [],
      }),
    ).toBeNull();

    const items = [
      {
        ref: 1,
        locator: "slide:1/title",
        label: "Title",
        kind: "heading",
        excerpt: "Q4 Review",
      },
      {
        ref: 2,
        locator: "slide:1/chart",
        label: "Revenue Chart",
      },
    ];

    const withRevAndBundle = formatSelectionModelContext({
      revision: 4,
      bundleCid: "bafy-v1",
      items,
    });
    expect(withRevAndBundle?.content?.[0]?.text).toBe(
      [
        "Viewer citations (revision 4, bundle bafy-v1):",
        "[1] Title [heading] (slide:1/title)",
        "   Excerpt: Q4 Review",
        "[2] Revenue Chart (slide:1/chart)",
      ].join("\n"),
    );
    expect(withRevAndBundle?.structuredContent).toEqual({
      revision: 4,
      bundleCid: "bafy-v1",
      citations: [
        {
          ref: 1,
          tag: "[1]",
          locator: "slide:1/title",
          label: "Title",
          kind: "heading",
          excerpt: "Q4 Review",
        },
        {
          ref: 2,
          tag: "[2]",
          locator: "slide:1/chart",
          label: "Revenue Chart",
        },
      ],
    });

    const revOnly = formatSelectionModelContext({
      revision: 4,
      bundleCid: null,
      items: [items[1]!],
    });
    expect(revOnly?.content?.[0]?.text).toBe(
      [
        "Viewer citations (revision 4):",
        "[2] Revenue Chart (slide:1/chart)",
      ].join("\n"),
    );
    expect(revOnly?.structuredContent).toEqual({
      revision: 4,
      bundleCid: null,
      citations: [
        {
          ref: 2,
          tag: "[2]",
          locator: "slide:1/chart",
          label: "Revenue Chart",
        },
      ],
    });

    const bundleOnly = formatSelectionModelContext({
      revision: null,
      bundleCid: "bafy-only",
      items: [items[1]!],
    });
    expect(bundleOnly?.content?.[0]?.text).toBe(
      [
        "Viewer citations (bundle bafy-only):",
        "[2] Revenue Chart (slide:1/chart)",
      ].join("\n"),
    );
    expect(bundleOnly?.structuredContent).toEqual({
      revision: null,
      bundleCid: "bafy-only",
      citations: [
        {
          ref: 2,
          tag: "[2]",
          locator: "slide:1/chart",
          label: "Revenue Chart",
        },
      ],
    });

    const neither = formatSelectionModelContext({
      revision: null,
      bundleCid: null,
      items: [items[1]!],
    });
    expect(neither?.content?.[0]?.text).toBe(
      ["Viewer citations:", "[2] Revenue Chart (slide:1/chart)"].join("\n"),
    );
    expect(neither?.structuredContent).toEqual({
      revision: null,
      bundleCid: null,
      citations: [
        {
          ref: 2,
          tag: "[2]",
          locator: "slide:1/chart",
          label: "Revenue Chart",
        },
      ],
    });

    const withRegions = formatSelectionModelContext({
      revision: null,
      bundleCid: null,
      items: [
        {
          ref: 2,
          locator: "slide:1/chart",
          label: "Revenue Chart",
          region: { x: 0.1, y: 0.25, width: 0.5, height: 0.3 },
        },
        {
          ref: 3,
          locator: "canvas:main",
          label: "Diagram",
          kind: "canvas",
          region: { x: 10.4, y: 19.6, width: 120.2, height: 79.8, unit: "px" },
        },
      ],
    });
    expect(withRegions?.content?.[0]?.text).toBe(
      [
        "Viewer citations:",
        "[2] Revenue Chart (slide:1/chart) @ (0.10, 0.25, 0.50x0.30)",
        "[3] Diagram [canvas] (canvas:main) @ (10, 20, 120x80px)",
      ].join("\n"),
    );
    expect(withRegions?.structuredContent).toEqual({
      revision: null,
      bundleCid: null,
      citations: [
        {
          ref: 2,
          tag: "[2]",
          locator: "slide:1/chart",
          label: "Revenue Chart",
          region: { x: 0.1, y: 0.25, width: 0.5, height: 0.3 },
        },
        {
          ref: 3,
          tag: "[3]",
          locator: "canvas:main",
          label: "Diagram",
          kind: "canvas",
          region: { x: 10.4, y: 19.6, width: 120.2, height: 79.8, unit: "px" },
        },
      ],
    });
  });
});

describe("mountViewerSelection (DOM strategy)", { tags: ["unit"] }, () => {
  it("opens panel and enters picking on FAB click, shows [1]/[2] badges, usage hint, item-click locate, programmatic copyReference, remove/clear, and Escape", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(() => Promise.resolve());
    stubClipboard(writeText);

    const mock = createMockRuntime(2);
    const onPickingChange = vi.fn();
    const onSelectionsChange = vi.fn();

    const root = document.createElement("main");
    root.innerHTML = `
      <section data-ipab-target="sec-1" data-ipab-label="Intro Section" data-ipab-kind="section">
        <h1 data-ipab-target="sec-1/h1" data-ipab-label="Main Heading" data-ipab-kind="heading" data-ipab-excerpt="Welcome">Welcome</h1>
      </section>
      <p data-ipab-target="p-2" data-ipab-label="Second Paragraph">Body copy</p>
    `;
    document.body.appendChild(root);

    const heading = root.querySelector('[data-ipab-target="sec-1/h1"]')!;
    const para = root.querySelector('[data-ipab-target="p-2"]')!;
    const normalClickSpy = vi.fn();
    heading.addEventListener("click", normalClickSpy);

    const controller = mountViewerSelection(mock.runtime, {
      strategy: {
        type: "dom",
        root,
        onPickingChange,
        onSelectionsChange,
      },
      position: "bottom-left",
      labels: {
        togglePanel: "引用",
      },
    });

    const shadow = getShadow();
    const fab = shadow.querySelector<HTMLButtonElement>(
      '[data-action="toggle-panel"]',
    )!;
    const panel = shadow.querySelector<HTMLDivElement>(".panel")!;
    const pickBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="pick"]',
    )!;
    const clearBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="clear"]',
    )!;
    const closeBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="close"]',
    )!;
    const usageHint = shadow.querySelector<HTMLDivElement>(
      '[data-role="usage-hint"]',
    )!;
    const badge = shadow.querySelector<HTMLSpanElement>(".badge")!;
    const style = shadow.querySelector("style")!;

    // No composer or send button in citation-only mode
    expect(shadow.querySelector('[data-action="send"]')).toBeNull();
    expect(shadow.querySelector('[data-field="comment"]')).toBeNull();
    expect(fab.getAttribute("aria-label")).toBe("引用");
    expect(style.textContent).toContain(
      "[hidden] { display: none !important; }",
    );
    expect(badge.hidden).toBe(true);
    expect(panel.hidden).toBe(true);
    expect(usageHint.hidden).toBe(true);

    // Outside picking mode: clicks on DOM targets are NOT intercepted
    heading.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(normalClickSpy).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().items).toHaveLength(0);

    // Clicking FAB opens panel AND immediately enters picking mode
    fab.click();
    expect(panel.hidden).toBe(false);
    expect(controller.getSnapshot().expanded).toBe(true);
    expect(controller.getSnapshot().picking).toBe(true);
    expect(fab.getAttribute("data-picking")).toBe("true");
    expect(onPickingChange).toHaveBeenCalledWith(true);
    expect(shadow.querySelector(".count")?.textContent).toBe("Citations");

    // Pick button toggles picking independently while keeping panel open
    pickBtn.click();
    expect(controller.getSnapshot().picking).toBe(false);
    expect(controller.getSnapshot().expanded).toBe(true);
    pickBtn.click();
    expect(controller.getSnapshot().picking).toBe(true);

    // Hover nested heading -> hover overlay + parent up-arrow button appear
    heading.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    const parentBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="select-parent"]',
    );
    expect(parentBtn).not.toBeNull();

    // Click parent button -> selects parent section as [1]
    parentBtn!.click();
    expect(
      controller.getSnapshot().items.map((i) => [i.ref, i.locator]),
    ).toEqual([[1, "sec-1"]]);
    expect(usageHint.hidden).toBe(false);

    // Alt+Click on nested heading -> toggles parent section off and resets numbering
    heading.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        altKey: true,
      }),
    );
    expect(controller.getSnapshot().items).toHaveLength(0);
    expect(usageHint.hidden).toBe(true);
    expect(mock.scheduleModelContext).toHaveBeenLastCalledWith(null, {
      debounceMs: 0,
    });

    // Normal click in picking mode -> selects heading ([1]) & para ([2])
    heading.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(normalClickSpy).toHaveBeenCalledTimes(1);
    para.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(
      controller.getSnapshot().items.map((i) => [i.ref, i.locator]),
    ).toEqual([
      [1, "sec-1/h1"],
      [2, "p-2"],
    ]);
    expect(usageHint.hidden).toBe(false);
    expect(usageHint.textContent).toBe(
      DEFAULT_VIEWER_SELECTION_LABELS.usageHint,
    );
    expect(usageHint.textContent).toContain("Click an item to locate");

    // Overlay badges and row badges display [1], [2]
    const overlayBadges = [...shadow.querySelectorAll(".box-ref-badge")].map(
      (el) => el.textContent,
    );
    expect(overlayBadges).toEqual(["[1]", "[2]"]);
    const rowBadges = [...shadow.querySelectorAll(".ref-badge")].map(
      (el) => el.textContent,
    );
    expect(rowBadges).toEqual(["[1]", "[2]"]);

    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe("2");
    expect(shadow.querySelector(".count")?.textContent).toBe("2 cited");

    // No copy button in rows; each row has exactly 2 buttons (item focus + remove)
    expect(shadow.querySelector('[data-action="copy"]')).toBeNull();
    const row1 = shadow.querySelector<HTMLDivElement>(
      '[data-locator="sec-1/h1"]',
    )!;
    expect(row1.querySelectorAll("button")).toHaveLength(2);

    // Programmatic copyReference writes [1] to clipboard
    expect(await controller.copyReference("sec-1/h1")).toBe(true);
    expect(writeText).toHaveBeenLastCalledWith("[1]");

    // Clicking the Citation item itself scrolls and pulses target
    const scrollIntoView = vi.fn();
    Object.defineProperty(heading, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const focusBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-locator="sec-1/h1"] [data-action="focus"]',
    )!;
    expect(focusBtn.className).toBe("item-focus");
    expect(focusBtn.title).toBe("Locate [1]");
    focusBtn.click();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(shadow.querySelector(".box-pulse")).not.toBeNull();
    vi.advanceTimersByTime(950);
    expect(shadow.querySelector(".box-pulse")).toBeNull();

    // Escape exits picking mode
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(controller.getSnapshot().picking).toBe(false);

    // Clear button clears all citations and syncs null immediately
    clearBtn.click();
    expect(controller.getSnapshot().items).toHaveLength(0);
    expect(usageHint.hidden).toBe(true);
    expect(mock.scheduleModelContext).toHaveBeenLastCalledWith(null, {
      debounceMs: 0,
    });

    // Closing panel via FAB turns off picking mode
    controller.setPicking(true);
    fab.click();
    expect(panel.hidden).toBe(true);
    expect(controller.getSnapshot().expanded).toBe(false);
    expect(controller.getSnapshot().picking).toBe(false);

    // Closing panel via closeBtn also turns off picking mode
    fab.click();
    expect(controller.getSnapshot().expanded).toBe(true);
    expect(controller.getSnapshot().picking).toBe(true);
    closeBtn.click();
    expect(controller.getSnapshot().expanded).toBe(false);
    expect(controller.getSnapshot().picking).toBe(false);

    controller.dispose();
    controller.dispose(); // idempotent
    expect(document.querySelector("[data-ipab-selection-host]")).toBeNull();
  });

  it("syncs DOM targets on runtime revision change: preserves unmounted citations by default and prunes invalid ones via isTargetValid", () => {
    const mock = createMockRuntime(1);
    const root = document.createElement("div");
    root.innerHTML = `
      <div data-ipab-target="a" data-ipab-label="Alpha">Alpha</div>
      <div data-ipab-target="b" data-ipab-label="Beta">Beta</div>
    `;
    document.body.appendChild(root);

    // 1. Default behavior (no isTargetValid): unmounted DOM nodes are preserved (multi-page wiki / slides)
    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "dom", root },
      position: "top-right",
    });

    controller.addTarget({ locator: "a", label: "Alpha" });
    controller.addTarget({ locator: "b", label: "Beta" });
    controller.setExpanded(true);

    const aEl = root.querySelector('[data-ipab-target="a"]')!;
    aEl.setAttribute("data-ipab-label", "Alpha Updated");
    root.querySelector('[data-ipab-target="b"]')!.remove();

    mock.emitRevision(2);

    const snap = controller.getSnapshot();
    expect(snap.revision).toBe(2);
    expect(snap.bundleCid).toBe("bafy-test");
    expect(snap.items).toEqual([
      {
        ref: 1,
        locator: "a",
        label: "Alpha Updated",
      },
      {
        ref: 2,
        locator: "b",
        label: "Beta",
      },
    ]);
    // Only mounted target "a" has an overlay highlight box; unmounted "b" is skipped in overlay
    expect(getShadow().querySelectorAll(".box-selected")).toHaveLength(1);
    const lastCall = mock.scheduleModelContext.mock.calls.at(-1);
    expect(lastCall?.[0]?.structuredContent).toEqual({
      revision: 2,
      bundleCid: "bafy-test",
      citations: [
        {
          ref: 1,
          tag: "[1]",
          locator: "a",
          label: "Alpha Updated",
        },
        {
          ref: 2,
          tag: "[2]",
          locator: "b",
          label: "Beta",
        },
      ],
    });

    // Switching bundle.cid (e.g. load_bundle) auto-clears citations and syncs null immediately
    mock.emitBundle("bafy-v2", 0);
    const afterSwitch = controller.getSnapshot();
    expect(afterSwitch.bundleCid).toBe("bafy-v2");
    expect(afterSwitch.revision).toBe(0);
    expect(afterSwitch.items).toEqual([]);
    expect(mock.scheduleModelContext).toHaveBeenLastCalledWith(null, {
      debounceMs: 0,
    });

    // Picking again after bundle switch restarts citation numbering at [1] with new bundleCid
    controller.addTarget({ locator: "a", label: "Alpha Updated" });
    expect(controller.getSnapshot().items[0]?.ref).toBe(1);
    expect(
      mock.scheduleModelContext.mock.calls.at(-1)?.[0]?.structuredContent,
    ).toEqual({
      revision: 0,
      bundleCid: "bafy-v2",
      citations: [
        {
          ref: 1,
          tag: "[1]",
          locator: "a",
          label: "Alpha Updated",
        },
      ],
    });

    controller.dispose();

    // 2. Explicit isTargetValid prunes removed targets while keeping valid unmounted targets
    const validSet = new Set(["a", "c"]);
    const mock2 = createMockRuntime(1);
    const controller2 = mountViewerSelection(mock2.runtime, {
      strategy: {
        type: "dom",
        root,
        isTargetValid: (locator) => validSet.has(locator),
      },
    });
    controller2.addTarget({ locator: "a", label: "Alpha Updated" });
    controller2.addTarget({ locator: "b", label: "Deleted Target" });
    controller2.addTarget({ locator: "c", label: "Other Page Target" });
    controller2.syncDom();
    expect(controller2.getSnapshot().items).toEqual([
      { ref: 1, locator: "a", label: "Alpha Updated" },
      { ref: 3, locator: "c", label: "Other Page Target" },
    ]);
    controller2.dispose();
  });
});

describe("mountViewerSelection (Custom strategy)", { tags: ["unit"] }, () => {
  it("supports custom callbacks, stable [N] numbering, copyReference by ref or locator, and clear", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    stubClipboard(writeText);

    const mock = createMockRuntime(5);
    const onPickingChange = vi.fn();
    const onFocusTarget = vi.fn();
    const onSelectionsChange = vi.fn();

    const controller = mountViewerSelection(mock.runtime, {
      strategy: {
        type: "custom",
        onPickingChange,
        onFocusTarget,
        onSelectionsChange,
      },
      position: "top-left",
    });

    controller.setPicking(true);
    expect(onPickingChange).toHaveBeenCalledWith(true);

    // toggleTarget add & remove
    expect(
      controller.toggleTarget({ locator: "node-1", label: "Node 1" }),
    ).toBe(true);
    expect(
      controller.toggleTarget({ locator: "node-1", label: "Node 1" }),
    ).toBe(false);

    // addTarget upsert preserves ref number
    controller.addTarget({ locator: "node-1", label: "Node 1", kind: "box" });
    controller.addTarget({
      locator: "node-1",
      label: "Node 1 Renamed",
      kind: "box",
    });
    expect(controller.getSnapshot().items).toEqual([
      {
        ref: 1,
        locator: "node-1",
        label: "Node 1 Renamed",
        kind: "box",
      },
    ]);

    // setTargets preserves surviving refs and deduplicates
    controller.setTargets([
      { locator: "node-1", label: "Node 1 Final", kind: "box" },
      { locator: "node-1", label: "Duplicate Ignored" },
      { locator: "node-2", label: "Node 2" },
    ]);
    expect(controller.getSnapshot().items).toEqual([
      {
        ref: 1,
        locator: "node-1",
        label: "Node 1 Final",
        kind: "box",
      },
      {
        ref: 2,
        locator: "node-2",
        label: "Node 2",
      },
    ]);

    // Removing [1] keeps [2] stable
    expect(await controller.copyReference(2)).toBe(true);
    expect(writeText).toHaveBeenLastCalledWith("[2]");
    expect(await controller.copyReference("missing")).toBe(false);

    controller.removeTarget("node-1");
    expect(controller.getSnapshot().items).toEqual([
      {
        ref: 2,
        locator: "node-2",
        label: "Node 2",
      },
    ]);

    // Locate & Remove buttons
    controller.setExpanded(true);
    const shadow = getShadow();
    shadow
      .querySelector<HTMLButtonElement>(
        '[data-locator="node-2"] [data-action="focus"]',
      )!
      .click();
    expect(onFocusTarget).toHaveBeenCalledWith("node-2", { scroll: true });

    shadow
      .querySelector<HTMLButtonElement>(
        '[data-locator="node-2"] [data-action="remove"]',
      )!
      .click();
    expect(controller.getSnapshot().items).toHaveLength(0);
    expect(mock.scheduleModelContext).toHaveBeenLastCalledWith(null, {
      debounceMs: 0,
    });

    // Adding after emptying resets numbering back to 1
    controller.addTarget({ locator: "node-3", label: "Node 3" });
    expect(controller.getSnapshot().items[0]?.ref).toBe(1);

    // syncDom is a safe no-op in custom strategy
    controller.syncDom();

    controller.clear();
    expect(controller.getSnapshot().items).toEqual([]);
    expect(mock.scheduleModelContext).toHaveBeenLastCalledWith(null, {
      debounceMs: 0,
    });

    controller.dispose();
  });

  it("handles edge cases: clipboard errors/unavailable, idempotent mutations, viewport resize/scroll, DOM root fallback, and post-dispose safety", async () => {
    vi.useFakeTimers();
    const mock = createMockRuntime(1);

    const root = document.createElement("div");
    root.innerHTML = `
      <div class="plain">Plain</div>
      <div data-ipab-target="x" data-ipab-label="Item X"><span>Inner</span></div>
    `;
    document.body.appendChild(root);

    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "dom", root },
      debounceMs: 10,
    });

    // No-op mutations
    controller.setPicking(false);
    controller.setExpanded(false);
    controller.clear();
    controller.removeTarget("missing");

    controller.addTarget({ locator: "x", label: "Item X" });
    controller.addTarget({ locator: "x", label: "Item X" }); // identical no-op

    // Clipboard failure & missing clipboard fall back gracefully
    stubClipboard(() => Promise.reject(new Error("denied")));
    expect(await controller.copyReference("x")).toBe(false);

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    expect(await controller.copyReference("x")).toBe(false);

    // Hover non-target, outside root, and inner node; Alt+Click without parent falls back to self
    controller.setPicking(true);
    controller.setExpanded(true);
    const outside = document.createElement("div");
    outside.setAttribute("data-ipab-target", "out");
    document.body.appendChild(outside);
    outside.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    const plain = root.querySelector(".plain")!;
    plain.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    plain.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    const innerSpan = root.querySelector("span")!;
    innerSpan.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    innerSpan.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        altKey: true,
      }),
    );
    innerSpan.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        altKey: true,
      }),
    );
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("scroll"));

    // Click inside Shadow host is ignored during picking
    const host = document.querySelector("[data-ipab-selection-host]")!;
    host.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Kind pill toggling on existing row & re-copy timer reset
    stubClipboard(() => Promise.resolve());
    controller.addTarget({ locator: "x", label: "Item X", kind: "card" });
    expect(await controller.copyReference("x")).toBe(true);
    expect(await controller.copyReference("x")).toBe(true);
    controller.addTarget({ locator: "x", label: "Item X" });
    controller.addTarget({ locator: "x", label: "Item X", kind: "section" });
    controller.setTargets([]);
    expect(controller.getSnapshot().items).toHaveLength(0);

    // Dispose cleans up and makes subsequent calls safe no-ops
    controller.dispose();
    controller.setPicking(true);
    controller.setExpanded(true);
    controller.addTarget({ locator: "y", label: "Y" });
    controller.removeTarget("x");
    expect(controller.toggleTarget({ locator: "y", label: "Y" })).toBe(false);
    expect(await controller.copyReference("y")).toBe(false);
    controller.setTargets([{ locator: "y", label: "Y" }]);
    controller.clear();
    controller.syncDom();

    // DOM strategy with default root (document), failing scheduleModelContext, NaN revision, and all DOM targets removed
    const listeners = new Set<(state: unknown) => void>();
    const minimalRuntime: ViewerSelectionRuntime = {
      current: { meta: { revision: Number.NaN } },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      scheduleModelContext: vi.fn(() => Promise.reject(new Error("sync fail"))),
    };

    const elA = document.createElement("div");
    elA.setAttribute("data-ipab-target", "a");
    elA.setAttribute("data-ipab-label", "Alpha");
    const textNode = document.createTextNode("Alpha");
    elA.appendChild(textNode);
    document.body.appendChild(elA);

    const c2 = mountViewerSelection(minimalRuntime, {
      strategy: { type: "dom" },
    });
    expect(c2.getSnapshot().revision).toBeNull();
    c2.setPicking(true);
    textNode.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    textNode.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(c2.getSnapshot().items).toHaveLength(1);

    // Focus missing element is safe
    c2.addTarget({ locator: "missing-el", label: "Missing" });
    c2.setExpanded(true);
    const shadow2 = getShadow();
    shadow2
      .querySelector<HTMLButtonElement>(
        '[data-locator="missing-el"] [data-action="focus"]',
      )!
      .click();
    c2.syncDom();

    // Removing DOM targets without isTargetValid preserves citations on subscriber update
    elA.remove();
    for (const listener of listeners) {
      listener({ meta: null });
    }
    expect(c2.getSnapshot().items).toHaveLength(2);
    c2.dispose();
  });
});

describe("Agent-driven citations directives", { tags: ["unit"] }, () => {
  it("applies meta.citations on mount and live patch updates with DOM enrichment, explicit refs, panel/picking control, focus by locator & ref, and scroll control", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <section data-ipab-target="sec-1" data-ipab-label="Section One" data-ipab-kind="section" data-ipab-excerpt="First section text"></section>
      <p data-ipab-target="p-2" data-ipab-label="Second Paragraph" data-ipab-kind="paragraph"></p>
    `;
    document.body.appendChild(root);

    const sec1 = root.querySelector('[data-ipab-target="sec-1"]')!;
    const p2 = root.querySelector('[data-ipab-target="p-2"]')!;
    const scrollSec1 = vi.fn();
    const scrollP2 = vi.fn();
    sec1.scrollIntoView = scrollSec1;
    p2.scrollIntoView = scrollP2;

    const listeners = new Set<(state: unknown) => void>();
    const scheduleModelContext = vi.fn(() => Promise.resolve());
    let currentState: {
      readonly meta: {
        readonly revision: number;
        readonly bundle: { readonly cid: string };
        readonly citations: {
          readonly seq: number;
          readonly citations?: readonly {
            readonly locator: string;
            readonly ref?: number;
            readonly label?: string;
            readonly kind?: string;
            readonly excerpt?: string;
          }[];
          readonly panelOpen?: boolean;
          readonly picking?: boolean;
          readonly focus?: string | number;
          readonly scroll?: boolean;
        } | null;
      };
    } = {
      meta: {
        revision: 1,
        bundle: { cid: "bafy-cit" },
        citations: {
          seq: 1,
          citations: [
            { locator: "sec-1" },
            { locator: "p-2", ref: 5, label: "Custom P2" },
            { locator: "p-2", label: "Duplicate Ignored" },
            { locator: "missing-node", ref: 5 },
          ],
          panelOpen: true,
        },
      },
    };

    const runtime: ViewerSelectionRuntime = {
      get current() {
        return currentState;
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      scheduleModelContext,
    };

    function emit(
      citations: typeof currentState.meta.citations,
      revision = 1,
    ): void {
      currentState = {
        meta: { revision, bundle: { cid: "bafy-cit" }, citations },
      };
      for (const listener of [...listeners]) {
        listener(currentState);
      }
    }

    const onPickingChange = vi.fn();
    const controller = mountViewerSelection(runtime, {
      strategy: { type: "dom", root, onPickingChange },
    });

    // Applied on mount: enriched sec-1 from DOM, kept explicit ref 5 on p-2, auto-assigned unique ref on duplicate ref
    const snap1 = controller.getSnapshot();
    expect(snap1.expanded).toBe(true);
    expect(snap1.items).toEqual([
      {
        ref: 1,
        locator: "sec-1",
        label: "Section One",
        kind: "section",
        excerpt: "First section text",
      },
      {
        ref: 5,
        locator: "p-2",
        label: "Custom P2",
        kind: "paragraph",
      },
      {
        ref: 2,
        locator: "missing-node",
        label: "missing-node",
      },
    ]);
    // Default focus (undefined, scroll !== false) scrolled to first item and marked row focused
    expect(scrollSec1).toHaveBeenCalledTimes(1);
    expect(scrollP2).not.toHaveBeenCalled();
    const shadow = getShadow();
    expect(
      shadow
        .querySelector('[data-locator="sec-1"]')
        ?.getAttribute("data-focused"),
    ).toBe("true");
    expect(
      shadow
        .querySelector('[data-locator="p-2"]')
        ?.getAttribute("data-focused"),
    ).toBe("false");

    // Next manual target gets ref = max(refs) + 1 = 6
    controller.addTarget({ locator: "manual", label: "Manual" });
    expect(
      controller.getSnapshot().items.find((i) => i.locator === "manual")?.ref,
    ).toBe(6);

    // Stale seq <= 1 is ignored (does not clear or collapse; syncDom preserves all targets by default)
    emit({ seq: 1, citations: [], panelOpen: false });
    expect(controller.getSnapshot().expanded).toBe(true);
    expect(controller.getSnapshot().items.map((i) => i.locator)).toEqual([
      "sec-1",
      "p-2",
      "missing-node",
      "manual",
    ]);

    // Patch-only directive (citations omitted): focus by 1-based ref number (5 -> p-2) and enable picking without changing items
    const p2Row = shadow.querySelector('[data-locator="p-2"]')!;
    const scrollP2Row = vi.fn();
    p2Row.scrollIntoView = scrollP2Row;
    const contextCallsBeforePatch = scheduleModelContext.mock.calls.length;
    emit({
      seq: 2,
      picking: true,
      focus: 5,
    });
    expect(controller.getSnapshot().items.map((i) => i.locator)).toEqual([
      "sec-1",
      "p-2",
      "missing-node",
      "manual",
    ]);
    expect(controller.getSnapshot().picking).toBe(true);
    expect(onPickingChange).toHaveBeenLastCalledWith(true);
    expect(scrollP2).toHaveBeenCalledTimes(1);
    expect(scrollP2Row).toHaveBeenCalledTimes(1);
    expect(p2Row.getAttribute("data-focused")).toBe("true");
    expect(
      shadow
        .querySelector('[data-locator="sec-1"]')
        ?.getAttribute("data-focused"),
    ).toBe("false");
    expect(scheduleModelContext).toHaveBeenCalledTimes(contextCallsBeforePatch);

    // Live update with explicit focus locator and scroll: false pulses overlay without scrolling page target
    emit({
      seq: 3,
      citations: [{ locator: "sec-1" }, { locator: "p-2" }],
      focus: "sec-1",
      scroll: false,
    });
    expect(scrollSec1).toHaveBeenCalledTimes(1);
    expect(shadow.querySelectorAll(".box-pulse")).toHaveLength(1);
    expect(
      shadow
        .querySelector('[data-locator="sec-1"]')
        ?.getAttribute("data-focused"),
    ).toBe("true");
    expect(controller.getSnapshot().items.map((i) => i.ref)).toEqual([1, 2]);

    // Live update with scroll: false and no explicit focus does not scroll
    emit({
      seq: 4,
      citations: [{ locator: "sec-1" }],
      scroll: false,
    });
    expect(scrollSec1).toHaveBeenCalledTimes(1);
    expect(scrollP2).toHaveBeenCalledTimes(1);

    // Collapse via panelOpen: false with omitted picking disables picking and clears items
    expect(controller.getSnapshot().picking).toBe(true);
    emit({
      seq: 5,
      citations: [],
      panelOpen: false,
    });
    const snap5 = controller.getSnapshot();
    expect(snap5.items).toEqual([]);
    expect(snap5.expanded).toBe(false);
    expect(snap5.picking).toBe(false);
    expect(onPickingChange).toHaveBeenLastCalledWith(false);
    expect(scheduleModelContext).toHaveBeenLastCalledWith(null, {
      debounceMs: 0,
    });

    controller.dispose();
  });
});

function mockRect(
  el: Element,
  rect: { left: number; top: number; width: number; height: number },
): void {
  const domRect = {
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => rect,
  } as DOMRect;
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(domRect);
}

describe(
  "Overlay layering, clipping, and region anchoring",
  { tags: ["unit"] },
  () => {
    it("applies custom zIndex to .overlay and .dock without isolating :host", () => {
      const mock = createMockRuntime(1);
      const root = document.createElement("div");
      document.body.appendChild(root);

      const controller = mountViewerSelection(mock.runtime, {
        strategy: { type: "dom", root },
        zIndex: { overlay: 10, dock: 100 },
      });

      const shadow = getShadow();
      const css = shadow.querySelector("style")?.textContent ?? "";
      expect(css).toMatch(/\.overlay\s*\{[^}]*z-index:\s*10;/);
      expect(css).toMatch(/\.dock\s*\{[^}]*z-index:\s*100;/);
      const hostBlock = css.match(/:host\s*\{[^}]*\}/)?.[0] ?? "";
      expect(hostBlock).not.toMatch(
        /\b(z-index|transform|opacity|isolation)\b/,
      );

      controller.dispose();
    });

    it("clips elements inside an overflow: auto scroll container to the container bounds", () => {
      const mock = createMockRuntime(1);
      const root = document.createElement("div");
      const scroller = document.createElement("div");
      scroller.style.overflow = "auto";
      root.appendChild(scroller);

      const visibleChild = document.createElement("div");
      visibleChild.setAttribute("data-ipab-target", "in-scroll");
      visibleChild.setAttribute("data-ipab-label", "In Scroll");
      scroller.appendChild(visibleChild);

      const offscreenChild = document.createElement("div");
      offscreenChild.setAttribute("data-ipab-target", "out-scroll");
      offscreenChild.setAttribute("data-ipab-label", "Out Scroll");
      scroller.appendChild(offscreenChild);

      document.body.appendChild(root);

      mockRect(scroller, { left: 100, top: 80, width: 400, height: 200 });
      mockRect(visibleChild, { left: 80, top: 60, width: 300, height: 100 });
      mockRect(offscreenChild, { left: 120, top: 300, width: 200, height: 50 });

      const controller = mountViewerSelection(mock.runtime, {
        strategy: { type: "dom", root },
      });
      controller.addTarget({ locator: "in-scroll", label: "In Scroll" });
      controller.addTarget({ locator: "out-scroll", label: "Out Scroll" });
      controller.setExpanded(true);

      const shadow = getShadow();
      const boxes = shadow.querySelectorAll<HTMLDivElement>(".box-selected");
      const badges = shadow.querySelectorAll<HTMLDivElement>(".box-ref-badge");
      // Only visibleChild renders; offscreenChild is completely outside scroller
      expect(boxes).toHaveLength(1);
      expect(badges).toHaveLength(1);

      const box = boxes[0]!;
      expect(Number.parseFloat(box.style.left)).toBe(100);
      expect(Number.parseFloat(box.style.top)).toBe(80);
      expect(Number.parseFloat(box.style.width)).toBe(280);
      expect(Number.parseFloat(box.style.height)).toBe(80);
      expect(Number.parseFloat(badges[0]!.style.left)).toBeGreaterThanOrEqual(
        102,
      );
      expect(Number.parseFloat(badges[0]!.style.top)).toBeGreaterThanOrEqual(
        82,
      );

      controller.dispose();
    });

    it("renders ratio and px region overlays, applies regions from directives, and preserves region across syncDom()", () => {
      const root = document.createElement("div");
      const ratioEl = document.createElement("div");
      ratioEl.setAttribute("data-ipab-target", "img-1");
      ratioEl.setAttribute("data-ipab-label", "Hero Image");
      root.appendChild(ratioEl);

      const pxEl = document.createElement("div");
      pxEl.setAttribute("data-ipab-target", "canvas-1");
      pxEl.setAttribute("data-ipab-label", "Canvas");
      root.appendChild(pxEl);
      document.body.appendChild(root);

      mockRect(ratioEl, { left: 100, top: 50, width: 400, height: 200 });
      mockRect(pxEl, { left: 50, top: 300, width: 300, height: 200 });

      const listeners = new Set<(state: unknown) => void>();
      const currentState = {
        meta: {
          revision: 1,
          bundle: { cid: "bafy-region" },
          citations: {
            seq: 1,
            panelOpen: true,
            scroll: false,
            citations: [
              {
                locator: "img-1",
                ref: 1,
                region: { x: 0.25, y: 0.5, width: 0.5, height: 0.25 },
              },
              {
                locator: "canvas-1",
                ref: 2,
                region: {
                  x: 20,
                  y: 30,
                  width: 100,
                  height: 60,
                  unit: "px" as const,
                },
              },
            ],
          },
        },
      };
      const scheduleModelContext = vi.fn(() => Promise.resolve());
      const runtime: ViewerSelectionRuntime = {
        get current() {
          return currentState;
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        scheduleModelContext,
      };

      const controller = mountViewerSelection(runtime, {
        strategy: { type: "dom", root },
      });

      const shadow = getShadow();
      const boxes = shadow.querySelectorAll<HTMLDivElement>(".box-selected");
      expect(boxes).toHaveLength(2);

      // Ratio box: left=100+0.25*400=200, top=50+0.5*200=150, width=200, height=50
      expect(Number.parseFloat(boxes[0]!.style.left)).toBe(200);
      expect(Number.parseFloat(boxes[0]!.style.top)).toBe(150);
      expect(Number.parseFloat(boxes[0]!.style.width)).toBe(200);
      expect(Number.parseFloat(boxes[0]!.style.height)).toBe(50);

      // Px box: left=50+20=70, top=300+30=330, width=100, height=60
      expect(Number.parseFloat(boxes[1]!.style.left)).toBe(70);
      expect(Number.parseFloat(boxes[1]!.style.top)).toBe(330);
      expect(Number.parseFloat(boxes[1]!.style.width)).toBe(100);
      expect(Number.parseFloat(boxes[1]!.style.height)).toBe(60);

      // syncDom() with unchanged DOM metadata does not drop regions or trigger context update
      scheduleModelContext.mockClear();
      controller.syncDom();
      expect(scheduleModelContext).not.toHaveBeenCalled();
      expect(controller.getSnapshot().items[0]?.region).toEqual({
        x: 0.25,
        y: 0.5,
        width: 0.5,
        height: 0.25,
      });

      // syncDom() when DOM label updates preserves item.region
      ratioEl.setAttribute("data-ipab-label", "Hero Image v2");
      controller.syncDom();
      expect(controller.getSnapshot().items[0]).toMatchObject({
        locator: "img-1",
        label: "Hero Image v2",
        region: { x: 0.25, y: 0.5, width: 0.5, height: 0.25 },
      });

      // addTarget detects region changes via isTargetSame
      controller.addTarget({
        locator: "img-1",
        label: "Hero Image v2",
        region: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      });
      expect(controller.getSnapshot().items[0]?.region).toEqual({
        x: 0.1,
        y: 0.1,
        width: 0.2,
        height: 0.2,
      });

      // Adding the same target with identical region is a no-op
      scheduleModelContext.mockClear();
      controller.addTarget({
        locator: "img-1",
        label: "Hero Image v2",
        region: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      });
      expect(scheduleModelContext).not.toHaveBeenCalled();

      // Removing region on existing locator is detected as a change
      controller.addTarget({
        locator: "img-1",
        label: "Hero Image v2",
      });
      expect(controller.getSnapshot().items[0]?.region).toBeUndefined();

      controller.dispose();
    });
  },
);

function createPointerEvent(
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: {
    readonly clientX?: number;
    readonly clientY?: number;
    readonly button?: number;
    readonly pointerId?: number;
  } = {},
): MouseEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  });
  if (init.pointerId !== undefined) {
    Object.defineProperty(event, "pointerId", { value: init.pointerId });
  }
  return event;
}

describe("Draggable Citations dock", { tags: ["unit"] }, () => {
  function setViewport(width: number, height: number): void {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: width,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: height,
    });
  }

  it("toggles the panel normally when fabBtn pointer movement is under 5px", () => {
    setViewport(1000, 800);
    const mock = createMockRuntime(1);
    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "custom" },
    });

    const shadow = getShadow();
    const dock = shadow.querySelector<HTMLDivElement>(".dock")!;
    const fab = shadow.querySelector<HTMLButtonElement>(".fab")!;
    mockRect(dock, { left: 944, top: 744, width: 40, height: 40 });

    expect(dock.getAttribute("data-draggable")).toBe("true");

    // Non-primary button is ignored
    fab.dispatchEvent(
      createPointerEvent("pointerdown", {
        button: 2,
        clientX: 960,
        clientY: 760,
      }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", { clientX: 500, clientY: 500 }),
    );
    expect(dock.style.left).toBe("");

    // Movement < 5px does not start dragging and allows click to toggle
    fab.dispatchEvent(
      createPointerEvent("pointerdown", { clientX: 960, clientY: 760 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", { clientX: 963, clientY: 762 }),
    );
    expect(dock.getAttribute("data-dragging")).toBeNull();
    expect(dock.style.left).toBe("");
    window.dispatchEvent(
      createPointerEvent("pointerup", { clientX: 963, clientY: 762 }),
    );

    fab.click();
    expect(controller.getSnapshot().expanded).toBe(true);
    expect(controller.getSnapshot().picking).toBe(true);

    controller.dispose();
  });

  it("drags fabBtn, clamps to viewport bounds, adapts panel expansion direction, and suppresses the post-drag click", () => {
    vi.useFakeTimers();
    setViewport(1000, 800);
    const mock = createMockRuntime(1);
    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "custom" },
    });

    const shadow = getShadow();
    const dock = shadow.querySelector<HTMLDivElement>(".dock")!;
    const fab = shadow.querySelector<HTMLButtonElement>(".fab")!;
    mockRect(dock, { left: 944, top: 744, width: 40, height: 40 });
    mockRect(fab, { left: 944, top: 744, width: 40, height: 40 });

    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    fab.setPointerCapture = setPointerCapture;
    fab.releasePointerCapture = releasePointerCapture;

    fab.dispatchEvent(
      createPointerEvent("pointerdown", {
        clientX: 960,
        clientY: 760,
        pointerId: 7,
      }),
    );
    expect(setPointerCapture).toHaveBeenCalledWith(7);

    // Mismatched pointerId is ignored
    window.dispatchEvent(
      createPointerEvent("pointermove", {
        clientX: 100,
        clientY: 100,
        pointerId: 99,
      }),
    );
    expect(dock.getAttribute("data-dragging")).toBeNull();

    // Drag into top-left quadrant beyond viewport edge -> clamped to [left=8, top=8]
    window.dispatchEvent(
      createPointerEvent("pointermove", {
        clientX: -50,
        clientY: -50,
        pointerId: 7,
      }),
    );
    expect(dock.getAttribute("data-dragging")).toBe("true");
    expect(dock.style.left).toBe("8px");
    expect(dock.style.top).toBe("8px");
    expect(dock.style.right).toBe("auto");
    expect(dock.style.bottom).toBe("auto");
    expect(dock.style.alignItems).toBe("flex-start");
    expect(dock.style.flexDirection).toBe("column-reverse");

    // Drag beyond bottom-right viewport edge -> anchored via [right=8, bottom=8]
    window.dispatchEvent(
      createPointerEvent("pointermove", {
        clientX: 1500,
        clientY: 1500,
        pointerId: 7,
      }),
    );
    expect(dock.style.right).toBe("8px");
    expect(dock.style.bottom).toBe("8px");
    expect(dock.style.left).toBe("auto");
    expect(dock.style.top).toBe("auto");
    expect(dock.style.alignItems).toBe("flex-end");
    expect(dock.style.flexDirection).toBe("column");

    // Release pointer
    window.dispatchEvent(
      createPointerEvent("pointerup", {
        clientX: 1500,
        clientY: 1500,
        pointerId: 7,
      }),
    );
    expect(dock.getAttribute("data-dragging")).toBeNull();
    expect(releasePointerCapture).toHaveBeenCalledWith(7);

    // Immediate post-drag click is suppressed (panel stays closed)
    fab.click();
    expect(controller.getSnapshot().expanded).toBe(false);
    expect(controller.getSnapshot().picking).toBe(false);

    // Subsequent click toggles normally
    fab.click();
    expect(controller.getSnapshot().expanded).toBe(true);

    // Timer clears suppression even if no click fires (e.g. pointercancel)
    controller.setExpanded(false);
    controller.setPicking(false);
    fab.dispatchEvent(
      createPointerEvent("pointerdown", {
        clientX: 950,
        clientY: 750,
        pointerId: 8,
      }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", {
        clientX: 900,
        clientY: 700,
        pointerId: 8,
      }),
    );
    window.dispatchEvent(
      createPointerEvent("pointercancel", {
        clientX: 900,
        clientY: 700,
        pointerId: 8,
      }),
    );
    vi.runAllTimers();
    fab.click();
    expect(controller.getSnapshot().expanded).toBe(true);

    controller.dispose();
  });

  it("drags the open panel via .header while ignoring pointerdowns on header buttons", () => {
    setViewport(1000, 800);
    const mock = createMockRuntime(1);
    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "custom" },
    });
    controller.setExpanded(true);

    const shadow = getShadow();
    const dock = shadow.querySelector<HTMLDivElement>(".dock")!;
    const fab = shadow.querySelector<HTMLButtonElement>(".fab")!;
    const header = shadow.querySelector<HTMLDivElement>(".header")!;
    const pickBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="pick"]',
    )!;
    const closeBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="close"]',
    )!;
    mockRect(dock, { left: 664, top: 440, width: 320, height: 344 });
    mockRect(fab, { left: 944, top: 744, width: 40, height: 40 });

    // Pointerdown on header buttons (including nested SVG) must NOT start dragging
    const closeSvg = closeBtn.querySelector("svg")!;
    closeSvg.dispatchEvent(
      createPointerEvent("pointerdown", { clientX: 960, clientY: 455 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", { clientX: 500, clientY: 200 }),
    );
    expect(dock.getAttribute("data-dragging")).toBeNull();
    expect(dock.style.left).toBe("");

    pickBtn.dispatchEvent(
      createPointerEvent("pointerdown", { clientX: 900, clientY: 455 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", { clientX: 500, clientY: 200 }),
    );
    expect(dock.getAttribute("data-dragging")).toBeNull();

    // Dragging the header moves the open panel into top-left quadrant (dx=-700, dy=-600 -> fab at 244,144)
    header.dispatchEvent(
      createPointerEvent("pointerdown", { clientX: 700, clientY: 455 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", { clientX: 0, clientY: -145 }),
    );
    expect(dock.getAttribute("data-dragging")).toBe("true");
    expect(dock.style.left).toBe("244px");
    expect(dock.style.top).toBe("144px");
    expect(dock.style.right).toBe("auto");
    expect(dock.style.bottom).toBe("auto");
    expect(dock.style.alignItems).toBe("flex-start");
    expect(dock.style.flexDirection).toBe("column-reverse");
    window.dispatchEvent(
      createPointerEvent("pointerup", { clientX: 0, clientY: -145 }),
    );
    expect(dock.getAttribute("data-dragging")).toBeNull();

    // Clicking closeBtn still closes the panel normally
    closeBtn.click();
    expect(controller.getSnapshot().expanded).toBe(false);

    controller.dispose();
  });

  it("keeps FAB pinned without horizontal or vertical jumping when toggling expand/collapse near top-right, bottom-right, and top-left edges, and re-clamps on resize", () => {
    setViewport(1000, 800);
    const mock = createMockRuntime(1);
    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "custom" },
    });

    const shadow = getShadow();
    const dock = shadow.querySelector<HTMLDivElement>(".dock")!;
    const fab = shadow.querySelector<HTMLButtonElement>(".fab")!;

    let dockWidth = 40;
    let dockHeight = 40;
    mockRect(fab, { left: 900, top: 700, width: 40, height: 40 });
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => ({
      x: 900,
      y: 700,
      left: 900,
      top: 700,
      width: dockWidth,
      height: dockHeight,
      right: 900 + dockWidth,
      bottom: 700 + dockHeight,
      toJSON: () => ({}),
    }));

    // 1. Drag FAB to top-right edge: fabLeft=930, fabTop=24 -> right=30px, top=24px
    fab.dispatchEvent(
      createPointerEvent("pointerdown", { clientX: 900, clientY: 700 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", { clientX: 930, clientY: 24 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointerup", { clientX: 930, clientY: 24 }),
    );
    expect(dock.style.right).toBe("30px");
    expect(dock.style.left).toBe("auto");
    expect(dock.style.top).toBe("24px");
    expect(dock.style.bottom).toBe("auto");
    expect(dock.style.alignItems).toBe("flex-end");
    expect(dock.style.flexDirection).toBe("column-reverse");

    // Expand then collapse: right & top anchoring stay completely unchanged (zero horizontal jump)
    dockWidth = 320;
    dockHeight = 300;
    controller.setExpanded(true);
    expect(dock.style.right).toBe("30px");
    expect(dock.style.left).toBe("auto");
    expect(dock.style.top).toBe("24px");
    expect(dock.style.bottom).toBe("auto");

    dockWidth = 40;
    dockHeight = 40;
    controller.setExpanded(false);
    expect(dock.style.right).toBe("30px");
    expect(dock.style.left).toBe("auto");
    expect(dock.style.top).toBe("24px");
    expect(dock.style.bottom).toBe("auto");

    // 2. Drag FAB to bottom-right edge: fabLeft=920, fabTop=720 -> right=40px, bottom=40px
    fab.dispatchEvent(
      createPointerEvent("pointerdown", { clientX: 930, clientY: 24 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", { clientX: 920, clientY: 720 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointerup", { clientX: 920, clientY: 720 }),
    );
    expect(dock.style.right).toBe("40px");
    expect(dock.style.left).toBe("auto");
    expect(dock.style.bottom).toBe("40px");
    expect(dock.style.top).toBe("auto");
    expect(dock.style.alignItems).toBe("flex-end");
    expect(dock.style.flexDirection).toBe("column");

    // Expand then collapse: right & bottom anchoring stay completely unchanged (zero vertical or horizontal jump)
    dockWidth = 320;
    dockHeight = 300;
    controller.setExpanded(true);
    expect(dock.style.right).toBe("40px");
    expect(dock.style.left).toBe("auto");
    expect(dock.style.bottom).toBe("40px");
    expect(dock.style.top).toBe("auto");

    dockWidth = 40;
    dockHeight = 40;
    controller.setExpanded(false);
    expect(dock.style.right).toBe("40px");
    expect(dock.style.left).toBe("auto");
    expect(dock.style.bottom).toBe("40px");
    expect(dock.style.top).toBe("auto");

    // 3. Drag FAB to top-left edge: fabLeft=20, fabTop=30 -> left=20px, top=30px
    fab.dispatchEvent(
      createPointerEvent("pointerdown", { clientX: 920, clientY: 720 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", { clientX: 20, clientY: 30 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointerup", { clientX: 20, clientY: 30 }),
    );
    expect(dock.style.left).toBe("20px");
    expect(dock.style.right).toBe("auto");
    expect(dock.style.top).toBe("30px");
    expect(dock.style.bottom).toBe("auto");
    expect(dock.style.alignItems).toBe("flex-start");
    expect(dock.style.flexDirection).toBe("column-reverse");

    // Shrinking viewport on resize re-clamps dock cleanly inside 500x400 viewport
    dockWidth = 320;
    dockHeight = 300;
    controller.setExpanded(true);
    setViewport(500, 400);
    window.dispatchEvent(new Event("resize"));
    expect(dock.style.left).toBe("20px");
    expect(dock.style.top).toBe("30px");

    // Drag to bottom-right inside 500x400 and shrink viewport further -> re-clamps to margin
    fab.dispatchEvent(
      createPointerEvent("pointerdown", { clientX: 20, clientY: 30 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", { clientX: 450, clientY: 350 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointerup", { clientX: 450, clientY: 350 }),
    );
    expect(dock.style.right).toBe("10px");
    expect(dock.style.bottom).toBe("10px");
    setViewport(360, 340);
    window.dispatchEvent(new Event("resize"));
    expect(dock.style.right).toBe("8px");
    expect(dock.style.bottom).toBe("8px");

    controller.dispose();
  });

  it("disables dragging cleanly when draggable is false", () => {
    setViewport(1000, 800);
    const mock = createMockRuntime(1);
    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "custom" },
      draggable: false,
    });

    const shadow = getShadow();
    const dock = shadow.querySelector<HTMLDivElement>(".dock")!;
    const fab = shadow.querySelector<HTMLButtonElement>(".fab")!;
    mockRect(dock, { left: 944, top: 744, width: 40, height: 40 });

    expect(dock.getAttribute("data-draggable")).toBeNull();

    fab.dispatchEvent(
      createPointerEvent("pointerdown", { clientX: 960, clientY: 760 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointermove", { clientX: 200, clientY: 200 }),
    );
    window.dispatchEvent(
      createPointerEvent("pointerup", { clientX: 200, clientY: 200 }),
    );

    expect(dock.getAttribute("data-dragging")).toBeNull();
    expect(dock.style.left).toBe("");
    expect(dock.style.top).toBe("");

    fab.click();
    expect(controller.getSnapshot().expanded).toBe(true);

    controller.dispose();
  });
});

function createDeferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createDirectiveRuntime(initial?: {
  readonly citations?: {
    readonly seq: number;
    readonly citations?: readonly {
      readonly locator: string;
      readonly ref?: number;
      readonly label?: string;
      readonly kind?: string;
      readonly excerpt?: string;
      readonly region?: {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
        readonly unit?: "ratio" | "px";
      };
    }[];
    readonly panelOpen?: boolean;
    readonly picking?: boolean;
    readonly focus?: string | number;
    readonly scroll?: boolean;
  } | null;
}) {
  const listeners = new Set<(state: unknown) => void>();
  const scheduleModelContext = vi.fn<
    (
      params: McpAppModelContextParams | null,
      options?: { readonly debounceMs?: number },
    ) => Promise<void>
  >(() => Promise.resolve());

  let currentState = {
    meta: {
      revision: 1,
      bundle: { cid: "bafy-nav" },
      citations: initial?.citations ?? null,
    },
  };

  const runtime: ViewerSelectionRuntime = {
    get current() {
      return currentState;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    scheduleModelContext,
  };

  function emitDirective(
    citations: NonNullable<typeof currentState.meta.citations>,
  ): void {
    currentState = {
      meta: { revision: 1, bundle: { cid: "bafy-nav" }, citations },
    };
    for (const listener of [...listeners]) {
      listener(currentState);
    }
  }

  return { runtime, scheduleModelContext, emitDirective };
}

describe(
  "DOM strategy pre-focus navigation (onFocusTarget)",
  { tags: ["unit"] },
  () => {
    function setViewport(width = 1000, height = 800): void {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: width,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: height,
      });
    }

    function createPaginatedDeck() {
      setViewport(1000, 800);
      const root = document.createElement("div");
      document.body.appendChild(root);

      let activeSlide = 1;
      const slides = new Map<
        number,
        {
          readonly section: HTMLElement;
          readonly target: HTMLElement;
          readonly scrollSpy: ReturnType<typeof vi.fn>;
        }
      >();

      const rects: Record<
        number,
        { left: number; top: number; width: number; height: number }
      > = {
        1: { left: 40, top: 60, width: 300, height: 120 },
        2: { left: 100, top: 50, width: 400, height: 200 },
        3: { left: 80, top: 140, width: 360, height: 160 },
      };

      for (const page of [1, 2, 3]) {
        const section = document.createElement("section");
        section.hidden = page !== activeSlide;
        const target = document.createElement("div");
        target.setAttribute("data-ipab-target", `slide:${String(page)}/item`);
        target.setAttribute("data-ipab-label", `Slide ${String(page)} Item`);
        const scrollSpy = vi.fn();
        target.scrollIntoView = scrollSpy;

        vi.spyOn(target, "getBoundingClientRect").mockImplementation(() => {
          const r =
            page === activeSlide
              ? rects[page]!
              : { left: -9999, top: -9999, width: 100, height: 100 };
          return {
            x: r.left,
            y: r.top,
            left: r.left,
            top: r.top,
            width: r.width,
            height: r.height,
            right: r.left + r.width,
            bottom: r.top + r.height,
            toJSON: () => r,
          };
        });

        section.appendChild(target);
        root.appendChild(section);
        slides.set(page, { section, target, scrollSpy });
      }

      function goToSlide(page: number): void {
        activeSlide = page;
        for (const [p, entry] of slides) {
          entry.section.hidden = p !== activeSlide;
        }
      }

      function revealByLocator(locator: string): void {
        const match = /^slide:(\d+)\//.exec(locator);
        if (match) {
          goToSlide(Number(match[1]));
        }
      }

      return {
        root,
        slides,
        getActiveSlide: () => activeSlide,
        goToSlide,
        revealByLocator,
      };
    }

    it("navigates cross-page and current-page on panel Locate clicks while preserving citations and regions", () => {
      const deck = createPaginatedDeck();
      const onFocusTarget = vi.fn((locator: string) => {
        deck.revealByLocator(locator);
      });
      const mock = createDirectiveRuntime();

      const controller = mountViewerSelection(mock.runtime, {
        strategy: { type: "dom", root: deck.root, onFocusTarget },
      });

      const region = { x: 0.25, y: 0.5, width: 0.5, height: 0.25 } as const;
      controller.addTarget({ locator: "slide:1/item", label: "Slide 1 Item" });
      controller.addTarget({
        locator: "slide:2/item",
        label: "Slide 2 Item",
        region,
      });
      controller.addTarget({ locator: "slide:3/item", label: "Slide 3 Item" });
      controller.setExpanded(true);

      const shadow = getShadow();
      const locate2 = shadow.querySelector<HTMLButtonElement>(
        '[data-locator="slide:2/item"] [data-action="focus"]',
      )!;
      const locate3 = shadow.querySelector<HTMLButtonElement>(
        '[data-locator="slide:3/item"] [data-action="focus"]',
      )!;

      // Cross-page Locate to [2]
      locate2.click();
      expect(onFocusTarget).toHaveBeenCalledWith("slide:2/item", {
        scroll: true,
      });
      expect(deck.getActiveSlide()).toBe(2);
      expect(deck.slides.get(2)!.scrollSpy).toHaveBeenCalledTimes(1);
      expect(shadow.querySelectorAll(".box-selected")).toHaveLength(1);
      expect(shadow.querySelectorAll(".box-pulse")).toHaveLength(1);
      expect(
        shadow
          .querySelector('[data-locator="slide:2/item"]')
          ?.getAttribute("data-focused"),
      ).toBe("true");

      // Cross-page Locate to [3]
      locate3.click();
      expect(onFocusTarget).toHaveBeenCalledWith("slide:3/item", {
        scroll: true,
      });
      expect(deck.getActiveSlide()).toBe(3);
      expect(deck.slides.get(3)!.scrollSpy).toHaveBeenCalledTimes(1);
      expect(shadow.querySelectorAll(".box-selected")).toHaveLength(1);
      expect(shadow.querySelectorAll(".box-pulse")).toHaveLength(1);
      expect(
        shadow
          .querySelector('[data-locator="slide:3/item"]')
          ?.getAttribute("data-focused"),
      ).toBe("true");

      // Current-page Locate to [3]
      locate3.click();
      expect(onFocusTarget).toHaveBeenCalledTimes(3);
      expect(deck.slides.get(3)!.scrollSpy).toHaveBeenCalledTimes(2);

      // Citations, refs, and regions remain intact
      expect(controller.getSnapshot().items).toEqual([
        { ref: 1, locator: "slide:1/item", label: "Slide 1 Item" },
        { ref: 2, locator: "slide:2/item", label: "Slide 2 Item", region },
        { ref: 3, locator: "slide:3/item", label: "Slide 3 Item" },
      ]);

      controller.dispose();
    });

    it("invokes the same onFocusTarget hook for Agent set_citations (locator & ref) and panel Locate", () => {
      const deck = createPaginatedDeck();
      const onFocusTarget = vi.fn((locator: string) => {
        deck.revealByLocator(locator);
      });
      const mock = createDirectiveRuntime();

      const controller = mountViewerSelection(mock.runtime, {
        strategy: { type: "dom", root: deck.root, onFocusTarget },
      });

      // Agent set_citations with string locator focus
      mock.emitDirective({
        seq: 1,
        panelOpen: true,
        citations: [
          { locator: "slide:1/item", ref: 1 },
          { locator: "slide:2/item", ref: 2 },
          { locator: "slide:3/item", ref: 3 },
        ],
        focus: "slide:2/item",
      });
      expect(onFocusTarget).toHaveBeenNthCalledWith(1, "slide:2/item", {
        scroll: true,
      });
      expect(deck.getActiveSlide()).toBe(2);
      expect(deck.slides.get(2)!.scrollSpy).toHaveBeenCalledTimes(1);

      // Agent set_citations with numeric ref focus
      mock.emitDirective({
        seq: 2,
        focus: 3,
      });
      expect(onFocusTarget).toHaveBeenNthCalledWith(2, "slide:3/item", {
        scroll: true,
      });
      expect(deck.getActiveSlide()).toBe(3);
      expect(deck.slides.get(3)!.scrollSpy).toHaveBeenCalledTimes(1);

      // Panel Locate click on [1]
      const shadow = getShadow();
      const locate1 = shadow.querySelector<HTMLButtonElement>(
        '[data-locator="slide:1/item"] [data-action="focus"]',
      )!;
      locate1.click();
      expect(onFocusTarget).toHaveBeenNthCalledWith(3, "slide:1/item", {
        scroll: true,
      });
      expect(deck.getActiveSlide()).toBe(1);
      expect(deck.slides.get(1)!.scrollSpy).toHaveBeenCalledTimes(1);

      controller.dispose();
    });

    it("still calls onFocusTarget and pulses when scroll: false, without calling scrollIntoView", () => {
      const deck = createPaginatedDeck();
      const onFocusTarget = vi.fn((locator: string) => {
        deck.revealByLocator(locator);
      });
      const mock = createDirectiveRuntime();

      const controller = mountViewerSelection(mock.runtime, {
        strategy: { type: "dom", root: deck.root, onFocusTarget },
      });

      mock.emitDirective({
        seq: 1,
        panelOpen: true,
        citations: [
          { locator: "slide:1/item", ref: 1 },
          { locator: "slide:2/item", ref: 2 },
        ],
        focus: 2,
        scroll: false,
      });

      expect(onFocusTarget).toHaveBeenCalledWith("slide:2/item", {
        scroll: false,
      });
      expect(deck.getActiveSlide()).toBe(2);
      expect(deck.slides.get(2)!.scrollSpy).not.toHaveBeenCalled();

      const shadow = getShadow();
      expect(shadow.querySelectorAll(".box-pulse")).toHaveLength(1);
      expect(
        shadow
          .querySelector('[data-locator="slide:2/item"]')
          ?.getAttribute("data-focused"),
      ).toBe("true");

      controller.dispose();
    });

    it("pulses region-anchored citations at the resolved region rect while preserving region", () => {
      const deck = createPaginatedDeck();
      const onFocusTarget = vi.fn((locator: string) => {
        deck.revealByLocator(locator);
      });
      const mock = createDirectiveRuntime();

      const controller = mountViewerSelection(mock.runtime, {
        strategy: { type: "dom", root: deck.root, onFocusTarget },
      });

      const region = { x: 0.25, y: 0.5, width: 0.5, height: 0.25 } as const;
      mock.emitDirective({
        seq: 1,
        panelOpen: true,
        citations: [
          { locator: "slide:1/item", ref: 1 },
          { locator: "slide:2/item", ref: 2, region },
        ],
        focus: 2,
      });

      expect(onFocusTarget).toHaveBeenCalledWith("slide:2/item", {
        scroll: true,
      });
      expect(deck.getActiveSlide()).toBe(2);

      // Slide 2 element rect is { left: 100, top: 50, width: 400, height: 200 }
      // Region rect: left=200, top=150, width=200, height=50
      const shadow = getShadow();
      const pulseBox = shadow.querySelector<HTMLDivElement>(".box-pulse")!;
      expect(pulseBox).not.toBeNull();
      expect(Number.parseFloat(pulseBox.style.left)).toBe(200);
      expect(Number.parseFloat(pulseBox.style.top)).toBe(150);
      expect(Number.parseFloat(pulseBox.style.width)).toBe(200);
      expect(Number.parseFloat(pulseBox.style.height)).toBe(50);

      expect(controller.getSnapshot().items[1]?.region).toEqual(region);

      controller.dispose();
    });

    it("re-queries live DOM when onFocusTarget replaces or re-renders the target element", () => {
      setViewport(1000, 800);
      const root = document.createElement("div");
      document.body.appendChild(root);

      const oldEl = document.createElement("div");
      oldEl.setAttribute("data-ipab-target", "card:2");
      oldEl.setAttribute("data-ipab-label", "Card 2");
      const oldScrollSpy = vi.fn();
      oldEl.scrollIntoView = oldScrollSpy;
      mockRect(oldEl, { left: 10, top: 10, width: 100, height: 40 });
      root.appendChild(oldEl);

      let newEl: HTMLDivElement | null = null;
      const newScrollSpy = vi.fn();
      const onFocusTarget = vi.fn(() => {
        root.innerHTML = "";
        newEl = document.createElement("div");
        newEl.setAttribute("data-ipab-target", "card:2");
        newEl.setAttribute("data-ipab-label", "Card 2");
        newEl.scrollIntoView = newScrollSpy;
        mockRect(newEl, { left: 120, top: 220, width: 300, height: 90 });
        root.appendChild(newEl);
      });

      const mock = createDirectiveRuntime();
      const controller = mountViewerSelection(mock.runtime, {
        strategy: { type: "dom", root, onFocusTarget },
      });
      controller.addTarget({ locator: "card:2", label: "Card 2" });
      controller.setExpanded(true);

      const shadow = getShadow();
      shadow
        .querySelector<HTMLButtonElement>(
          '[data-locator="card:2"] [data-action="focus"]',
        )!
        .click();

      expect(onFocusTarget).toHaveBeenCalledWith("card:2", { scroll: true });
      expect(oldScrollSpy).not.toHaveBeenCalled();
      expect(newScrollSpy).toHaveBeenCalledTimes(1);

      const pulseBox = shadow.querySelector<HTMLDivElement>(".box-pulse")!;
      expect(Number.parseFloat(pulseBox.style.left)).toBe(120);
      expect(Number.parseFloat(pulseBox.style.top)).toBe(220);
      expect(Number.parseFloat(pulseBox.style.width)).toBe(300);
      expect(Number.parseFloat(pulseBox.style.height)).toBe(90);

      controller.dispose();
    });

    it("supersedes stale in-flight async onFocusTarget resolutions on rapid consecutive focus", async () => {
      const deck = createPaginatedDeck();
      const deferreds = new Map<string, ReturnType<typeof createDeferred>>();
      const onFocusTarget = vi.fn((locator: string) => {
        const d = createDeferred();
        deferreds.set(locator, d);
        return d.promise.then(() => {
          deck.revealByLocator(locator);
        });
      });

      const mock = createDirectiveRuntime();
      const controller = mountViewerSelection(mock.runtime, {
        strategy: { type: "dom", root: deck.root, onFocusTarget },
      });
      controller.addTarget({ locator: "slide:1/item", label: "Slide 1 Item" });
      controller.addTarget({ locator: "slide:2/item", label: "Slide 2 Item" });
      controller.addTarget({ locator: "slide:3/item", label: "Slide 3 Item" });
      controller.setExpanded(true);

      const shadow = getShadow();
      const locate2 = shadow.querySelector<HTMLButtonElement>(
        '[data-locator="slide:2/item"] [data-action="focus"]',
      )!;
      const locate3 = shadow.querySelector<HTMLButtonElement>(
        '[data-locator="slide:3/item"] [data-action="focus"]',
      )!;

      // Rapidly click [2] then [3] before either resolves
      locate2.click();
      locate3.click();

      expect(deck.slides.get(2)!.scrollSpy).not.toHaveBeenCalled();
      expect(deck.slides.get(3)!.scrollSpy).not.toHaveBeenCalled();

      // Resolving stale [2] must NOT scroll or pulse [2]
      deferreds.get("slide:2/item")!.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(deck.slides.get(2)!.scrollSpy).not.toHaveBeenCalled();
      expect(shadow.querySelectorAll(".box-pulse")).toHaveLength(0);

      // Resolving latest [3] scrolls and pulses [3]
      deferreds.get("slide:3/item")!.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(deck.slides.get(3)!.scrollSpy).toHaveBeenCalledTimes(1);
      const pulseBox = shadow.querySelector<HTMLDivElement>(".box-pulse")!;
      expect(pulseBox).not.toBeNull();
      expect(Number.parseFloat(pulseBox.style.left)).toBe(80);
      expect(Number.parseFloat(pulseBox.style.top)).toBe(140);

      controller.dispose();
    });

    it("handles throwing, rejecting, missing-target, and post-dispose async onFocusTarget safely", async () => {
      const deck = createPaginatedDeck();
      const pending = createDeferred();
      let mode: "throw" | "reject" | "missing" | "pending" = "throw";

      const onFocusTarget = vi.fn((locator: string): void | Promise<void> => {
        if (mode === "throw") {
          throw new Error("sync failure");
        }
        if (mode === "reject") {
          return Promise.reject(new Error("async failure"));
        }
        if (mode === "missing") {
          return;
        }
        return pending.promise.then(() => {
          deck.revealByLocator(locator);
        });
      });

      const mock = createDirectiveRuntime();
      const controller = mountViewerSelection(mock.runtime, {
        strategy: { type: "dom", root: deck.root, onFocusTarget },
      });
      const region = { x: 0.1, y: 0.1, width: 0.4, height: 0.4 } as const;
      controller.addTarget({
        locator: "slide:2/item",
        label: "Slide 2 Item",
        region,
      });
      controller.addTarget({ locator: "missing:9", label: "Missing" });
      controller.setExpanded(true);

      const shadow = getShadow();
      const locate2 = shadow.querySelector<HTMLButtonElement>(
        '[data-locator="slide:2/item"] [data-action="focus"]',
      )!;
      const locateMissing = shadow.querySelector<HTMLButtonElement>(
        '[data-locator="missing:9"] [data-action="focus"]',
      )!;

      // 1. Synchronous throw fails safely without setting data-focused and preserves citations/regions
      expect(() => {
        locate2.click();
      }).not.toThrow();
      expect(deck.slides.get(2)!.scrollSpy).not.toHaveBeenCalled();
      expect(
        shadow
          .querySelector('[data-locator="slide:2/item"]')
          ?.getAttribute("data-focused"),
      ).toBe("false");
      expect(controller.getSnapshot().items[0]?.region).toEqual(region);

      // 2. Rejected Promise fails safely without setting data-focused or unhandled rejection
      mode = "reject";
      locate2.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(deck.slides.get(2)!.scrollSpy).not.toHaveBeenCalled();
      expect(
        shadow
          .querySelector('[data-locator="slide:2/item"]')
          ?.getAttribute("data-focused"),
      ).toBe("false");
      expect(controller.getSnapshot().items).toHaveLength(2);

      // 3. Target absent from DOM after hook completes cleanly without setting data-focused
      mode = "missing";
      expect(() => {
        locateMissing.click();
      }).not.toThrow();
      expect(shadow.querySelectorAll(".box-pulse")).toHaveLength(0);
      expect(
        shadow
          .querySelector('[data-locator="missing:9"]')
          ?.getAttribute("data-focused"),
      ).toBe("false");

      // 4. Async hook resolving after dispose() performs zero DOM/overlay updates
      mode = "pending";
      locate2.click();
      controller.dispose();
      pending.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(deck.slides.get(2)!.scrollSpy).not.toHaveBeenCalled();

      // 5. Custom strategy throwing, rejecting, & async resolving onFocusTarget
      let customMode: "throw" | "reject" | "async-ok" = "throw";
      const customOnFocus = vi.fn((): void | Promise<void> => {
        if (customMode === "throw") {
          throw new Error("custom sync error");
        }
        if (customMode === "reject") {
          return Promise.reject(new Error("custom async error"));
        }
        return Promise.resolve();
      });
      const customController = mountViewerSelection(mock.runtime, {
        strategy: { type: "custom", onFocusTarget: customOnFocus },
      });
      customController.addTarget({ locator: "c:1", label: "Custom 1" });
      customController.setExpanded(true);
      const customShadow = getShadow();
      const customLocate = customShadow.querySelector<HTMLButtonElement>(
        '[data-locator="c:1"] [data-action="focus"]',
      )!;
      expect(() => {
        customLocate.click();
      }).not.toThrow();
      expect(
        customShadow
          .querySelector('[data-locator="c:1"]')
          ?.getAttribute("data-focused"),
      ).toBe("false");
      customMode = "reject";
      customLocate.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(
        customShadow
          .querySelector('[data-locator="c:1"]')
          ?.getAttribute("data-focused"),
      ).toBe("false");
      customMode = "async-ok";
      customLocate.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(
        customShadow
          .querySelector('[data-locator="c:1"]')
          ?.getAttribute("data-focused"),
      ).toBe("true");
      expect(customController.getSnapshot().items).toHaveLength(1);
      customController.dispose();
    });
  },
);

describe("mountViewerSelection theme sync", { tags: ["unit"] }, () => {
  function createThemedRuntime(initialTheme?: string) {
    let hostContext: { readonly theme?: string } =
      initialTheme !== undefined ? { theme: initialTheme } : {};
    const hostContextListeners = new Set<
      (ctx: { readonly theme?: string }) => void
    >();
    const unsubscribeHostContext = vi.fn();

    const runtime: ViewerSelectionRuntime = {
      get hostContext() {
        return hostContext;
      },
      subscribeHostContext(listener) {
        hostContextListeners.add(listener);
        return () => {
          hostContextListeners.delete(listener);
          unsubscribeHostContext();
        };
      },
      scheduleModelContext: vi.fn(() => Promise.resolve()),
    };

    function emitHostContext(next: { readonly theme?: string }): void {
      hostContext = next;
      for (const listener of [...hostContextListeners]) {
        listener(next);
      }
    }

    return {
      runtime,
      emitHostContext,
      hostContextListeners,
      unsubscribeHostContext,
    };
  }

  function getHost(): HTMLElement {
    const host = document.querySelector<HTMLElement>(
      "[data-ipab-selection-host]",
    );
    if (!host) {
      throw new Error("Selection Shadow DOM host not found");
    }
    return host;
  }

  it("follows initial hostContext.theme and live subscribeHostContext updates in default auto mode", () => {
    const mock = createThemedRuntime("dark");
    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "custom" },
    });

    const host = getHost();
    const styleText =
      host.shadowRoot?.querySelector("style")?.textContent ?? "";
    expect(styleText).toContain(':host([data-theme="dark"])');
    expect(styleText).toContain(':host(:not([data-theme="light"]))');
    expect(host.getAttribute("data-theme")).toBe("dark");

    mock.emitHostContext({ theme: "light" });
    expect(host.getAttribute("data-theme")).toBe("light");

    mock.emitHostContext({ theme: "high-contrast" });
    expect(host.hasAttribute("data-theme")).toBe(false);

    mock.emitHostContext({ theme: "dark" });
    expect(host.getAttribute("data-theme")).toBe("dark");

    mock.emitHostContext({});
    expect(host.hasAttribute("data-theme")).toBe(false);

    controller.dispose();
    expect(mock.unsubscribeHostContext).toHaveBeenCalledTimes(1);
    expect(mock.hostContextListeners.size).toBe(0);
  });

  it("omits data-theme when hostContext is absent or unknown", () => {
    const mock = createMockRuntime();
    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "custom" },
    });

    expect(getHost().hasAttribute("data-theme")).toBe(false);
    controller.dispose();
  });

  it("respects explicit options.theme over hostContext.theme", () => {
    const mock = createThemedRuntime("dark");
    const lightController = mountViewerSelection(mock.runtime, {
      strategy: { type: "custom" },
      theme: "light",
    });

    expect(getHost().getAttribute("data-theme")).toBe("light");
    mock.emitHostContext({ theme: "dark" });
    expect(getHost().getAttribute("data-theme")).toBe("light");
    lightController.dispose();

    const lightMock = createThemedRuntime("light");
    const darkController = mountViewerSelection(lightMock.runtime, {
      strategy: { type: "custom" },
      theme: "dark",
    });

    expect(getHost().getAttribute("data-theme")).toBe("dark");
    lightMock.emitHostContext({ theme: "light" });
    expect(getHost().getAttribute("data-theme")).toBe("dark");
    darkController.dispose();
  });

  it("supports dynamic controller.setTheme and becomes a no-op after dispose", () => {
    let capturedListener:
      ((ctx: { readonly theme?: string }) => void) | undefined;
    const runtime: ViewerSelectionRuntime = {
      hostContext: { theme: "light" },
      subscribeHostContext(listener) {
        capturedListener = listener;
        return () => {};
      },
      scheduleModelContext: vi.fn(() => Promise.resolve()),
    };

    const controller = mountViewerSelection(runtime, {
      strategy: { type: "custom" },
    });
    const host = getHost();
    expect(host.getAttribute("data-theme")).toBe("light");

    controller.setTheme("dark");
    expect(host.getAttribute("data-theme")).toBe("dark");

    capturedListener?.({ theme: "light" });
    expect(host.getAttribute("data-theme")).toBe("dark");

    controller.setTheme("light");
    expect(host.getAttribute("data-theme")).toBe("light");

    capturedListener?.({ theme: "dark" });
    expect(host.getAttribute("data-theme")).toBe("light");

    controller.setTheme("auto");
    expect(host.getAttribute("data-theme")).toBe("dark");

    capturedListener?.({});
    expect(host.hasAttribute("data-theme")).toBe(false);

    controller.dispose();
    controller.setTheme("dark");
    capturedListener?.({ theme: "light" });
    expect(host.hasAttribute("data-theme")).toBe(false);
  });
});

describe("overlay target visibility filtering", { tags: ["unit"] }, () => {
  it("respects strategy.isTargetVisible and refreshes overlays on syncDom()", () => {
    const mock = createMockRuntime();
    const root = document.createElement("div");

    const slide1 = document.createElement("section");
    slide1.setAttribute(VIEWER_TARGET_ATTR, "slide-1:title");
    slide1.setAttribute(VIEWER_LABEL_ATTR, "Slide 1 Title");
    slide1.getBoundingClientRect = () => new DOMRect(10, 20, 200, 40);

    const slide2 = document.createElement("section");
    slide2.setAttribute(VIEWER_TARGET_ATTR, "slide-2:title");
    slide2.setAttribute(VIEWER_LABEL_ATTR, "Slide 2 Title");
    slide2.getBoundingClientRect = () => new DOMRect(10, 80, 200, 40);

    root.append(slide1, slide2);
    document.body.appendChild(root);

    let activeSlide = "slide-1";
    const isTargetVisible = vi.fn(
      (locator: string, el: Element) =>
        locator.startsWith(`${activeSlide}:`) && el.isConnected,
    );

    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "dom", root, isTargetVisible },
    });

    controller.setTargets([
      { locator: "slide-1:title", label: "Slide 1 Title" },
      { locator: "slide-2:title", label: "Slide 2 Title" },
    ]);
    controller.setExpanded(true);

    const shadow = getShadow();
    // Both citations remain in snapshot and panel
    expect(controller.getSnapshot().items.map((item) => item.locator)).toEqual([
      "slide-1:title",
      "slide-2:title",
    ]);
    expect(shadow.querySelectorAll(".item")).toHaveLength(2);

    // Only slide-1 overlay box and badge are rendered
    expect(shadow.querySelectorAll(".box-selected")).toHaveLength(1);
    expect(
      [...shadow.querySelectorAll(".box-ref-badge")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["[1]"]);

    // Hovering and focusing an off-page target must not draw hover/pulse overlays
    controller.setPicking(true);
    slide2.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    expect(shadow.querySelectorAll(".box-hover")).toHaveLength(0);
    expect(shadow.querySelectorAll(".hover-pill")).toHaveLength(0);

    const focusSlide2Btn = shadow.querySelector<HTMLButtonElement>(
      '.item[data-locator="slide-2:title"] [data-action="focus"]',
    );
    focusSlide2Btn?.click();
    expect(shadow.querySelectorAll(".box-pulse")).toHaveLength(0);

    // Switch active slide and call syncDom() -> slide-2 overlay appears, slide-1 hides
    activeSlide = "slide-2";
    controller.syncDom();

    expect(controller.getSnapshot().items.map((item) => item.locator)).toEqual([
      "slide-1:title",
      "slide-2:title",
    ]);
    expect(shadow.querySelectorAll(".item")).toHaveLength(2);
    expect(shadow.querySelectorAll(".box-selected")).toHaveLength(1);
    expect(
      [...shadow.querySelectorAll(".box-ref-badge")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["[2]"]);
    expect(shadow.querySelectorAll(".box-pulse")).toHaveLength(1);

    controller.dispose();
  });

  it("automatically hides overlays for hidden CSS/attribute targets while preserving citations", () => {
    const mock = createMockRuntime();
    const root = document.createElement("div");

    const makeTarget = (locator: string, label: string): HTMLDivElement => {
      const el = document.createElement("div");
      el.setAttribute(VIEWER_TARGET_ATTR, locator);
      el.setAttribute(VIEWER_LABEL_ATTR, label);
      el.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
      return el;
    };

    const visible = makeTarget("t-visible", "Visible");
    visible.getBoundingClientRect = () => new DOMRect(20, 30, 120, 32);

    const displayNone = makeTarget("t-display-none", "Display None");
    displayNone.style.display = "none";

    const visHidden = makeTarget("t-vis-hidden", "Visibility Hidden");
    visHidden.style.visibility = "hidden";

    const visCollapse = makeTarget("t-vis-collapse", "Visibility Collapse");
    visCollapse.style.visibility = "collapse";

    const opacityZero = makeTarget("t-opacity-zero", "Opacity Zero");
    opacityZero.style.opacity = "0";

    const hiddenAttr = makeTarget("t-hidden-attr", "Hidden Attr");
    hiddenAttr.setAttribute("hidden", "");

    const inertAttr = makeTarget("t-inert-attr", "Inert Attr");
    inertAttr.setAttribute("inert", "");

    const ariaHiddenAncestor = document.createElement("section");
    ariaHiddenAncestor.setAttribute("aria-hidden", "true");
    const insideAriaHidden = makeTarget("t-aria-hidden", "Inside Aria Hidden");
    ariaHiddenAncestor.appendChild(insideAriaHidden);

    root.append(
      visible,
      displayNone,
      visHidden,
      visCollapse,
      opacityZero,
      hiddenAttr,
      inertAttr,
      ariaHiddenAncestor,
    );
    document.body.appendChild(root);

    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "dom", root },
    });

    const targets = [
      { locator: "t-visible", label: "Visible" },
      { locator: "t-display-none", label: "Display None" },
      { locator: "t-vis-hidden", label: "Visibility Hidden" },
      { locator: "t-vis-collapse", label: "Visibility Collapse" },
      { locator: "t-opacity-zero", label: "Opacity Zero" },
      { locator: "t-hidden-attr", label: "Hidden Attr" },
      { locator: "t-inert-attr", label: "Inert Attr" },
      { locator: "t-aria-hidden", label: "Inside Aria Hidden" },
    ];
    controller.setTargets(targets);
    controller.setExpanded(true);

    const shadow = getShadow();
    // All 8 citations are preserved in snapshot and panel
    expect(controller.getSnapshot().items).toHaveLength(8);
    expect(shadow.querySelectorAll(".item")).toHaveLength(8);

    // Only the genuinely visible target draws a highlight box and ref badge
    expect(shadow.querySelectorAll(".box-selected")).toHaveLength(1);
    const badges = [...shadow.querySelectorAll(".box-ref-badge")];
    expect(badges).toHaveLength(1);
    expect(badges[0]?.textContent).toBe("[1]");

    // Revealing the ancestor and calling syncDom() renders its overlay
    ariaHiddenAncestor.removeAttribute("aria-hidden");
    insideAriaHidden.getBoundingClientRect = () => new DOMRect(20, 80, 120, 32);
    controller.syncDom();

    expect(shadow.querySelectorAll(".box-selected")).toHaveLength(2);
    expect(
      [...shadow.querySelectorAll(".box-ref-badge")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["[1]", "[8]"]);

    controller.dispose();
  });
});
