import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  decodePayloadBytes,
  encodePayloadBytes,
  type KernelAppContext,
  type KernelClient,
} from "@ipab/app-sdk";
import {
  createEditorKernelApp,
  defineEditor,
  parseOpenInput,
  type OpenStorage,
} from "../src/index.js";
import * as editorEntry from "../src/editor/index.js";
import * as editorViewEntry from "../src/editor/view.js";
import * as viewerEntry from "../src/viewer/index.js";
import * as viewerViewEntry from "../src/viewer/view.js";

const noteType: BundleType = {
  contentType: "application/json",
  schema: { type: "object", properties: { text: { type: "string" } } },
};

const VALID_CID_1 =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const VALID_CID_2 =
  "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

async function createMemoryStorage(): Promise<OpenStorage> {
  const typeCid = (await encodeSchema(noteType)).cid.toString();
  const data = new TextEncoder().encode(JSON.stringify({ text: "hello" }));
  return {
    openBundle: (cid) =>
      Promise.resolve({
        cid,
        typeCid,
        type: noteType,
        manifest: {
          title: "Note",
          description: "Test",
          type: "type.yaml",
          entry: "data.json",
        },
        files: ["data.json"],
        readFile: () =>
          Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(data);
                controller.close();
              },
            }),
          ),
      }),
  };
}

function createFakeKernelCtx(argv: string[] = []): {
  ctx: KernelAppContext;
  controller: AbortController;
} {
  const controller = new AbortController();
  const ctx: KernelAppContext = {
    client: {} as KernelClient,
    argv,
    signal: controller.signal,
    emit: () => Promise.resolve(),
  };
  return { ctx, controller };
}

