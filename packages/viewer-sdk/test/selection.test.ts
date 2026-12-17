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
  it("opens panel and enters picking on FAB click, shows [1]/[2] badges, usage hint, clipboard copy feedback, locate/remove/clear, and Escape", async () => {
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
        copiedReference: "已复制",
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

    // No composer or send button in citation-only mode
    expect(shadow.querySelector('[data-action="send"]')).toBeNull();
    expect(shadow.querySelector('[data-field="comment"]')).toBeNull();
    expect(fab.getAttribute("aria-label")).toBe("引用");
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

    // Overlay badges and row badges display [1], [2]
    const overlayBadges = [...shadow.querySelectorAll(".box-ref-badge")].map(
      (el) => el.textContent,
    );
    expect(overlayBadges).toEqual(["[1]", "[2]"]);
    const rowBadges = [...shadow.querySelectorAll(".ref-badge")].map(
      (el) => el.textContent,
    );
    expect(rowBadges).toEqual(["[1]", "[2]"]);

    const badge = shadow.querySelector<HTMLSpanElement>(".badge")!;
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe("2");
    expect(shadow.querySelector(".count")?.textContent).toBe("2 cited");

    // Clicking item row copies [1] to clipboard and shows brief copied feedback
    const copyBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-locator="sec-1/h1"] [data-action="copy"]',
    )!;
    copyBtn.click();
    await Promise.resolve();
    expect(writeText).toHaveBeenLastCalledWith("[1]");
    expect(copyBtn.getAttribute("data-copied")).toBe("true");
    expect(copyBtn.title).toBe("已复制");
    const copiedPill = copyBtn.querySelector<HTMLSpanElement>(".copied-pill")!;
    expect(copiedPill.hidden).toBe(false);

    // After timeout, copied feedback reverts cleanly
    vi.advanceTimersByTime(1250);
    expect(copyBtn.getAttribute("data-copied")).toBeNull();
    expect(copiedPill.hidden).toBe(true);
    expect(copyBtn.title).toBe("Copy [1]");

    // Clicking Locate button scrolls and pulses target
    const scrollIntoView = vi.fn();
    Object.defineProperty(heading, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    shadow
      .querySelector<HTMLButtonElement>(
        '[data-locator="sec-1/h1"] [data-action="focus"]',
      )!
      .click();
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

  it("syncs DOM targets on runtime revision change: preserves citation refs, updates labels, and prunes removed targets", () => {
    const mock = createMockRuntime(1);
    const root = document.createElement("div");
    root.innerHTML = `
      <div data-ipab-target="a" data-ipab-label="Alpha">Alpha</div>
      <div data-ipab-target="b" data-ipab-label="Beta">Beta</div>
    `;
    document.body.appendChild(root);

    const controller = mountViewerSelection(mock.runtime, {
      strategy: { type: "dom", root },
      position: "top-right",
    });

    controller.addTarget({ locator: "a", label: "Alpha" });
    controller.addTarget({ locator: "b", label: "Beta" });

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
    ]);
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
    expect(onFocusTarget).toHaveBeenCalledWith("node-2");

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

    // Removing all DOM targets prunes citations on subscriber update
    elA.remove();
    for (const listener of listeners) {
      listener({ meta: null });
    }
    expect(c2.getSnapshot().items).toHaveLength(0);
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

    // Stale seq <= 1 is ignored (does not clear or collapse; syncDom keeps live DOM targets)
    emit({ seq: 1, citations: [], panelOpen: false });
    expect(controller.getSnapshot().expanded).toBe(true);
    expect(controller.getSnapshot().items.map((i) => i.locator)).toEqual([
      "sec-1",
      "p-2",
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
