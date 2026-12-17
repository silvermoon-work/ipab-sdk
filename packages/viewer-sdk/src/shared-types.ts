export interface ViewerTargetInfo {
  readonly uri: string;
  readonly writable: boolean;
  readonly baseCid: string;
}

export interface ViewerPendingDraft {
  readonly baseCid: string;
  readonly draftCid: string;
  readonly remoteCid: string;
  readonly updatedAt: string;
}

export type ViewerSessionStatus = "open" | "closing" | "closed" | "aborted";

export interface ViewerBundleInfo {
  readonly cid: string;
  readonly typeCid: string;
  readonly title?: string;
  readonly description?: string;
}

export interface ViewerSelectionRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Coordinate unit relative to the anchor element's bounding box: "ratio" (0..1, default) or "px". */
  readonly unit?: "ratio" | "px";
}

export interface ViewerCitationDirectiveItem {
  readonly locator: string;
  readonly ref?: number;
  readonly label?: string;
  readonly kind?: string;
  readonly excerpt?: string;
  readonly region?: ViewerSelectionRegion;
}

export interface ViewerCitationsDirective {
  readonly seq: number;
  /** Present when replacing/clearing citations; omitted when only updating panel/picking/focus state. */
  readonly citations?: readonly ViewerCitationDirectiveItem[];
  /** Open or collapse the Citations panel; omitted leaves current panel state unchanged. */
  readonly panelOpen?: boolean;
  /** Enable or disable interactive picking/inspect mode; omitted leaves current picking state unchanged. */
  readonly picking?: boolean;
  /** Target locator string or 1-based citation ref number to highlight/focus in both page and panel. */
  readonly focus?: string | number;
  /** Whether focusing scrolls the page target into view (defaults to true; set false to suppress page scroll). */
  readonly scroll?: boolean;
}

export interface ViewerSessionMeta {
  readonly revision: number;
  readonly confirmedCid: string;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly status: ViewerSessionStatus;
  readonly bundle: ViewerBundleInfo;
  readonly target: ViewerTargetInfo | null;
  readonly pendingDraft: ViewerPendingDraft | null;
  readonly citations?: ViewerCitationsDirective | null;
  readonly viewState?: unknown;
  readonly viewStateSeq?: number;
}

export interface ViewerSessionState<Model = unknown> {
  readonly model: Model;
  readonly meta: ViewerSessionMeta;
}

export type ViewerSaveResult =
  | {
      readonly status: "saved";
      readonly bundleCid: string;
      readonly revision: number;
      readonly uri: string | null;
    }
  | {
      readonly status: "unchanged";
      readonly bundleCid: string;
      readonly revision: number;
      readonly uri: string | null;
    }
  | {
      readonly status: "conflict";
      readonly uri: string;
      readonly baseCid: string;
      readonly localCid: string;
      readonly remoteCid: string | null;
      readonly revision: number;
    };

export type ViewerSessionOutcome =
  | {
      readonly status: "closed";
      readonly bundleCid: string;
      readonly revision: number;
    }
  | {
      readonly status: "aborted";
    };
