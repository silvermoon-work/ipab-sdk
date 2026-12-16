import type {
  EmbeddedSessionHostBridge,
  EmbeddedSessionIframeContentWindowLike,
  EmbeddedSessionWindowLike,
} from "./embedded-session-host.js";
import type { McpAppMessageEventLike } from "./view.js";
import { isJson, isRecord, McpAppRpcError } from "./view-context.js";

export function createToolNotifications(
  post: (message: unknown) => boolean,
): Pick<
  EmbeddedSessionHostBridge,
  | "notifyToolInputPartial"
  | "notifyToolInput"
  | "notifyToolResult"
  | "notifyToolCancelled"
> {
  let phase: "streaming" | "input" | "done" = "streaming";
  function notify(
    method: string,
    params: unknown,
    next: typeof phase,
  ): boolean {
    if (
      !isJson(params) ||
      !post({ jsonrpc: "2.0", method: `ui/notifications/${method}`, params })
    )
      return false;
    phase = next;
    return true;
  }
  return {
    notifyToolInputPartial: (params) =>
      phase === "streaming" &&
      isRecord(params) &&
      isRecord(params.arguments) &&
      notify("tool-input-partial", params, "streaming"),
    notifyToolInput: (params) =>
      phase === "streaming" &&
      isRecord(params) &&
      isRecord(params.arguments) &&
      notify("tool-input", params, "input"),
    notifyToolResult: (result) =>
      phase === "input" &&
      isRecord(result) &&
      Array.isArray(result.content) &&
      notify("tool-result", result, "done"),
    notifyToolCancelled: (params) =>
      phase !== "done" &&
      isRecord(params) &&
      (params.reason === undefined || typeof params.reason === "string") &&
      notify("tool-cancelled", params, "done"),
  };
}

let nextTeardownId = 1;

/** Business listeners are gone before teardown; the remaining listener only accepts this reply. */
export function createTeardown(
  win: EmbeddedSessionWindowLike,
  timeoutMs: number,
  stop: () => EmbeddedSessionIframeContentWindowLike | null,
  release: () => void,
) {
  let outcome: Promise<void> | undefined;
  let interrupt: (() => void) | undefined;

  function teardown(reason?: string): Promise<void> {
    if (outcome) return outcome;
    const target = stop();
    if (!target) {
      release();
      return (outcome = Promise.resolve());
    }
    const id = `teardown-${nextTeardownId++}`;
    outcome = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        finish(new Error("Embedded View teardown timed out"));
      }, timeoutMs);
      function finish(error?: Error) {
        clearTimeout(timer);
        win.removeEventListener("message", onReply);
        interrupt = undefined;
        release();
        if (error) reject(error);
        else resolve();
      }
      function onReply({ source, data }: McpAppMessageEventLike) {
        if (
          source !== target ||
          !isRecord(data) ||
          data["jsonrpc"] !== "2.0" ||
          data["id"] !== id ||
          "method" in data
        )
          return;
        const error = data["error"];
        if (
          !("result" in data) &&
          isRecord(error) &&
          typeof error["code"] === "number" &&
          typeof error["message"] === "string"
        ) {
          finish(
            new McpAppRpcError(error["code"], error["message"], error["data"]),
          );
        } else if (!("error" in data) && isRecord(data["result"])) finish();
      }
      interrupt = () => {
        finish(new Error("Embedded View teardown interrupted"));
      };
      win.addEventListener("message", onReply);
      try {
        target.postMessage(
          {
            jsonrpc: "2.0",
            id,
            method: "ui/resource-teardown",
            params: reason === undefined ? {} : { reason },
          },
          "*",
        );
      } catch (error) {
        finish(
          error instanceof Error ? error : new Error("Failed to send teardown"),
        );
      }
    });
    return outcome;
  }

  function dispose() {
    if (outcome) {
      interrupt?.();
      return;
    }
    outcome = Promise.resolve();
    const target = stop();
    try {
      target?.postMessage(
        {
          jsonrpc: "2.0",
          id: `teardown-${nextTeardownId++}`,
          method: "ui/resource-teardown",
          params: {},
        },
        "*",
      );
    } catch {
      // A destroyed frame may already be unreachable.
    } finally {
      release();
    }
  }
  return { teardown, dispose };
}
