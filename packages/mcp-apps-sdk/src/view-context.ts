import type { McpAppViewClient } from "./view.js";

export class McpAppRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "McpAppRpcError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isJson(value: unknown, path = new Set<unknown>()): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return true;
  if (typeof value !== "object") return Number.isFinite(value);
  if (path.has(value)) return false;
  path.add(value);
  const valid = Array.isArray(value)
    ? Array.from(value).every((entry: unknown) => isJson(entry, path))
    : (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null) &&
      Object.values(value).every((entry: unknown) => isJson(entry, path));
  path.delete(value);
  return valid;
}

export function isText(
  value: unknown,
): value is { type: "text"; text: string } {
  return (
    isRecord(value) &&
    value["type"] === "text" &&
    typeof value["text"] === "string"
  );
}

function normalize(params: unknown): string[] {
  if (params === null) return [];
  if (!isRecord(params) || !isJson(params))
    throw new TypeError("Invalid model context");
  const { content = [], structuredContent: structured } = params;
  if (!Array.isArray(content) || !content.every(isText))
    throw new TypeError("Expected text blocks");
  const texts = content
    .map((item) => item.text)
    .filter((text) => text.length > 0);
  if (structured !== undefined) {
    if (!isRecord(structured))
      throw new TypeError("Expected structuredContent object");
    const json = JSON.stringify(structured, null, 2);
    let size = 3;
    for (const [run] of json.matchAll(/`+/g))
      size = Math.max(size, run.length + 1);
    const fence = "`".repeat(size);
    const block = `${fence}json\n${json}\n${fence}`;
    if (texts.length === 1) return [`${texts[0]!}\n\n${block}`];
    texts.push(block);
  }
  return texts;
}

interface Child {
  dispose(): void;
  teardown(reason?: string): Promise<void>;
  onError(this: void, error: unknown): void;
}

interface Slot {
  embedId: string;
  child: Child;
  texts: string[];
  inFlight: boolean;
}

interface Update {
  own?: string[];
  timeout?: number;
  child?: { slot: Slot; texts: string[] };
}

interface Job {
  work: () => Promise<void>;
  resolve: () => void;
  reject: (reason: Error) => void;
}

interface Scheduled {
  texts: string[];
  timer: ReturnType<typeof setTimeout>;
  waiters: Array<{
    resolve: (result: Promise<void>) => void;
    reject: (error: Error) => void;
  }>;
}

export const viewContexts = new WeakMap<McpAppViewClient, ViewContext>();

/** One writer per parent connection. Build each snapshot only when its turn starts. */
export class ViewContext {
  private readonly slots = new Map<string, Slot>();
  private readonly children = new Set<Child>();
  private own: string[] = [];
  private pending: Scheduled | undefined;
  private failure: Error | undefined;
  private closed?: Error;
  private readonly queue: Job[] = [];
  private busy = false;

  constructor(
    private readonly request: (
      method: string,
      params: Record<string, unknown>,
      timeoutMs?: number,
    ) => Promise<unknown>,
  ) {}

  bind(embedId: string, child: Child) {
    this.slots.get(embedId)?.child.dispose();
    const slot: Slot = { embedId, child, texts: [], inFlight: false };
    this.slots.set(embedId, slot);
    this.children.add(child);
    const active = () => this.slots.get(embedId) === slot;
    return {
      update: (params: Record<string, unknown>) => {
        let texts: string[];
        try {
          texts = normalize(params);
        } catch {
          throw new McpAppRpcError(-32602, "Invalid model context");
        }
        return this.flush({ child: { slot, texts } });
      },
      message: (text: string) => this.message(text, undefined, active),
      remove: () => {
        if (!active()) return;
        this.slots.delete(embedId);
        if (!this.closed && (slot.texts.length || slot.inFlight)) {
          // A removal must compensate an in-flight snapshot before queued chat.
          void this.enqueue(() => this.write({}), true).catch(child.onError);
        }
        slot.texts = [];
      },
      release: () => this.children.delete(child),
    };
  }

  private enqueue(work: () => Promise<void>, priority = false): Promise<void> {
    if (this.closed) return Promise.reject(this.closed);
    return new Promise<void>((resolve, reject) => {
      const job = { work, resolve, reject };
      if (priority) this.queue.unshift(job);
      else this.queue.push(job);
      if (!this.busy) void this.drain();
    });
  }

  private async drain() {
    this.busy = true;
    while (this.queue.length) {
      const job = this.queue.shift()!;
      try {
        await job.work();
        job.resolve();
      } catch (error) {
        job.reject(
          error instanceof Error ? error : new Error("View request failed"),
        );
      }
    }
    this.busy = false;
  }

  private async send(
    method: string,
    params: Record<string, unknown>,
    timeout?: number,
  ) {
    const result = await this.request(method, params, timeout);
    if (
      !isRecord(result) ||
      ("isError" in result && typeof result["isError"] !== "boolean")
    )
      throw new Error(`Invalid ${method} result`);
    if (result["isError"] === true)
      throw new McpAppRpcError(-32000, `${method} rejected`);
  }

  private async write({ own, timeout, child }: Update) {
    if (child && this.slots.get(child.slot.embedId) !== child.slot) {
      if (!own) return;
      child = undefined;
    }
    const combined = [
      ...(own ?? this.own),
      ...[...this.slots.values()].flatMap((slot) =>
        slot === child?.slot ? child.texts : slot.texts,
      ),
    ];
    if (child) child.slot.inFlight = true;
    try {
      await this.send(
        "ui/update-model-context",
        {
          content: combined.map((text) => ({ type: "text", text })),
        },
        timeout,
      );
      if (this.closed) throw this.closed;
      if (own) this.own = own;
      if (child && this.slots.get(child.slot.embedId) === child.slot)
        child.slot.texts = child.texts;
      this.failure = undefined;
    } catch (error) {
      this.failure =
        error instanceof Error ? error : new Error("Context update failed");
      throw this.failure;
    } finally {
      if (child) child.slot.inFlight = false;
    }
  }

  private flush(update: Update = {}) {
    const pending = this.pending;
    if (pending) {
      clearTimeout(pending.timer);
      this.pending = undefined;
      update.own ??= pending.texts;
    }
    const result = this.enqueue(() => this.write(update));
    for (const waiter of pending?.waiters ?? []) waiter.resolve(result);
    return result;
  }

  update(params: unknown, timeout?: number, debounce?: number): Promise<void> {
    if (this.closed) return Promise.reject(this.closed);
    let texts: string[];
    try {
      texts = normalize(params);
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new TypeError("Invalid model context"),
      );
    }
    if (debounce === undefined)
      return this.flush({
        own: texts,
        ...(timeout !== undefined && { timeout }),
      });
    if (
      !this.pending &&
      !this.failure &&
      !this.busy &&
      texts.length &&
      texts.length === this.own.length &&
      texts.every((text, i) => this.own[i] === text)
    )
      return Promise.resolve();
    if (this.pending) clearTimeout(this.pending.timer);
    const timer = setTimeout(() => {
      void this.flush();
    }, debounce);
    return new Promise<void>((resolve, reject) => {
      const waiters = this.pending?.waiters ?? [];
      waiters.push({ resolve, reject });
      this.pending = { texts, timer, waiters };
    });
  }

  message(text: string, timeout?: number, active?: () => boolean) {
    if (this.pending) void this.flush();
    return this.enqueue(async () => {
      if (active && !active()) return;
      if (this.failure) throw this.failure;
      await this.send(
        "ui/message",
        { role: "user", content: [{ type: "text", text }] },
        timeout,
      );
    });
  }

  stop(reason: Error) {
    this.closed = reason;
    this.own = [];
    for (const job of this.queue.splice(0)) job.reject(reason);
    if (this.pending) {
      clearTimeout(this.pending.timer);
      for (const waiter of this.pending.waiters) waiter.reject(reason);
      this.pending = undefined;
    }
  }

  teardown(reason?: string) {
    return Promise.allSettled(
      [...this.children].map((child) => child.teardown(reason)),
    );
  }

  dispose() {
    for (const child of this.children) child.dispose();
  }
}
