import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IpabChannel, JsonRpcMessage, VfsNode } from "@ipab/app-sdk";
import { createIpabChannelTransport } from "@ipab/mcp-apps-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { defineEditor, runEditor, type OpenHostContext } from "../src/index.js";
import { gate, nextTurn, observe } from "./query-fixtures.js";

const BUNDLE_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

const noteModel = z.object({ text: z.string() }).strict();
const noteType = { contentType: "application/json" };

const testEditor = defineEditor({
  name: "drain-test",
  version: "1.0.0",
  model: noteModel,
  codecs: [
    {
      type: noteType,
      load: () => ({ text: "initial" }),
      save: (value) => ({
        "entry.json": new TextEncoder().encode(JSON.stringify(value)),
      }),
    },
  ],
  operators: {
    update_note: {
      description: "Update note",
      input: z.object({ text: z.string() }).strict(),
      apply: (_prev, input) => ({ model: { text: input.text } }),
    },
  },
});

function createDelayedChannelPair(options: {
  readonly sendDelayMs: number;
  readonly events: string[];
  readonly calls: Map<string, unknown>;
  readonly flushed: unknown[];
}) {
  let closed = false;
  const serverListeners = new Set<(m: JsonRpcMessage) => void>();
  const pendingServerMessages: JsonRpcMessage[] = [];
  const clientListeners = new Set<(m: JsonRpcMessage) => void>();
  const serverCloseListeners = new Set<(reason?: string) => void>();
  const clientCloseListeners = new Set<(reason?: string) => void>();

  function closeBoth(reason?: string): Promise<void> {
    if (closed) return Promise.resolve();
    closed = true;
    options.events.push(`channel-close:${reason ?? ""}`);
    for (const l of [...serverCloseListeners]) l(reason);
    for (const l of [...clientCloseListeners]) l(reason);
    return Promise.resolve();
  }

  const serverChannel: IpabChannel = {
    channelId: "ch-drain",
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    async send(message) {
      if (closed) throw new Error("closed");
      await new Promise((resolve) => setTimeout(resolve, options.sendDelayMs));
      if ("result" in message) {
        options.events.push("response-flushed");
        options.flushed.push(message["id"]);
      }
      for (const l of [...clientListeners]) l(message);
    },
    onMessage(listener) {
      serverListeners.add(listener);
      for (const message of pendingServerMessages.splice(0)) listener(message);
      return () => serverListeners.delete(listener);
    },
    onClose(listener) {
      serverCloseListeners.add(listener);
      return () => serverCloseListeners.delete(listener);
    },
    close: closeBoth,
  };

  const clientChannel: IpabChannel = {
    channelId: "ch-drain",
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    send(message) {
      if (closed) return Promise.reject(new Error("closed"));
      if (message["method"] === "tools/call") {
        const params = message["params"] as { name: string };
        options.calls.set(params.name, message["id"]);
      }
      queueMicrotask(() => {
        if (closed) return;
        if (serverListeners.size === 0) {
          pendingServerMessages.push(message);
          return;
        }
        for (const l of [...serverListeners]) l(message);
      });
      return Promise.resolve();
    },
    onMessage(listener) {
      clientListeners.add(listener);
      return () => clientListeners.delete(listener);
    },
    onClose(listener) {
      clientCloseListeners.add(listener);
      return () => clientCloseListeners.delete(listener);
    },
    close: closeBoth,
  };

  return { serverChannel, clientChannel };
}