describe("parseOpenInput & createEditorKernelApp & subpath exports", () => {
  it("parses positional bundleCid and validates explicit bundleCid via parseOpenInput", () => {
    expect(parseOpenInput([VALID_CID_1])).toEqual({
      bundleCid: VALID_CID_1,
    });
    expect(parseOpenInput([], VALID_CID_1)).toEqual({
      bundleCid: VALID_CID_1,
    });
    expect(parseOpenInput(["--no-open", VALID_CID_1], VALID_CID_1)).toEqual({
      bundleCid: VALID_CID_1,
    });

    expect(() => parseOpenInput([])).toThrow(
      /Expected exactly one content Bundle CID/,
    );
    expect(() => parseOpenInput([VALID_CID_1, VALID_CID_2])).toThrow(
      /Expected exactly one content Bundle CID/,
    );
    expect(() => parseOpenInput([VALID_CID_2], VALID_CID_1)).toThrow(
      /Conflicting content Bundle CID/,
    );
    expect(() => parseOpenInput([VALID_CID_1, "--extra"], VALID_CID_1)).toThrow(
      /Unexpected extra arguments/,
    );
  });

  it("rejects providing both bundleCid and argv", () => {
    const editor = defineEditor({
      name: "note-editor",
      version: "1.0.0",
      model: z.object({ text: z.string() }),
      codecs: [{ type: noteType, load: () => ({ text: "hi" }) }],
      views: [],
    });

    expect(() =>
      createEditorKernelApp({
        editor,
        bundleCid: VALID_CID_1,
        argv: [VALID_CID_1],
      }),
    ).toThrow(/Provide bundleCid or argv, not both/);
  });

  it("serves MCP over Streamable HTTP via mcp.start and closes session on stop", async () => {
    const storage = await createMemoryStorage();
    const onSessionReady = vi.fn();
    const onDiagnostic = vi.fn();
    const editor = defineEditor({
      name: "note-editor",
      version: "1.0.0",
      model: z.object({ text: z.string() }),
      codecs: [
        {
          type: noteType,
          load: () => ({ text: "hi" }),
          save: (model) => ({
            files: {
              "data.json": new TextEncoder().encode(JSON.stringify(model)),
            },
          }),
        },
      ],
      queries: {
        read_note: {
          description: "Read note",
          input: z.object({}),
          execute: (model) => ({
            content: [{ type: "text", text: model.text }],
          }),
        },
      },
      views: [
        {
          name: "main",
          resourceUri: "ui://note/main.html",
          entry: "main.html",
        },
      ],
    });

    const app = createEditorKernelApp({
      editor,
      bundleCid: VALID_CID_1,
      readAppAsset: () =>
        Promise.resolve(new TextEncoder().encode("<html>ok</html>")),
      createStorage: () => storage,
      createDerive: () => () => Promise.resolve({ bundleCid: VALID_CID_2 }),
      createSubmit: () => () =>
        Promise.resolve({
          status: "submitted",
          bundleCid: VALID_CID_2,
          headCid: VALID_CID_2,
          path: "notes/a",
        }),
      onSessionReady,
      onDiagnostic,
    });

    const { ctx } = createFakeKernelCtx();
    const initReq = encodePayloadBytes(
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      ),
    );
    const initResp = await app.request(ctx, initReq);
    const decoded = JSON.parse(
      new TextDecoder().decode(decodePayloadBytes(initResp)),
    ) as { result?: { serverInfo?: { name?: string } } };
    expect(decoded.result?.serverInfo?.name).toBe("note-editor");
    expect(onSessionReady).toHaveBeenCalledOnce();
    await app.stop?.(ctx);

    expect(typeof editorEntry.defineEditor).toBe("function");
    expect(typeof editorEntry.runEditor).toBe("function");
    expect(typeof editorViewEntry.bootEditorView).toBe("function");
    expect(typeof viewerEntry.defineViewer).toBe("function");
    expect(typeof viewerEntry.runViewer).toBe("function");
    expect(typeof viewerViewEntry.bootViewer).toBe("function");
  });

  it("rejects views without appCid or readAppAsset", async () => {
    const storage = await createMemoryStorage();
    const editor = defineEditor({
      name: "note-editor",
      version: "1.0.0",
      model: z.object({ text: z.string() }),
      codecs: [{ type: noteType, load: () => ({ text: "hi" }) }],
      views: [
        {
          name: "main",
          resourceUri: "ui://note/main.html",
          entry: "main.html",
        },
      ],
    });

    const app = createEditorKernelApp({
      editor,
      argv: [VALID_CID_1],
      readOnly: true,
      createStorage: () => storage,
    });
    const { ctx } = createFakeKernelCtx();
    const initReq = encodePayloadBytes(
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      ),
    );

    const resp = await app.request(ctx, initReq);
    const decoded = JSON.parse(
      new TextDecoder().decode(decodePayloadBytes(resp)),
    ) as { error?: { message?: string } };
    expect(decoded.error?.message).toMatch(/no App Bundle CID was provided/);
  });

  it("validates ctx.argv against explicit bundleCid in createEditorKernelApp", async () => {
    const storage = await createMemoryStorage();
    const editor = defineEditor({
      name: "note-editor",
      version: "1.0.0",
      model: z.object({ text: z.string() }),
      codecs: [{ type: noteType, load: () => ({ text: "hi" }) }],
      views: [],
    });
    const initReq = encodePayloadBytes(
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      ),
    );

    const runInit = async (argv: string[]) => {
      const app = createEditorKernelApp({
        editor,
        bundleCid: VALID_CID_1,
        createStorage: () => storage,
      });
      const { ctx } = createFakeKernelCtx(argv);
      const resp = await app.request(ctx, initReq);
      const decoded = JSON.parse(
        new TextDecoder().decode(decodePayloadBytes(resp)),
      ) as { result?: unknown; error?: { message?: string } };
      await app.stop?.(ctx);
      return decoded;
    };

    expect((await runInit([])).error).toBeUndefined();
    expect((await runInit(["--no-open", VALID_CID_1])).error).toBeUndefined();

    const conflict = await runInit([VALID_CID_2]);
    expect(conflict.error?.message).toMatch(/Conflicting content Bundle CID/);

    const extra = await runInit([VALID_CID_1, "--extra"]);
    expect(extra.error?.message).toMatch(/Unexpected extra arguments/);
  });
});
