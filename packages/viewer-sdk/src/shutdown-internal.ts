import type { ViewerOperationOptions } from "./declarations.js";
import type { ViewerSession } from "./session.js";

export type ViewerSessionShutdownPrepareResult =
  | {
      readonly status: "ready";
      readonly draftSuspended: boolean;
    }
  | {
      readonly status: "rejected";
      readonly code: "UNSAVED_CHANGES" | "DRAFT_SAVE_FAILED" | "ABORTED";
      readonly reason: string;
    };

export type PrepareViewerSessionShutdownFn = (
  options?: ViewerOperationOptions,
) => Promise<ViewerSessionShutdownPrepareResult>;

const prepareRegistry = new WeakMap<object, PrepareViewerSessionShutdownFn>();

export function registerPrepareViewerSessionShutdown<Model>(
  session: ViewerSession<Model>,
  prepare: PrepareViewerSessionShutdownFn,
): void {
  prepareRegistry.set(session, prepare);
}

export function prepareViewerSessionShutdown<Model>(
  session: ViewerSession<Model>,
  options?: ViewerOperationOptions,
): Promise<ViewerSessionShutdownPrepareResult> {
  return prepareRegistry.get(session)!(options);
}
