import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  encodeSchema,
  type BundleManifest,
  type BundleType,
} from "@ipab/bundle/data";
import {
  defineViewer,
  type ViewerBundleReader,
  type ViewerCodec,
} from "../src/declarations.js";
import {
  createAppAssetReader,
  createViewerMcpServer,
  MCP_APPS_MIME_TYPE,
} from "../src/mcp-apps.js";
import {
  createViewerSession,
  type ViewerPendingDraft,
  type ViewerStorage,
} from "../src/session.js";

const CID_A = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const CID_B = "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const CID_DRAFT = "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";

const NoteModel = z.object({ title: z.string() }).strict();
type Note = z.infer<typeof NoteModel>;
const noteType: BundleType = { contentType: "application/json" };
const toBytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

async function makeBundle(
  cid: string,
  data: Note,
  title?: string,
): Promise<ViewerBundleReader> {
  const typeCid = (await encodeSchema(noteType)).cid.toString();
  const manifest: BundleManifest = {
    title: title ?? "Test Note",
    description: "",
    entry: "note.json",
    type: ".bundle-type.yaml",
  };
  return {
    cid,
    typeCid,
    type: noteType,
    manifest,
    files: ["note.json"],
    readFile() {
      return Promise.resolve(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(toBytes(data));
            controller.close();
          },
        }),
      );
    },
  };
}

function makeViewer(options: { readonly writable?: boolean } = {}) {
  const codec: ViewerCodec<Note> = {
    type: noteType,
    async load(bundle, ctx) {
      const reader = (
        await bundle.readFile(bundle.manifest.entry, ctx)
      ).getReader();
      try {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Empty");
        return JSON.parse(new TextDecoder().decode(chunk.value)) as Note;
      } finally {
        reader.releaseLock();
      }
    },
    ...(options.writable !== false
      ? {
          save: (model, { bundle }) => ({
            [bundle.manifest.entry]: toBytes(model),
          }),
        }
      : {}),
  };
  return defineViewer({
    name: "test-note-viewer",
    version: "1.0.0",
    model: NoteModel,
    codecs: [codec],
    queries: {
      read_summary: {
        description: "Read note summary",
        input: z.object({}).strict(),
        viewUri: "ui://note/main",
        execute: (model) => ({
          content: [{ type: "text", text: `Title: ${model.title}` }],
          structuredContent: { summary: `Title: ${model.title}` },
        }),
      },
    },
    operators: {
      set_title: {
        description: "Set note title",
        input: z.object({ title: z.string().min(1) }).strict(),
        apply: (_prev, input) => ({
          model: { title: input.title },
          result: {
            content: [{ type: "text", text: `Updated: ${input.title}` }],
          },
        }),
      },
    },
    views: [
      {
        resourceUri: "ui://note/main",
        name: "Note View",
        entry: "resources/mcp/view.html",
      },
    ],
  });
}

function getVisibility(tool: {
  readonly _meta?: Record<string, unknown> | undefined;
}): unknown {
  const ui = tool._meta?.["ui"] as Record<string, unknown> | undefined;
  return ui?.["visibility"];
}

