import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { encodeSchema, type BundleType } from "@ipab/bundle/data";
import {
  createEditorMcpServer,
  createOpenSession,
  defineEditor,
  type OpenBundleReader,
  type OpenStorage,
} from "../src/index.js";
import { bootEditorView, OpenViewSyncError } from "../src/mcp-apps/view.js";
import type {
  McpAppMessageEventLike,
  McpAppWindowLike,
} from "@ipab/mcp-apps-sdk/view";

const noteType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["text"],
    properties: { text: { type: "string" } },
    additionalProperties: false,
  },
};

const NOTE_TYPE_CID = (await encodeSchema(noteType)).cid.toString();
const INITIAL_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const DERIVED_CID =
  "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";
const HEAD_CID = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

const noteModel = z.object({ text: z.string() }).strict();

function makeEditor() {
  return defineEditor({
    name: "note-editor",
    version: "1.0.0",
    model: noteModel,
    codecs: [
      {
        type: noteType,
        load: () => ({ text: "initial" }),
        save: (model) => ({
          "data.json": new TextEncoder().encode(JSON.stringify(model)),
        }),
      },
    ],
    queries: {
      read_note: {
        description: "Read note",
        input: z.object({}).strict(),
        viewUri: "ui://note/editor.html",
        execute: (model) => ({
          content: [{ type: "text", text: model.text }],
        }),
      },
    },
    operators: {
      set_text: {
        description: "Set text",
        input: z.object({ text: z.string() }).strict(),
        apply: (_model, input) => ({
          model: { text: input.text },
          result: { content: [{ type: "text", text: input.text }] },
        }),
      },
    },
    views: [
      {
        name: "editor",
        resourceUri: "ui://note/editor.html",
        entry: "resources/mcp/editor.html",
      },
    ],
  });
}

async function createSessionFixture(
  options: { readonly readOnly?: boolean } = {},
) {
  const storage: OpenStorage = {
    openBundle: (cid): Promise<OpenBundleReader> =>
      Promise.resolve({
        cid,
        typeCid: NOTE_TYPE_CID,
        type: noteType,
        manifest: {
          title: "Note",
          description: "Test note",
          type: NOTE_TYPE_CID,
          entry: "data.json",
        },
        files: ["data.json"],
        readFile: () =>
          Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(JSON.stringify({ text: "initial" })),
                );
                controller.close();
              },
            }),
          ),
      }),
  };

  const editor = makeEditor();
  const session = await createOpenSession({
    editor,
    bundleCid: INITIAL_CID,
    storage,
    derive: () => Promise.resolve({ bundleCid: DERIVED_CID }),
    submit: ({ bundleCid }) =>
      Promise.resolve({
        status: "submitted" as const,
        bundleCid,
        headCid: HEAD_CID,
        path: "notes/a",
      }),
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
  });
  return { editor, session, initialCid: INITIAL_CID };
}

