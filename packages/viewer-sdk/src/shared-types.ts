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

export interface ViewerSessionMeta {
  readonly revision: number;
  readonly confirmedCid: string;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly status: ViewerSessionStatus;
  readonly bundle: ViewerBundleInfo;
  readonly target: ViewerTargetInfo | null;
  readonly pendingDraft: ViewerPendingDraft | null;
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
