// @vitest-environment jsdom
import type { McpAppModelContextParams } from "@ipab/mcp-apps-sdk/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractDomSelectionTarget,
  formatSelectionFeedbackMessage,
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

function createMockRuntime(initialRevision = 1) {
  let revision = initialRevision;
  const listeners = new Set<(state: unknown) => void>();
  const scheduleModelContext = vi.fn<
    (params: McpAppModelContextParams | null) => Promise<void>
  >(() => Promise.resolve());
  const sendMessage = vi.fn<(text: string) => Promise<void>>(() =>
    Promise.resolve(),
  );

  const runtime: ViewerSelectionRuntime = {
    get current() {
      return { meta: { revision, bundle: { cid: "bafy-test" } } };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    scheduleModelContext,
    sendMessage,
  };

  function emitRevision(nextRevision: number): void {
    revision = nextRevision;
    const state = { meta: { revision } };
    for (const listener of [...listeners]) {
      listener(state);
    }
  }

  return { runtime, scheduleModelContext, sendMessage, emitRevision };
}

function getShadow(): ShadowRoot {
  const host = document.querySelector("[data-ipab-selection-host]");
  if (!host?.shadowRoot) {
    throw new Error("Selection Shadow DOM host not found");
  }
  return host.shadowRoot;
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

  it("formats model context and feedback messages cleanly", () => {
    expect(
      formatSelectionModelContext({ revision: 1, note: "   ", items: [] }),
    ).toBeNull();
    expect(
      formatSelectionFeedbackMessage({ revision: 1, note: "  ", items: [] }),
    ).toBe("");

    const noteOnlyCtx = formatSelectionModelContext({
      revision: null,
      note: "Check spacing",
      items: [],
    });
    expect(noteOnlyCtx?.content?.[0]?.text).toContain(
      "Viewer selection context",
    );
    expect(noteOnlyCtx?.content?.[0]?.text).toContain("Note: Check spacing");
    expect(noteOnlyCtx?.structuredContent).toEqual({
      revision: null,
      note: "Check spacing",
      selections: [],
    });

    const payload = {
      revision: 4,
      note: "Overall polish",
      items: [
        {
          locator: "slide:1/title",
          label: "Title",
          kind: "heading",
          excerpt: "Q4 Review",
          comment: "Make shorter",
        },
        {
          locator: "slide:1/chart",
          label: "Revenue Chart",
          comment: "",
        },
      ],
    };

    const ctx = formatSelectionModelContext(payload);
    expect(ctx?.content?.[0]?.text).toContain("revision 4");
    expect(ctx?.content?.[0]?.text).toContain(
      "1. Title [heading] (slide:1/title)",
    );
    expect(ctx?.content?.[0]?.text).toContain("Excerpt: Q4 Review");
    expect(ctx?.content?.[0]?.text).toContain("Comment: Make shorter");
    expect(ctx?.content?.[0]?.text).toContain(
      "2. Revenue Chart (slide:1/chart)",
    );
    expect(ctx?.content?.[0]?.text).toContain("Note: Overall polish");

    const msg = formatSelectionFeedbackMessage(payload);
    expect(msg).toContain("Feedback (revision 4):");
    expect(msg).toContain("1. Title [heading] (slide:1/title)");
    expect(msg).toContain("Comment: Make shorter");
    expect(msg).toContain("Note: Overall polish");

    const noRevMsg = formatSelectionFeedbackMessage({
      revision: null,
      note: "Just a note",
      items: [],
    });
    expect(noRevMsg).toBe("Feedback:\nNote: Just a note");
  });
});

