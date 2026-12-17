import type { McpAppModelContextParams } from "@ipab/mcp-apps-sdk/view";
import type { ViewerSelectionRegion } from "./shared-types.js";

export type { ViewerSelectionRegion };

export const VIEWER_TARGET_ATTR = "data-ipab-target" as const;
export const VIEWER_LABEL_ATTR = "data-ipab-label" as const;
export const VIEWER_KIND_ATTR = "data-ipab-kind" as const;
export const VIEWER_EXCERPT_ATTR = "data-ipab-excerpt" as const;

const MAX_LABEL_LENGTH = 60;
const MAX_EXCERPT_LENGTH = 160;

export interface ViewerSelectionTarget {
  readonly locator: string;
  readonly label: string;
  readonly kind?: string;
  readonly excerpt?: string;
  readonly region?: ViewerSelectionRegion;
}

export interface ViewerSelectionItem extends ViewerSelectionTarget {
  /** Stable 1-based citation number ([1], [2], ...). Removing an item does not renumber remaining items; clearing all citations resets numbering to 1. */
  readonly ref: number;
}

export function formatCitationTag(ref: number): string {
  return `[${String(ref)}]`;
}

export interface ViewerSelectionPayload {
  readonly revision: number | null;
  readonly bundleCid: string | null;
  readonly items: readonly ViewerSelectionItem[];
}

export interface ViewerSelectionSnapshot extends ViewerSelectionPayload {
  readonly picking: boolean;
  readonly expanded: boolean;
}

export interface ViewerSelectionLabels {
  readonly togglePanel: string;
  readonly closePanel: string;
  readonly startPicking: string;
  readonly stopPicking: string;
  readonly selectParent: string;
  readonly copyReference: string;
  readonly copiedReference: string;
  readonly focusTarget: string;
  readonly removeTarget: string;
  readonly clearAll: string;
  readonly emptyHint: string;
  readonly usageHint: string;
  readonly pickedCount: (count: number) => string;
}

export const DEFAULT_VIEWER_SELECTION_LABELS: ViewerSelectionLabels = {
  togglePanel: "Citations",
  closePanel: "Close",
  startPicking: "Pick",
  stopPicking: "Done",
  selectParent: "Parent",
  copyReference: "Copy",
  copiedReference: "Copied",
  focusTarget: "Locate",
  removeTarget: "Remove",
  clearAll: "Clear",
  emptyHint: "Pick elements to cite as [1], [2] in chat.",
  usageHint: "Reference [1], [2] in chat · Click an item to locate",
  pickedCount: (count) => (count > 0 ? `${String(count)} cited` : "Citations"),
};

function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

export function extractDomSelectionTarget(
  element: Element,
): ViewerSelectionTarget | null {
  const rawLocator = element.getAttribute(VIEWER_TARGET_ATTR);
  const locator = rawLocator ? rawLocator.trim() : "";
  if (locator.length === 0) return null;

  const rawLabel = element.getAttribute(VIEWER_LABEL_ATTR);
  const explicitLabel = rawLabel ? compactWhitespace(rawLabel) : "";
  const fallbackText = compactWhitespace(element.textContent || "");
  const label =
    explicitLabel.length > 0
      ? truncateText(explicitLabel, MAX_LABEL_LENGTH)
      : fallbackText.length > 0
        ? truncateText(fallbackText, MAX_LABEL_LENGTH)
        : locator;

  const rawKind = element.getAttribute(VIEWER_KIND_ATTR);
  const kind = rawKind ? compactWhitespace(rawKind) : "";

  const rawExcerpt = element.getAttribute(VIEWER_EXCERPT_ATTR);
  const excerpt = rawExcerpt
    ? truncateText(compactWhitespace(rawExcerpt), MAX_EXCERPT_LENGTH)
    : "";

  return {
    locator,
    label,
    ...(kind.length > 0 ? { kind } : {}),
    ...(excerpt.length > 0 ? { excerpt } : {}),
  };
}

export function formatSelectionModelContext(
  snapshot: ViewerSelectionPayload,
): McpAppModelContextParams | null {
  if (snapshot.items.length === 0) {
    return null;
  }

  const parts: string[] = [];
  if (snapshot.revision !== null) {
    parts.push(`revision ${String(snapshot.revision)}`);
  }
  if (snapshot.bundleCid) {
    parts.push(`bundle ${snapshot.bundleCid}`);
  }
  const header =
    parts.length > 0
      ? `Viewer citations (${parts.join(", ")}):`
      : "Viewer citations:";
  const lines: string[] = [header];

  for (const item of snapshot.items) {
    const tag = formatCitationTag(item.ref);
    const kindPart = item.kind ? ` [${item.kind}]` : "";
    const regionPart = item.region
      ? item.region.unit === "px"
        ? ` @ (${String(Math.round(item.region.x))}, ${String(Math.round(item.region.y))}, ${String(Math.round(item.region.width))}x${String(Math.round(item.region.height))}px)`
        : ` @ (${item.region.x.toFixed(2)}, ${item.region.y.toFixed(2)}, ${item.region.width.toFixed(2)}x${item.region.height.toFixed(2)})`
      : "";
    lines.push(
      `${tag} ${item.label}${kindPart} (${item.locator})${regionPart}`,
    );
    if (item.excerpt) {
      lines.push(`   Excerpt: ${item.excerpt}`);
    }
  }

  const citations = snapshot.items.map((item) => ({
    ref: item.ref,
    tag: formatCitationTag(item.ref),
    locator: item.locator,
    label: item.label,
    ...(item.kind ? { kind: item.kind } : {}),
    ...(item.excerpt ? { excerpt: item.excerpt } : {}),
    ...(item.region ? { region: { ...item.region } } : {}),
  }));

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      revision: snapshot.revision,
      bundleCid: snapshot.bundleCid,
      citations,
    },
  };
}
