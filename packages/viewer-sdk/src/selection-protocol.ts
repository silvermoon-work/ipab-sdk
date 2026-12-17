import type { McpAppModelContextParams } from "@ipab/mcp-apps-sdk/view";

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
}

export interface ViewerSelectionItem extends ViewerSelectionTarget {
  readonly comment: string;
}

export interface ViewerSelectionPayload {
  readonly revision: number | null;
  readonly note: string;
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
  readonly focusTarget: string;
  readonly removeTarget: string;
  readonly clearAll: string;
  readonly send: string;
  readonly sending: string;
  readonly commentPlaceholder: string;
  readonly notePlaceholder: string;
  readonly emptyHint: string;
  readonly sendError: string;
  readonly pickedCount: (count: number) => string;
}

export const DEFAULT_VIEWER_SELECTION_LABELS: ViewerSelectionLabels = {
  togglePanel: "Selections",
  closePanel: "Close",
  startPicking: "Pick targets",
  stopPicking: "Stop picking",
  selectParent: "Select parent",
  focusTarget: "Locate target",
  removeTarget: "Remove",
  clearAll: "Clear all",
  send: "Send feedback",
  sending: "Sending...",
  commentPlaceholder: "Add a comment...",
  notePlaceholder: "Overall note (optional)...",
  emptyHint: "Pick elements to reference in feedback.",
  sendError: "Failed to send feedback.",
  pickedCount: (count) => `${String(count)} selected`,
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

function formatSelectionLines(
  items: readonly ViewerSelectionItem[],
): readonly string[] {
  return items.map((item, index) => {
    const headerParts = [`${String(index + 1)}. ${item.label}`];
    if (item.kind) {
      headerParts.push(`[${item.kind}]`);
    }
    headerParts.push(`(${item.locator})`);
    const lines = [headerParts.join(" ")];
    if (item.excerpt) {
      lines.push(`   Excerpt: ${item.excerpt}`);
    }
    const comment = item.comment.trim();
    if (comment.length > 0) {
      lines.push(`   Comment: ${comment}`);
    }
    return lines.join("\n");
  });
}

export function formatSelectionModelContext(
  snapshot: ViewerSelectionPayload,
): McpAppModelContextParams | null {
  const trimmedNote = snapshot.note.trim();
  if (snapshot.items.length === 0 && trimmedNote.length === 0) {
    return null;
  }

  const lines: string[] = [];
  const header =
    snapshot.revision !== null
      ? `Viewer selection context (revision ${String(snapshot.revision)})`
      : "Viewer selection context";
  lines.push(header);

  if (snapshot.items.length > 0) {
    lines.push(...formatSelectionLines(snapshot.items));
  }
  if (trimmedNote.length > 0) {
    lines.push(`Note: ${trimmedNote}`);
  }

  const selections = snapshot.items.map((item) => {
    const comment = item.comment.trim();
    return {
      locator: item.locator,
      label: item.label,
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.excerpt ? { excerpt: item.excerpt } : {}),
      ...(comment.length > 0 ? { comment } : {}),
    };
  });

  const structuredContent: Record<string, unknown> = {
    revision: snapshot.revision,
    ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
    selections,
  };

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent,
  };
}

export function formatSelectionFeedbackMessage(
  snapshot: ViewerSelectionPayload,
): string {
  const trimmedNote = snapshot.note.trim();
  if (snapshot.items.length === 0 && trimmedNote.length === 0) {
    return "";
  }

  const lines: string[] = [];
  if (snapshot.revision !== null) {
    lines.push(`Feedback (revision ${String(snapshot.revision)}):`);
  } else {
    lines.push("Feedback:");
  }

  if (snapshot.items.length > 0) {
    lines.push(...formatSelectionLines(snapshot.items));
  }
  if (trimmedNote.length > 0) {
    lines.push(`Note: ${trimmedNote}`);
  }

  return lines.join("\n");
}