describe("mountViewerSelection (DOM strategy)", { tags: ["unit"] }, () => {
  it("supports floating toggle, picking hover/click, nested parent picking, Esc exit, comments, send-and-clear, and failure preservation", async () => {
    const mock = createMockRuntime(2);
    const onPickingChange = vi.fn();
    const onSelectionsChange = vi.fn();
    const onSendError = vi.fn();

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
        togglePanel: "选择",
        send: "发送反馈",
        sendError: "发送失败",
      },
      onSendError,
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
    const sendBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="send"]',
    )!;
    const noteInput = shadow.querySelector<HTMLInputElement>(
      '[data-field="note"]',
    )!;

    // Verify i18n labels applied
    expect(fab.getAttribute("aria-label")).toBe("选择");
    expect(sendBtn.getAttribute("aria-label")).toBe("发送反馈");
    expect(panel.hidden).toBe(true);

    // Outside picking mode: clicks on DOM targets are NOT intercepted
    heading.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(normalClickSpy).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().items).toHaveLength(0);

    // Toggle panel open via FAB
    fab.click();
    expect(panel.hidden).toBe(false);
    expect(controller.getSnapshot().expanded).toBe(true);

    // Enter picking mode via pick glyph button
    pickBtn.click();
    expect(controller.getSnapshot().picking).toBe(true);
    expect(fab.getAttribute("data-picking")).toBe("true");
    expect(onPickingChange).toHaveBeenCalledWith(true);

    // Hover nested heading -> hover overlay + parent up-arrow button appear
    heading.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    const parentBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-action="select-parent"]',
    );
    expect(parentBtn).not.toBeNull();

    // Click parent button -> selects parent section
    parentBtn!.click();
    expect(controller.getSnapshot().items.map((i) => i.locator)).toEqual([
      "sec-1",
    ]);

    // Alt+Click on nested heading -> toggles parent section (removes sec-1)
    heading.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        altKey: true,
      }),
    );
    expect(controller.getSnapshot().items).toHaveLength(0);

    // Normal click in picking mode -> selects heading & blocks underlying listener
    heading.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(normalClickSpy).toHaveBeenCalledTimes(1); // still 1, prevented!
    para.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(controller.getSnapshot().items.map((i) => i.locator)).toEqual([
      "sec-1/h1",
      "p-2",
    ]);

    const badge = shadow.querySelector<HTMLSpanElement>(".badge")!;
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe("2");

    // Edit comment on first item and overall note via DOM inputs
    const commentInput = shadow.querySelector<HTMLInputElement>(
      '[data-locator="sec-1/h1"] [data-field="comment"]',
    )!;
    commentInput.value = "Tighten wording";
    commentInput.dispatchEvent(new Event("input", { bubbles: true }));

    noteInput.value = "Keep tone concise";
    noteInput.dispatchEvent(new Event("input", { bubbles: true }));

    expect(mock.scheduleModelContext).toHaveBeenCalled();

    // Focus/locate target triggers scrollIntoView and pulse box
    const scrollIntoView = vi.fn();
    Object.defineProperty(heading, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const focusBtn = shadow.querySelector<HTMLButtonElement>(
      '[data-locator="sec-1/h1"] [data-action="focus"]',
    )!;
    focusBtn.click();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(shadow.querySelector(".box-pulse")).not.toBeNull();

    // Escape exits picking mode
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(controller.getSnapshot().picking).toBe(false);
    expect(onPickingChange).toHaveBeenLastCalledWith(false);

    // Re-enter picking to verify send() turns it off on success
    controller.setPicking(true);

    // Send failure preserves state and displays concise error
    mock.sendMessage.mockRejectedValueOnce(new Error("host offline"));
    const failed = await controller.send();
    expect(failed).toBe(false);
    expect(onSendError).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().items).toHaveLength(2);
    expect(controller.getSnapshot().note).toBe("Keep tone concise");
    expect(shadow.querySelector(".error")?.textContent).toBe("发送失败");

    // Send success clears items, comments, note, turns off picking, collapses panel, clears model context
    const sent = await controller.send();
    expect(sent).toBe(true);
    expect(mock.sendMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("1. Main Heading [heading] (sec-1/h1)"),
    );
    expect(mock.sendMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("Comment: Tighten wording"),
    );
    expect(mock.sendMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("Note: Keep tone concise"),
    );
    expect(controller.getSnapshot()).toEqual({
      picking: false,
      expanded: false,
      revision: 2,
      note: "",
      items: [],
    });
    expect(mock.scheduleModelContext).toHaveBeenLastCalledWith(null, {
      debounceMs: 0,
    });

    // Empty send returns false
    expect(await controller.send()).toBe(false);

    // Close & clear buttons
    controller.setExpanded(true);
    controller.setNote("temp");
    clearBtn.click();
    expect(controller.getSnapshot().note).toBe("");
    closeBtn.click();
    expect(controller.getSnapshot().expanded).toBe(false);

    controller.dispose();
    controller.dispose(); // idempotent
    expect(document.querySelector("[data-ipab-selection-host]")).toBeNull();
  });

  it("syncs DOM targets on runtime revision change: updates labels/excerpts and prunes removed targets", () => {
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
    controller.setComment("a", "Keep this comment");
    controller.addTarget({ locator: "b", label: "Beta" });

    // Agent edits DOM: renames "a" and deletes "b"
    const aEl = root.querySelector('[data-ipab-target="a"]')!;
    aEl.setAttribute("data-ipab-label", "Alpha Updated");
    root.querySelector('[data-ipab-target="b"]')!.remove();

    mock.emitRevision(2);

    const snap = controller.getSnapshot();
    expect(snap.revision).toBe(2);
    expect(snap.items).toEqual([
      {
        locator: "a",
        label: "Alpha Updated",
        comment: "Keep this comment",
      },
    ]);

    controller.dispose();
  });
});