describe("createEditorMcpServer", () => {
  it("registers queries, operators, derive, submit, close, session_state and serves view HTML", async () => {
    const { editor, session } = await createSessionFixture();
    const server = createEditorMcpServer(editor, session, {
      readAppAsset: (path) =>
        Promise.resolve(new TextEncoder().encode(`<html>${path}</html>`)),
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcpClient = new Client(
      { name: "test-client", version: "1.0.0" },
      { capabilities: {} },
    );
    await mcpClient.connect(clientTransport);

    const listed = await mcpClient.listTools();
    const toolNames = listed.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      "close",
      "derive",
      "read_note",
      "session_state",
      "set_text",
      "submit",
    ]);

    const res = await mcpClient.readResource({ uri: "ui://note/editor.html" });
    expect(res.contents[0]).toMatchObject({
      uri: "ui://note/editor.html",
      text: "<html>resources/mcp/editor.html</html>",
    });

    const setRes = await mcpClient.callTool({
      name: "set_text",
      arguments: { text: "updated" },
    });
    expect(setRes.isError).not.toBe(true);

    const deriveRes = await mcpClient.callTool({
      name: "derive",
      arguments: {},
    });
    expect(deriveRes.isError).not.toBe(true);

    const submitRes = await mcpClient.callTool({
      name: "submit",
      arguments: {},
    });
    expect(submitRes.isError).not.toBe(true);

    const stateRes = await mcpClient.callTool({
      name: "session_state",
      arguments: {},
    });
    expect(stateRes.isError).not.toBe(true);

    const closeRes = await mcpClient.callTool({
      name: "close",
      arguments: {},
    });
    expect(closeRes.isError).not.toBe(true);

    await mcpClient.close();
    await server.close();
  });

  it("omits operators, derive, and submit in readOnly mode", async () => {
    const { editor, session } = await createSessionFixture({ readOnly: true });
    const server = createEditorMcpServer(editor, session, {
      readAppAsset: () => Promise.resolve(new Uint8Array()),
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcpClient = new Client(
      { name: "test-client", version: "1.0.0" },
      { capabilities: {} },
    );
    await mcpClient.connect(clientTransport);

    const listed = await mcpClient.listTools();
    const toolNames = listed.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual(["close", "read_note", "session_state"]);

    await mcpClient.close();
    await server.close();
  });
});

describe("bootEditorView", () => {
  it("connects via connectMcpAppView, mounts UI, and invokes apply/derive/submit/query/close", async () => {
    const messageHandlers = new Set<(event: McpAppMessageEventLike) => void>();
    const dispatchMessage = (event: McpAppMessageEventLike) => {
      for (const h of [...messageHandlers]) {
        h(event);
      }
    };
    const statePayload = {
      model: { text: "v1" },
      meta: {
        status: "active",
        baseCid: "bafybase",
        derivedCid: null,
        dirty: false,
        readOnly: false,
        canDerive: true,
        canSubmit: true,
        revision: 0,
        bundle: {
          cid: "bafybase",
          typeCid: "bafytype",
          manifest: {
            version: 1,
            type: "bafytype",
            entry: "data.json",
          },
          files: ["data.json"],
        },
      },
    };

    const parentPostMessage = vi.fn((message: unknown) => {
      const req = message as {
        id?: number | string;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.id === undefined) return;
      queueMicrotask(() => {
        if (req.method === "ui/initialize") {
          dispatchMessage({
            data: {
              jsonrpc: "2.0",
              id: req.id,
              result: {
                protocolVersion: "2026-01-26",
                hostInfo: { name: "test-host", version: "1.0.0" },
                hostContext: { theme: "dark" },
              },
            },
            source: fakeParent,
          });
          return;
        }
        if (req.method === "tools/call") {
          const toolName = req.params?.name;
          if (toolName === "session_state") {
            dispatchMessage({
              data: {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  content: [
                    { type: "text", text: JSON.stringify(statePayload) },
                  ],
                },
              },
              source: fakeParent,
            });
            return;
          }
          if (toolName === "derive") {
            dispatchMessage({
              data: {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        status: "derived",
                        bundleCid: "bafyderived",
                        baseCid: "bafybase",
                        revision: 1,
                      }),
                    },
                  ],
                },
              },
              source: fakeParent,
            });
            return;
          }
          if (toolName === "submit") {
            dispatchMessage({
              data: {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        status: "submitted",
                        bundleCid: "bafyderived",
                        baseCid: "bafybase",
                        revision: 1,
                        headCid: "bafyhead",
                        path: "notes/a",
                      }),
                    },
                  ],
                },
              },
              source: fakeParent,
            });
            return;
          }
          dispatchMessage({
            data: {
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: "ok" }] },
            },
            source: fakeParent,
          });
          return;
        }
        if (req.method === "ui/update-model-context" && req.id !== undefined) {
          dispatchMessage({
            data: {
              jsonrpc: "2.0",
              id: req.id,
              result: {},
            },
            source: fakeParent,
          });
        }
      });
    });

    const fakeParent = { postMessage: parentPostMessage };
    const fakeWindow: McpAppWindowLike = {
      parent: fakeParent,
      addEventListener: (_type, listener) => {
        messageHandlers.add(listener);
      },
      removeEventListener: (_type, listener) => {
        messageHandlers.delete(listener);
      },
    };

    const cleanup = vi.fn();
    const stateEvents: Array<{ text: string }> = [];
    const hostEvents: Array<string | undefined> = [];
    const booted = await bootEditorView<{ text: string }>({
      appInfo: { name: "note-view", version: "1.0.0" },
      container: { textContent: null },
      window: fakeWindow,
      document: {
        visibilityState: "visible",
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      targetOrigin: "*",
      requestTimeoutMs: 5000,
      debounceMs: 50,
      fallbackPollIntervalMs: 50,
      mount: (_container, runtime) => {
        expect(runtime.current.model).toEqual({ text: "v1" });
        expect(runtime.hostContext.theme).toBe("dark");
        runtime.subscribe(() => {
          throw new Error("listener boom");
        });
        const unsubState = runtime.subscribe((st) => {
          stateEvents.push(st.model);
        });
        runtime.subscribeHostContext(() => {
          throw new Error("hostCtx boom");
        });
        const unsubHost = runtime.subscribeHostContext((hc) => {
          hostEvents.push(hc.theme);
        });
        return () => {
          unsubState();
          unsubHost();
          cleanup();
        };
      },
    });

    const dummyIframe = {
      src: "",
      contentWindow: { postMessage: vi.fn() },
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      style: { width: "", height: "", border: "", display: "" },
    };
    const dummyTransport = {
      rpc: vi.fn(() =>
        Promise.resolve({
          embedId: "e-mcp",
          payload: { jsonrpc: "2.0" as const, id: 1, result: {} },
        }),
      ),
      events: vi.fn(() =>
        Promise.resolve({
          embedId: "e-mcp",
          seq: 0,
          snapshot: {
            sessionId: "s-mcp",
            mode: "open" as const,
            status: "active" as const,
            target: null,
            bundleCid: null,
            appCid: null,
            readOnly: false,
            confirmedCid: null,
            dirty: false,
            pendingDraft: null,
            webUrl: null,
            viewUri: null,
            preferredViewUri: null,
            views: [],
            updatedAt: "2026-01-01T00:00:00Z",
          },
          events: [],
        }),
      ),
    };
    const mcpBridge = booted.runtime.createEmbeddedSessionHostBridge({
      handle: {
        embedId: "e-mcp",
        childSessionId: "s-mcp",
        attachMode: "attach",
        status: "active",
        readOnly: false,
        uiKind: "mcp-app",
        viewUri: "ui://child/main",
        frameUrl: "http://127.0.0.1:9999/frame",
        embedShellUrl: "http://127.0.0.1:9999/shell",
        webUrl: "http://127.0.0.1:9999/",
        prefersBorder: false,
      },
      iframe: dummyIframe,
      transport: dummyTransport,
      window: fakeWindow,
    });
    mcpBridge.dispose();
    const webBridge = booted.runtime.createEmbeddedSessionHostBridge({
      handle: {
        embedId: "e-web",
        childSessionId: "s-web",
        attachMode: "attach",
        status: "active",
        readOnly: false,
        uiKind: "web-app",
        webUrl: "http://127.0.0.1:9999/",
      },
      iframe: dummyIframe,
      window: fakeWindow,
    });
    webBridge.dispose();

    await booted.runtime.scheduleModelContext({
      content: [{ type: "text", text: "editing v1" }],
    });
    // Trigger host context notification
    dispatchMessage({
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light" },
      },
      source: fakeParent,
    });
    expect(hostEvents).toContain("light");
    expect(booted.runtime.hostContext.theme).toBe("light");

    await booted.runtime.query("read_note");
    await booted.runtime.apply("set_text", { text: "v2" });
    expect(stateEvents.length).toBeGreaterThanOrEqual(1);
    const d = await booted.runtime.derive();
    expect(d.status).toBe("derived");
    const s1 = await booted.runtime.submit();
    expect(s1.status).toBe("submitted");
    const s = await booted.runtime.submit({ expectedBundleCid: INITIAL_CID });
    expect(s.status).toBe("submitted");
    await booted.runtime.close();

    booted.destroy();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("formats tool errors and omits write tools in readOnly mode", async () => {
    const typeCid = (await encodeSchema(noteType)).cid.toString();
    const storage: OpenStorage = {
      openBundle: (cid) =>
        Promise.resolve({
          cid,
          typeCid,
          type: noteType,
          manifest: {
            version: "1",
            type: "type.yaml",
            title: "T",
            description: "D",
            entry: "data.json",
          },
          files: ["data.json"],
          readFile: () =>
            Promise.resolve(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(JSON.stringify({ text: "x" })),
                  );
                  controller.close();
                },
              }),
            ),
        }),
    };

    const errEditor = defineEditor({
      name: "err-editor",
      version: "1.0.0",
      model: z.object({ text: z.string() }),
      codecs: [
        {
          type: noteType,
          load: () => ({ text: "x" }),
          save: () => {
            throw new Error("save exploded");
          },
        },
      ],
      queries: {
        boom_q: {
          description: "boom query",
          input: z.object({}).strict(),
          execute: () => {
            throw new Error("query exploded");
          },
        },
      },
      operators: {
        boom_op: {
          description: "boom op",
          input: z.object({}).strict(),
          apply: () => {
            throw new Error("op exploded");
          },
        },
      },
      views: [],
    });

    const rwSession = await createOpenSession({
      editor: errEditor,
      bundleCid: INITIAL_CID,
      storage,
      derive: () => Promise.resolve({ bundleCid: DERIVED_CID }),
      submit: () =>
        Promise.resolve({
          status: "submitted",
          bundleCid: DERIVED_CID,
          headCid: DERIVED_CID,
          path: "p",
        }),
    });
    const rwServer = createEditorMcpServer(errEditor, rwSession);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "1.0.0" });
    await rwServer.connect(st);
    await client.connect(ct);

    const qRes = await client.callTool({ name: "boom_q", arguments: {} });
    expect(qRes.isError).toBe(true);
    const opRes = await client.callTool({ name: "boom_op", arguments: {} });
    expect(opRes.isError).toBe(true);
    // submit with invalid expectedBundleCid (empty string) triggers Zod error formatting
    const subRes = await client.callTool({
      name: "submit",
      arguments: { expectedBundleCid: "" },
    });
    expect(subRes.isError).toBe(true);
    // derive fails when save throws (or when session is closed)
    const deriveRes = await client.callTool({ name: "derive", arguments: {} });
    expect(deriveRes.isError).toBeFalsy(); // unchanged when clean
    await client.close();
    await rwSession.close();

    // Cover optional view/editor metadata, non-Zod parser, derive/submit/close error branches
    const customParser = {
      parse: (v: unknown) => v as Record<string, unknown>,
    };
    const metaEditor = defineEditor({
      name: "meta-editor",
      version: "1.0.0",
      assetRoot: "resources/mcp",
      model: z.object({ text: z.string() }),
      codecs: [
        {
          type: noteType,
          load: () => ({ text: "x" }),
          save: () => {
            throw new Error("save exploded");
          },
        },
      ],
      queries: {
        custom_q: {
          description: "custom",
          input: customParser,
          viewUri: "ui://meta/main",
          execute: () => ({ content: [{ type: "text", text: "ok" }] }),
        },
      },
      operators: {
        mark_dirty: {
          description: "dirty",
          input: customParser,
          apply: () => ({ model: { text: "y" } }),
        },
      },
      views: [
        {
          name: "main",
          resourceUri: "ui://meta/main",
          entry: "index.html",
          assetRoot: "resources/view",
          description: "Main view",
        },
      ],
    });
    const metaSession = await createOpenSession({
      editor: metaEditor,
      bundleCid: INITIAL_CID,
      storage: {
        openBundle: (cid) =>
          Promise.resolve({
            cid,
            typeCid: NOTE_TYPE_CID,
            type: noteType,
            manifest: {
              title: "T",
              description: "D",
              type: "type.yaml",
              entry: "data.json",
            },
            files: ["data.json"],
            readFile: () =>
              Promise.resolve(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.close();
                  },
                }),
              ),
          }),
      },
      derive: () => Promise.resolve({ bundleCid: DERIVED_CID }),
      submit: () => Promise.reject(new Error("submit exploded")),
    });
    const metaServer = createEditorMcpServer(metaEditor, metaSession, {
      readAppAsset: () =>
        Promise.resolve(new TextEncoder().encode("<html>meta</html>")),
    });
    const [mt1, mt2] = InMemoryTransport.createLinkedPair();
    const mClient = new Client({ name: "t", version: "1.0.0" });
    await Promise.all([metaServer.connect(mt1), mClient.connect(mt2)]);
    await mClient.callTool({ name: "custom_q", arguments: {} });
    await mClient.callTool({ name: "mark_dirty", arguments: {} });
    const deriveErr = await mClient.callTool({ name: "derive", arguments: {} });
    expect(deriveErr.isError).toBe(true);
    const submitErr = await mClient.callTool({ name: "submit", arguments: {} });
    expect(submitErr.isError).toBe(true);
    // Force close() to throw to cover close error handler
    const throwingCloseSession = {
      ...metaSession,
      get meta() {
        return metaSession.meta;
      },
      get state() {
        return metaSession.state;
      },
      close: () => Promise.reject(new Error("close exploded")),
    };
    const closeErrServer = createEditorMcpServer(
      metaEditor,
      throwingCloseSession,
      {
        readAppAsset: () =>
          Promise.resolve(new TextEncoder().encode("<html/>")),
      },
    );
    const [closeT1, closeT2] = InMemoryTransport.createLinkedPair();
    const cClient = new Client({ name: "c", version: "1.0.0" });
    await Promise.all([
      closeErrServer.connect(closeT1),
      cClient.connect(closeT2),
    ]);
    const closeErr = await cClient.callTool({ name: "close", arguments: {} });
    expect(closeErr.isError).toBe(true);
    await cClient.close();
    await mClient.close();
    await metaSession.close();

    const roSession = await createOpenSession({
      editor: errEditor,
      bundleCid: INITIAL_CID,
      storage,
      readOnly: true,
    });
    const roServer = createEditorMcpServer(errEditor, roSession);
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: "c2", version: "1.0.0" });
    await roServer.connect(st2);
    await client2.connect(ct2);
    const roTools = (await client2.listTools()).tools.map((t) => t.name);
    expect(roTools).not.toContain("boom_op");
    expect(roTools).not.toContain("derive");
    expect(roTools).not.toContain("submit");
    await client2.close();
    await roSession.close();
  });

  it("throws OpenViewSyncError when refreshState fails after apply", async () => {
    let messageHandler:
      Parameters<McpAppWindowLike["addEventListener"]>[1] | undefined;
    let stateCalls = 0;

    const fakeParent = {
      postMessage: vi.fn((message: unknown) => {
        const req = message as {
          id?: number | string;
          method?: string;
          params?: { name?: string };
        };
        if (req.id === undefined) return;
        queueMicrotask(() => {
          if (req.method === "ui/initialize") {
            messageHandler?.({
              data: {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  protocolVersion: "2026-01-26",
                  hostInfo: { name: "h", version: "1.0.0" },
                  hostContext: {},
                },
              },
              source: fakeParent,
            });
            return;
          }
          if (
            req.method === "tools/call" &&
            req.params?.name === "session_state"
          ) {
            stateCalls += 1;
            if (stateCalls === 1) {
              messageHandler?.({
                data: {
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: JSON.stringify({
                          model: { text: "v1" },
                          meta: {},
                        }),
                      },
                    ],
                  },
                },
                source: fakeParent,
              });
            } else {
              // Return non-text content to trigger parseJsonToolResult error
              messageHandler?.({
                data: {
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { content: [] },
                },
                source: fakeParent,
              });
            }
            return;
          }
          messageHandler?.({
            data: {
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: "applied" }] },
            },
            source: fakeParent,
          });
        });
      }),
    };

    const fakeWindow: McpAppWindowLike = {
      parent: fakeParent,
      addEventListener: (_type, listener) => {
        messageHandler = listener;
      },
      removeEventListener: () => {
        messageHandler = undefined;
      },
    };

    const booted = await bootEditorView<{ text: string }>({
      appInfo: { name: "v", version: "1.0.0" },
      container: { textContent: null },
      window: fakeWindow,
      mount: () => {},
    });

    await expect(
      booted.runtime.apply("set_text", { text: "v2" }),
    ).rejects.toThrow(OpenViewSyncError);
    booted.destroy();
  });
});