describe(
  "Draining channel flushes terminal tool replies before closing",
  { tags: ["mock"] },
  () => {
    it.each([false, true])(
      "flushes terminal tool responses by id before closing the channel, ignoring poll=%s",
      async (withPoll) => {
        const events: string[] = [];
        const calls = new Map<string, unknown>();
        const flushed: unknown[] = [];
        const blocker = gate();
        let pollSignal: AbortSignal | undefined;
        let onChannelOpened!: (clientChannel: IpabChannel) => void;
        const channelReady = new Promise<IpabChannel>((resolve) => {
          onChannelOpened = resolve;
        });

        const files: Record<string, Uint8Array> = {
          ".bundle.yaml": new TextEncoder().encode(
            "title: Drain\nentry: entry.json\ntype: type.json\n",
          ),
          "type.json": new TextEncoder().encode(JSON.stringify(noteType)),
          "entry.json": new TextEncoder().encode(
            JSON.stringify({ text: "initial" }),
          ),
        };

        const submitBundleResult = vi.fn(async () => {});
        const context: OpenHostContext = {
          abiVersion: 1,
          appCid: BUNDLE_CID,
          capabilities: new Set(["channels", "open-session"]),
          get(target, path): Promise<VfsNode> {
            if (path === undefined) {
              return Promise.resolve({
                type: "directory",
                cid: target,
                entries: Object.keys(files).map((name) => ({
                  name,
                  type: "file" as const,
                  cid: target,
                })),
              });
            }
            const bytes = files[path]!;
            return Promise.resolve({
              type: "file",
              cid: target,
              content: ReadableStream.from([bytes]),
            });
          },
          put: vi.fn(() => Promise.resolve(BUNDLE_CID)),
          openChannel: vi.fn(() => {
            const pair = createDelayedChannelPair({
              sendDelayMs: 25,
              events,
              calls,
              flushed,
            });
            onChannelOpened(pair.clientChannel);
            return Promise.resolve(pair.serverChannel);
          }),
          beginOpenSession: vi.fn(async () => {}),
          cancelOpenSession: vi.fn(async () => {}),
          deriveBundle: vi.fn(() => Promise.resolve(BUNDLE_CID)),
          submitBundleResult,
        };

        const running = runEditor({
          editor: withPoll
            ? defineEditor({
                ...testEditor,
                queries: {
                  wait_for_change: {
                    description:
                      "Ignore cancellation until explicitly released",
                    input: z.object({}),
                    async execute(_model, _input, ctx) {
                      pollSignal = ctx.signal;
                      await blocker.wait;
                      return { content: [{ type: "text", text: "too late" }] };
                    },
                  },
                },
              })
            : testEditor,
          bundleCid: BUNDLE_CID,
          context,
        });

        const clientChannel = await channelReady;
        const client = new Client({ name: "drain-client", version: "1.0.0" });
        await client.connect(createIpabChannelTransport(clientChannel));

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const outcome = observe(running);
        try {
          const poll = withPoll
            ? observe(
                client.callTool({ name: "wait_for_change", arguments: {} }),
              )
            : undefined;
          await nextTurn();
          if (withPoll) expect(pollSignal?.aborted).toBe(false);
          flushed.length = 0;
          events.length = 0;
          const closeRes = observe(
            client.callTool({ name: "close", arguments: {} }),
          );
          await vi.advanceTimersByTimeAsync(24);
          expect(flushed).toEqual([]);
          expect(clientChannel.closed).toBe(false);
          expect(outcome.status).toBe("pending");
          await vi.advanceTimersByTimeAsync(26);
          await nextTurn();
          if (withPoll) {
            expect(pollSignal?.aborted).toBe(true);
            expect(poll?.value).toMatchObject({
              isError: true,
              content: [{ type: "text", text: "Open session is closing" }],
            });
          }
          expect(calls.size).toBe(withPoll ? 2 : 1);
          expect(new Set(flushed)).toEqual(new Set(calls.values()));
          expect(flushed).toHaveLength(calls.size);
          expect(closeRes.value?.structuredContent).toEqual({
            status: "closed",
            bundleCid: BUNDLE_CID,
            revision: 0,
          });

          expect(outcome.value).toEqual({
            status: "closed",
            bundleCid: BUNDLE_CID,
            revision: 0,
          });

          const flushedIdx = events.lastIndexOf("response-flushed");
          const closedIdx = events.findIndex((e) =>
            e.startsWith("channel-close:"),
          );
          expect(flushedIdx).toBeGreaterThanOrEqual(0);
          expect(closedIdx).toBeGreaterThan(flushedIdx);
          blocker.release();
          await vi.advanceTimersByTimeAsync(100);
          expect(flushed).toHaveLength(calls.size);
          expect(submitBundleResult).toHaveBeenCalledTimes(1);
        } finally {
          blocker.release();
          try {
            await vi.advanceTimersByTimeAsync(100);
            await client.close();
            await running;
          } finally {
            vi.useRealTimers();
          }
        }
      },
    );
  },
);