describe("mountViewerSelection (Custom strategy)", { tags: ["unit"] }, () => {
  it("supports custom callbacks, controller mutations, comment preservation, and send-and-clear", async () => {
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

    // addTarget upsert preserves comment
    controller.addTarget({ locator: "node-1", label: "Node 1", kind: "box" });
    controller.setComment("node-1", "Resize wider");
    controller.addTarget({
      locator: "node-1",
      label: "Node 1 Renamed",
      kind: "box",
    });
    expect(controller.getSnapshot().items).toEqual([
      {
        locator: "node-1",
        label: "Node 1 Renamed",
        kind: "box",
        comment: "Resize wider",
      },
    ]);

    // setTargets preserves surviving comments and deduplicates
    controller.setTargets([
      { locator: "node-1", label: "Node 1 Final", kind: "box" },
      { locator: "node-1", label: "Duplicate Ignored" },
      { locator: "node-2", label: "Node 2" },
    ]);
    expect(controller.getSnapshot().items).toEqual([
      {
        locator: "node-1",
        label: "Node 1 Final",
        kind: "box",
        comment: "Resize wider",
      },
      {
        locator: "node-2",
        label: "Node 2",
        comment: "",
      },
    ]);

    // Locate button triggers custom onFocusTarget
    controller.setExpanded(true);
    const shadow = getShadow();
    shadow
      .querySelector<HTMLButtonElement>(
        '[data-locator="node-1"] [data-action="focus"]',
      )!
      .click();
    expect(onFocusTarget).toHaveBeenCalledWith("node-1");

    // Remove button removes single item
    shadow
      .querySelector<HTMLButtonElement>(
        '[data-locator="node-2"] [data-action="remove"]',
      )!
      .click();
    expect(controller.getSnapshot().items).toHaveLength(1);

    // syncDom is a safe no-op in custom strategy
    controller.syncDom();

    // Send & clear
    controller.setNote("Apply layout fix");
    expect(await controller.send()).toBe(true);
    expect(controller.getSnapshot().items).toEqual([]);
    expect(controller.getSnapshot().note).toBe("");
    expect(controller.getSnapshot().picking).toBe(false);
    expect(controller.getSnapshot().expanded).toBe(false);
    expect(mock.scheduleModelContext).toHaveBeenLastCalledWith(null, {
      debounceMs: 0,
    });

    controller.dispose();
  });

  it("handles edge cases: idempotent mutations, concurrent send guard, viewport resize/scroll, pulse timeout, and post-dispose safety", async () => {
    vi.useFakeTimers();
    let resolveSend!: () => void;
    const mock = createMockRuntime(1);
    mock.sendMessage.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );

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
    controller.setComment("missing", "noop");
    controller.setNote("");

    controller.addTarget({ locator: "x", label: "Item X" });
    controller.addTarget({ locator: "x", label: "Item X" }); // identical no-op
    controller.setComment("x", "Note 1");
    controller.setComment("x", "Note 1"); // unchanged no-op

    // Hover non-target and text node inside target, plus viewport resize/scroll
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
    // Alt+Click on top-level target with no parent falls back to self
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

    // Focus target pulse timer expires
    const shadow = getShadow();
    shadow
      .querySelector<HTMLButtonElement>(
        '[data-locator="x"] [data-action="focus"]',
      )!
      .click();
    expect(shadow.querySelector(".box-pulse")).not.toBeNull();
    vi.advanceTimersByTime(950);
    expect(shadow.querySelector(".box-pulse")).toBeNull();

    // Concurrent send() returns false while in flight
    const firstSend = controller.send();
    expect(await controller.send()).toBe(false);
    resolveSend();
    expect(await firstSend).toBe(true);

    // Clear with items & kind toggling on existing row
    controller.addTarget({ locator: "x", label: "Item X", kind: "card" });
    controller.addTarget({ locator: "x", label: "Item X" }); // removes kind pill
    controller.addTarget({ locator: "x", label: "Item X", kind: "section" }); // restores kind pill
    controller.clear();
    expect(controller.getSnapshot().items).toHaveLength(0);

    // Revision update with note-only still syncs model context
    controller.setNote("Note only");
    mock.emitRevision(9);

    // Dispose mid-flight on send() resolve and reject
    let resolveMid!: () => void;
    mock.sendMessage.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveMid = resolve;
        }),
    );
    const midPromise = controller.send();
    controller.dispose();
    resolveMid();
    expect(await midPromise).toBe(true);

    // Post-dispose safety
    controller.setPicking(true);
    controller.setExpanded(true);
    controller.addTarget({ locator: "y", label: "Y" });
    controller.removeTarget("x");
    expect(controller.toggleTarget({ locator: "y", label: "Y" })).toBe(false);
    controller.setTargets([{ locator: "y", label: "Y" }]);
    controller.setComment("x", "z");
    controller.setNote("z");
    controller.clear();
    controller.syncDom();
    expect(await controller.send()).toBe(false);

    // Dispose mid-flight on send() reject
    let rejectMid!: (err: Error) => void;
    mock.sendMessage.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectMid = reject;
        }),
    );
    const c2 = mountViewerSelection(mock.runtime, {
      strategy: { type: "custom" },
    });
    c2.setNote("will reject");
    const midReject = c2.send();
    c2.dispose();
    rejectMid(new Error("aborted"));
    expect(await midReject).toBe(false);

    // DOM strategy with default root (document), syncDom no-op, focus missing element, and send button click
    const minimalRuntime: ViewerSelectionRuntime = {
      scheduleModelContext: vi.fn(() => Promise.reject(new Error("sync fail"))),
      sendMessage: vi.fn(() => Promise.resolve()),
    };
    const c3 = mountViewerSelection(minimalRuntime, {
      strategy: { type: "dom" },
    });
    c3.setExpanded(true);
    c3.addTarget({ locator: "missing-el", label: "Missing" });
    const shadow3 = getShadow();
    shadow3
      .querySelector<HTMLButtonElement>(
        '[data-locator="missing-el"] [data-action="focus"]',
      )!
      .click();
    shadow3.querySelector<HTMLButtonElement>('[data-action="send"]')!.click();
    await Promise.resolve();
    c3.syncDom();
    c3.dispose();
  });
});