describe("createViewerMcpServer", { tags: ["unit"] }, () => {
  it("enforces strict model-only vs app-only tool visibility and executes load_bundle end-to-end", async () => {
    const viewer = makeViewer({ writable: true });
    const bundles = new Map<string, ViewerBundleReader>();
    bundles.set(CID_A, await makeBundle(CID_A, { title: "Initial" }, "Note A"));
    bundles.set(CID_B, await makeBundle(CID_B, { title: "Synced" }, "Note B"));
    bundles.set(
      CID_DRAFT,
      await makeBundle(CID_DRAFT, { title: "DraftTitle" }),
    );

    const pendingDraft: ViewerPendingDraft = {
      baseCid: CID_A,
      draftCid: CID_DRAFT,
      remoteCid: CID_A,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const submitted: string[] = [];
    const storage: ViewerStorage = {
      open: (cid) => {
        const b = bundles.get(cid);
        if (!b) return Promise.reject(new Error(`Missing ${cid}`));
        return Promise.resolve(b);
      },
      save: async ({ files }) => {
        const parsed = JSON.parse(
          new TextDecoder().decode(files["note.json"]),
        ) as Note;
        bundles.set(CID_B, await makeBundle(CID_B, parsed, "Saved"));
        return CID_B;
      },
      submit: (cid) => {
        submitted.push(cid);
        return Promise.resolve();
      },
      getOpenDraft: () => Promise.resolve(pendingDraft),
      clearOpenDraft: vi.fn(() => Promise.resolve()),
    };

    const session = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage,
    });
    const server = createViewerMcpServer(viewer, session, {
      readAppAsset: () =>
        Promise.resolve(
          new TextEncoder().encode("<html><body>Note</body></html>"),
        ),
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      // Check view resource
      const resources = await client.listResources();
      expect(resources.resources).toHaveLength(1);
      expect(resources.resources[0]?.uri).toBe("ui://note/main");
      expect(resources.resources[0]?.mimeType).toBe(MCP_APPS_MIME_TYPE);

      // Check tool visibility matrix
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));

      expect(getVisibility(byName.get("read_summary")!)).toEqual([
        "model",
        "app",
      ]);
      expect(byName.get("read_summary")!.annotations?.readOnlyHint).toBe(true);

      // Agent-only write & sync tools MUST be visibility: ["model"] ONLY
      expect(getVisibility(byName.get("set_title")!)).toEqual(["model"]);
      expect(getVisibility(byName.get("save")!)).toEqual(["model"]);
      expect(getVisibility(byName.get("load_bundle")!)).toEqual(["model"]);
      expect(getVisibility(byName.get("set_citations")!)).toEqual(["model"]);
      expect(getVisibility(byName.get("restore_draft")!)).toEqual(["model"]);
      expect(getVisibility(byName.get("discard_draft")!)).toEqual(["model"]);

      // App-only view lifecycle tools MUST be visibility: ["app"] ONLY
      expect(getVisibility(byName.get("session_state")!)).toEqual(["app"]);
      expect(byName.get("session_state")!.annotations?.readOnlyHint).toBe(true);
      expect(getVisibility(byName.get("close")!)).toEqual(["app"]);
      expect(getVisibility(byName.get("session_suspend")!)).toEqual(["app"]);

      // Execute query, operator, and save
      const qRes = await client.callTool({
        name: "read_summary",
        arguments: {},
      });
      expect(qRes.structuredContent).toEqual({ summary: "Title: Initial" });

      const opRes = await client.callTool({
        name: "set_title",
        arguments: { title: "AgentEdit" },
      });
      expect(opRes.isError).toBeFalsy();

      const stateRes = await client.callTool({
        name: "session_state",
        arguments: {},
      });
      expect(
        (
          stateRes.structuredContent as {
            model: Note;
            meta: { dirty: boolean };
          }
        ).model,
      ).toEqual({ title: "AgentEdit" });
      expect(
        (stateRes.structuredContent as { meta: { dirty: boolean } }).meta.dirty,
      ).toBe(true);

      // End-to-end load_bundle rejects while dirty without force: true
      const dirtyLoadRes = await client.callTool({
        name: "load_bundle",
        arguments: { bundleCid: CID_B },
      });
      expect(dirtyLoadRes.isError).toBe(true);
      expect(
        (dirtyLoadRes.content as [{ type: string; text: string }])[0].text,
      ).toContain("force: true");

      // End-to-end load_bundle via MCP client with force: true
      const loadRes = await client.callTool({
        name: "load_bundle",
        arguments: { bundleCid: CID_B, force: true },
      });
      expect(loadRes.isError).toBe(false);
      expect(
        (loadRes.content as [{ type: string; text: string }])[0].text,
      ).toContain(CID_B);
      expect(
        (
          loadRes.structuredContent as {
            model: Note;
            meta: { confirmedCid: string; dirty: boolean; revision: number };
          }
        ).model,
      ).toEqual({ title: "Synced" });
      expect(
        (
          loadRes.structuredContent as {
            meta: { confirmedCid: string; dirty: boolean; revision: number };
          }
        ).meta,
      ).toMatchObject({
        confirmedCid: CID_B,
        dirty: false,
        revision: 2,
      });

      // Invalid bundleCid returns isError: true
      const badLoad = await client.callTool({
        name: "load_bundle",
        arguments: { bundleCid: "not-a-cid" },
      });
      expect(badLoad.isError).toBe(true);

      // Close via MCP client
      const closeRes = await client.callTool({ name: "close", arguments: {} });
      expect(closeRes.isError).toBeFalsy();
      expect(submitted).toEqual([CID_B]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("omits operators, save, and restore_draft for read-only viewers", async () => {
    const viewer = makeViewer({ writable: false });
    const bundleA = await makeBundle(CID_A, { title: "ReadOnly" });
    const storage: ViewerStorage = {
      open: () => Promise.resolve(bundleA),
      save: () => Promise.reject(new Error("no save")),
      submit: () => Promise.resolve(),
      getOpenDraft: () =>
        Promise.resolve({
          baseCid: CID_A,
          draftCid: CID_DRAFT,
          remoteCid: CID_A,
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
    };

    const session = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage,
    });
    expect(session.readOnly).toBe(true);

    const server = createViewerMcpServer(viewer, session, {
      readAppAsset: () => Promise.resolve(new TextEncoder().encode("<html/>")),
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const { tools } = await client.listTools();
      const names = new Set(tools.map((t) => t.name));
      expect(names.has("read_summary")).toBe(true);
      expect(names.has("load_bundle")).toBe(true);
      expect(names.has("set_citations")).toBe(true);
      expect(names.has("session_state")).toBe(true);
      expect(names.has("close")).toBe(true);
      expect(names.has("session_suspend")).toBe(true);
      expect(names.has("discard_draft")).toBe(true);

      // Must be omitted for read-only sessions
      expect(names.has("set_title")).toBe(false);
      expect(names.has("save")).toBe(false);
      expect(names.has("restore_draft")).toBe(false);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("handles save (saved/unchanged/conflict/error), restore_draft, discard_draft, session_suspend, and error formatting", async () => {
    const viewer = defineViewer({
      name: "full-mcp-viewer",
      version: "1.0.0",
      assetRoot: "resources/mcp",
      model: NoteModel,
      codecs: [
        {
          type: noteType,
          async load(bundle, ctx) {
            const reader = (
              await bundle.readFile(bundle.manifest.entry, ctx)
            ).getReader();
            try {
              const chunk = await reader.read();
              if (chunk.done) throw new Error("Empty");
              return JSON.parse(new TextDecoder().decode(chunk.value)) as Note;
            } finally {
              reader.releaseLock();
            }
          },
          save: (model, { bundle }) => ({
            [bundle.manifest.entry]: toBytes(model),
          }),
        },
      ],
      queries: {
        read_summary: {
          description: "Read summary",
          input: {
            parse(v: unknown) {
              if (
                typeof v === "object" &&
                v !== null &&
                "boom" in v &&
                (v as Record<string, unknown>)["boom"] === true
              ) {
                throw new Error("query exploded");
              }
              return {};
            },
          },
          execute: (model) => ({
            content: [{ type: "text", text: model.title }],
          }),
        },
      },
      operators: {
        set_title: {
          description: "Set title",
          input: z.object({ title: z.string().min(1) }).strict(),
          apply: (_prev, input) => ({
            model: { title: input.title },
            result: { content: [{ type: "text", text: input.title }] },
          }),
        },
      },
      views: [
        {
          resourceUri: "ui://note/main",
          name: "Note View",
          description: "Interactive note view",
          assetRoot: "resources/mcp",
          entry: "resources/mcp/view.html",
        },
      ],
    });

    const bundles = new Map<string, ViewerBundleReader>();
    bundles.set(CID_A, await makeBundle(CID_A, { title: "Base" }));
    bundles.set(CID_DRAFT, await makeBundle(CID_DRAFT, { title: "Drafted" }));

    let saveMode: "conflict" | "saved" = "conflict";
    const storage: ViewerStorage = {
      open: (cid) => {
        const b = bundles.get(cid);
        if (!b) return Promise.reject(new Error(`Missing ${cid}`));
        return Promise.resolve(b);
      },
      save: async ({ files }) => {
        const parsed = JSON.parse(
          new TextDecoder().decode(files["note.json"]),
        ) as Note;
        bundles.set(CID_B, await makeBundle(CID_B, parsed));
        return CID_B;
      },
      submit: () => Promise.resolve(),
      getOpenTarget: () =>
        Promise.resolve({
          uri: "ipab://swarm/note",
          writable: true,
          baseCid: CID_A,
        }),
      saveOpenTarget: ({ cid, expectCid }) => {
        if (saveMode === "conflict") {
          saveMode = "saved";
          return Promise.resolve({
            status: "conflict",
            uri: "ipab://swarm/note",
            baseCid: expectCid,
            localCid: cid,
            remoteCid: null,
          });
        }
        return Promise.resolve({
          status: "saved",
          uri: "ipab://swarm/note",
          cid,
          previousCid: expectCid,
        });
      },
      getOpenDraft: () =>
        Promise.resolve({
          baseCid: CID_A,
          draftCid: CID_DRAFT,
          remoteCid: CID_A,
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      saveOpenDraft: () =>
        Promise.resolve({ status: "saved", draftPath: "draft.json" }),
      clearOpenDraft: () => Promise.resolve(),
    };

    const session = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage,
    });

    const assetReader = createAppAssetReader({
      appCid: CID_A,
      get: () =>
        Promise.resolve({
          type: "file",
          cid: CID_A,
          content: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("<html/>"));
              controller.close();
            },
          }),
        }),
    });

    const server = createViewerMcpServer(viewer, session, {
      readAppAsset: assetReader,
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      // Query error formatting
      const qErr = await client.callTool({
        name: "read_summary",
        arguments: { boom: true },
      });
      expect(qErr.isError).toBe(true);

      // Operator ZodError formatting
      const opErr = await client.callTool({
        name: "set_title",
        arguments: { title: "" },
      });
      expect(opErr.isError).toBe(true);

      // restore_draft success then error on second call
      const restored = await client.callTool({
        name: "restore_draft",
        arguments: {},
      });
      expect(restored.isError).toBeFalsy();
      const restoreErr = await client.callTool({
        name: "restore_draft",
        arguments: {},
      });
      expect(restoreErr.isError).toBe(true);

      // discard_draft success
      const discarded = await client.callTool({
        name: "discard_draft",
        arguments: {},
      });
      expect(discarded.isError).toBeFalsy();

      // save -> conflict, then save with expectCid -> saved, then save -> unchanged
      const conflictRes = await client.callTool({
        name: "save",
        arguments: {},
      });
      expect((conflictRes.content as [{ text: string }])[0].text).toContain(
        "Conflict saving",
      );

      const savedRes = await client.callTool({
        name: "save",
        arguments: { expectCid: CID_A },
      });
      expect((savedRes.content as [{ text: string }])[0].text).toContain(
        "Saved to ipab://swarm/note",
      );

      const unchangedRes = await client.callTool({
        name: "save",
        arguments: {},
      });
      expect((unchangedRes.content as [{ text: string }])[0].text).toContain(
        "No changes to save",
      );

      // Edit again and call session_suspend
      await client.callTool({
        name: "set_title",
        arguments: { title: "DirtyBeforeSuspend" },
      });
      const suspendRes = await client.callTool({
        name: "session_suspend",
        arguments: {},
      });
      expect((suspendRes.content as [{ text: string }])[0].text).toContain(
        "Session suspended and closed",
      );

      // Post-close error paths on save, discard_draft, close
      const postSave = await client.callTool({ name: "save", arguments: {} });
      expect(postSave.isError).toBe(true);
      const postDiscard = await client.callTool({
        name: "discard_draft",
        arguments: {},
      });
      expect(postDiscard.isError).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("handles checkpoint save text and aborted close/session_suspend error results", async () => {
    const viewer = makeViewer({ writable: true });
    const bundles = new Map<string, ViewerBundleReader>([
      [CID_A, await makeBundle(CID_A, { title: "Local" })],
    ]);
    const storage: ViewerStorage = {
      open: (cid) => Promise.resolve(bundles.get(cid)!),
      save: async ({ files }) => {
        const parsed = JSON.parse(
          new TextDecoder().decode(files["note.json"]),
        ) as Note;
        bundles.set(CID_B, await makeBundle(CID_B, parsed));
        return CID_B;
      },
      submit: () => Promise.resolve(),
    };
    const session = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage,
    });
    const server = createViewerMcpServer(viewer, session);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      await client.callTool({
        name: "set_title",
        arguments: { title: "CheckpointEdit" },
      });
      const cpSave = await client.callTool({ name: "save", arguments: {} });
      expect((cpSave.content as [{ text: string }])[0].text).toContain(
        "Checkpoint saved at revision 1",
      );

      // Abort session and call close & session_suspend -> error results
      await session.abort();
      const closeErr = await client.callTool({ name: "close", arguments: {} });
      expect(closeErr.isError).toBe(true);
      const suspendErr = await client.callTool({
        name: "session_suspend",
        arguments: {},
      });
      expect(suspendErr.isError).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("executes set_citations end-to-end in read-only sessions without bumping revision or dirty", async () => {
    const viewer = makeViewer({ writable: false });
    const bundleA = await makeBundle(CID_A, { title: "ReadOnly" });
    const storage: ViewerStorage = {
      open: () => Promise.resolve(bundleA),
      save: () => Promise.reject(new Error("no save")),
      submit: () => Promise.resolve(),
    };
    const session = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage,
    });
    const server = createViewerMcpServer(viewer, session);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const setRes = await client.callTool({
        name: "set_citations",
        arguments: {
          citations: [
            {
              locator: "sec-1",
              ref: 1,
              label: "Overview",
              kind: "section",
              region: { x: 0.1, y: 0.2, width: 0.5, height: 0.3 },
            },
            {
              locator: "sec-2",
              excerpt: "Key quote",
              region: { x: 10, y: 20, width: 80, height: 40, unit: "px" },
            },
          ],
          panelOpen: true,
          picking: true,
          focus: "sec-2",
          scroll: false,
        },
      });
      expect(setRes.isError).toBe(false);
      expect((setRes.content as [{ text: string }])[0].text).toContain(
        "2 items",
      );
      expect(setRes.structuredContent).toEqual({
        citations: {
          seq: 1,
          citations: [
            {
              locator: "sec-1",
              ref: 1,
              label: "Overview",
              kind: "section",
              region: { x: 0.1, y: 0.2, width: 0.5, height: 0.3 },
            },
            {
              locator: "sec-2",
              excerpt: "Key quote",
              region: { x: 10, y: 20, width: 80, height: 40, unit: "px" },
            },
          ],
          panelOpen: true,
          picking: true,
          focus: "sec-2",
          scroll: false,
        },
        revision: 0,
        bundleCid: CID_A,
      });

      const patchRes = await client.callTool({
        name: "set_citations",
        arguments: {
          panelOpen: true,
          focus: 1,
        },
      });
      expect(patchRes.isError).toBe(false);
      expect((patchRes.content as [{ text: string }])[0].text).toContain(
        "panel state",
      );
      expect(patchRes.structuredContent).toEqual({
        citations: {
          seq: 2,
          panelOpen: true,
          focus: 1,
        },
        revision: 0,
        bundleCid: CID_A,
      });

      const oneRes = await client.callTool({
        name: "set_citations",
        arguments: {
          citations: [{ locator: "sec-1" }],
        },
      });
      expect(oneRes.isError).toBe(false);
      expect((oneRes.content as [{ text: string }])[0].text).toContain(
        "1 item",
      );

      const clearRes = await client.callTool({
        name: "set_citations",
        arguments: {
          citations: [],
          panelOpen: false,
          picking: false,
        },
      });
      expect(clearRes.isError).toBe(false);
      expect((clearRes.content as [{ text: string }])[0].text).toContain(
        "Cleared",
      );

      const stateRes = await client.callTool({
        name: "session_state",
        arguments: {},
      });
      expect(
        (
          stateRes.structuredContent as {
            meta: {
              revision: number;
              dirty: boolean;
              citations: { seq: number; citations?: unknown[] };
            };
          }
        ).meta,
      ).toMatchObject({
        revision: 0,
        dirty: false,
        citations: {
          seq: 4,
          citations: [],
          panelOpen: false,
          picking: false,
        },
      });

      // Invalid payload returns isError: true
      const invalidRes = await client.callTool({
        name: "set_citations",
        arguments: { citations: [{ locator: "" }] },
      });
      expect(invalidRes.isError).toBe(true);

      const invalidRegionRes = await client.callTool({
        name: "set_citations",
        arguments: {
          citations: [
            { locator: "sec-1", region: { x: 0, y: 0, width: 0, height: 10 } },
          ],
        },
      });
      expect(invalidRegionRes.isError).toBe(true);

      // Without declared viewState, get_view_state and set_view_state are NOT registered
      const listed = await client.listTools();
      const toolNames = new Set(listed.tools.map((t) => t.name));
      expect(toolNames.has("get_view_state")).toBe(false);
      expect(toolNames.has("set_view_state")).toBe(false);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("registers get_view_state and set_view_state with Zod JSON Schema in both read-only and editable sessions", async () => {
    const ViewStateSchema = z
      .object({
        page: z.string().min(1),
        sidebarOpen: z.boolean(),
      })
      .strict();

    for (const writable of [false, true]) {
      const codec: ViewerCodec<Note> = {
        type: noteType,
        load: () => ({ title: "Wiki" }),
        ...(writable
          ? {
              save: (model, { bundle }) => ({
                [bundle.manifest.entry]: toBytes(model),
              }),
            }
          : {}),
      };
      const viewer = defineViewer({
        name: `vs-viewer-${String(writable)}`,
        version: "1.0.0",
        model: NoteModel,
        codecs: [codec],
        viewState: {
          schema: ViewStateSchema,
          initial: { page: "index", sidebarOpen: true },
          description: "Tracks the active wiki page and sidebar visibility.",
        },
      });
      const bundleA = await makeBundle(CID_A, { title: "Wiki" });
      const session = await createViewerSession({
        viewer,
        bundleCid: CID_A,
        storage: {
          open: () => Promise.resolve(bundleA),
          save: () => Promise.resolve(CID_A),
          submit: () => Promise.resolve(),
        },
      });
      const server = createViewerMcpServer(viewer, session);
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      try {
        const listed = await client.listTools();
        const byName = new Map(listed.tools.map((t) => [t.name, t]));
        const getTool = byName.get("get_view_state");
        const setTool = byName.get("set_view_state");
        expect(getTool).toBeDefined();
        expect(setTool).toBeDefined();
        expect(getVisibility(getTool!)).toEqual(["model", "app"]);
        expect(getVisibility(setTool!)).toEqual(["model", "app"]);
        expect(getTool!.annotations?.readOnlyHint).toBe(true);
        expect(getTool!.description).toContain(
          "Tracks the active wiki page and sidebar visibility.",
        );
        expect(setTool!.description).toContain(
          "Tracks the active wiki page and sidebar visibility.",
        );

        // Full Zod JSON Schema exposed under `state`
        const stateSchema = (
          setTool!.inputSchema.properties as Record<
            string,
            {
              readonly type?: string;
              readonly properties?: Record<string, unknown>;
            }
          >
        )["state"];
        expect(stateSchema?.type).toBe("object");
        expect(stateSchema?.properties).toHaveProperty("page");
        expect(stateSchema?.properties).toHaveProperty("sidebarOpen");

        const initialGet = await client.callTool({
          name: "get_view_state",
          arguments: {},
        });
        expect(initialGet.structuredContent).toEqual({
          viewState: { page: "index", sidebarOpen: true },
          viewStateSeq: 0,
          revision: 0,
          bundleCid: CID_A,
        });

        const updatedSet = await client.callTool({
          name: "set_view_state",
          arguments: { state: { page: "architecture", sidebarOpen: false } },
        });
        expect(updatedSet.isError).toBe(false);
        expect(updatedSet.structuredContent).toEqual({
          viewState: { page: "architecture", sidebarOpen: false },
          viewStateSeq: 1,
          revision: 0,
          bundleCid: CID_A,
        });

        const afterGet = await client.callTool({
          name: "get_view_state",
          arguments: {},
        });
        expect(afterGet.structuredContent).toEqual({
          viewState: { page: "architecture", sidebarOpen: false },
          viewStateSeq: 1,
          revision: 0,
          bundleCid: CID_A,
        });

        // Invalid state returns isError: true
        const badSet = await client.callTool({
          name: "set_view_state",
          arguments: { state: { page: "", sidebarOpen: false } },
        });
        expect(badSet.isError).toBe(true);
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    }

    // Non-Zod custom SchemaParser without description also registers cleanly
    const customParserViewer = defineViewer({
      name: "custom-parser-vs",
      version: "1.0.0",
      model: NoteModel,
      codecs: [{ type: noteType, load: () => ({ title: "Custom" }) }],
      viewState: {
        schema: {
          parse(value: unknown) {
            if (typeof value !== "string" || value.length === 0) {
              throw new Error("Expected non-empty string");
            }
            return value;
          },
        },
        initial: "tab-1",
      },
    });
    const bundleA = await makeBundle(CID_A, { title: "Custom" });
    const session = await createViewerSession({
      viewer: customParserViewer,
      bundleCid: CID_A,
      storage: {
        open: () => Promise.resolve(bundleA),
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
      },
    });
    const server = createViewerMcpServer(customParserViewer, session);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const okRes = await client.callTool({
        name: "set_view_state",
        arguments: { state: "tab-2" },
      });
      expect(okRes.isError).toBe(false);
      expect(okRes.structuredContent).toEqual({
        viewState: "tab-2",
        viewStateSeq: 1,
        revision: 0,
        bundleCid: CID_A,
      });

      const errRes = await client.callTool({
        name: "set_view_state",
        arguments: { state: "" },
      });
      expect(errRes.isError).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
