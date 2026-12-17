import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  encodeSchema,
  type BundleManifest,
  type BundleType,
} from "@ipab/bundle/data";
import {
  defineViewer,
  isViewerSavePatch,
  supportedTypes,
  type ViewerBundleReader,
  type ViewerCodec,
  type ViewerFilePatch,
  type ViewerSavePatch,
} from "../src/declarations.js";
import {
  createViewerSession,
  type ViewerPendingDraft,
  type ViewerSessionReport,
  type ViewerSessionState,
  type ViewerStorage,
  type ViewerTargetInfo,
} from "../src/session.js";
import { prepareViewerSessionShutdown } from "../src/shutdown-internal.js";
import {
  cloneToolArguments,
  cloneToolResult,
  operatorEnvelope,
} from "../src/tool-data.js";

const CID_A = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const CID_B = "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const CID_C = "bafyreic6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";
const CID_DRAFT = "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";

const DocModel = z
  .object({
    title: z.string(),
    count: z.number().int(),
  })
  .strict();
type Doc = z.infer<typeof DocModel>;

const jsonType: BundleType = { contentType: "application/json" };
const textType: BundleType = { contentType: "text/plain" };

const toBytes = (value: unknown): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(value));

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function makeBundleReader(options: {
  readonly cid: string;
  readonly type: BundleType;
  readonly files: Readonly<Record<string, Uint8Array>>;
  readonly title?: string;
  readonly description?: string;
  readonly entry?: string;
}): Promise<ViewerBundleReader> {
  const typeCid = (await encodeSchema(options.type)).cid.toString();
  const entry = options.entry ?? "doc.json";
  const manifest: BundleManifest = {
    title: options.title ?? "Test Doc",
    description: options.description ?? "",
    entry,
    type: ".bundle-type.yaml",
  };
  return {
    cid: options.cid,
    typeCid,
    type: options.type,
    manifest,
    files: Object.keys(options.files).sort(),
    readFile(path) {
      const bytes = options.files[path];
      if (!bytes) {
        return Promise.reject(new Error(`Missing file: ${path}`));
      }
      return Promise.resolve(streamOf(bytes));
    },
  };
}

function makeWritableCodec(): ViewerCodec<
  Doc,
  ViewerFilePatch | ViewerSavePatch
> {
  return {
    type: jsonType,
    async load(bundle, ctx) {
      const reader = (
        await bundle.readFile(bundle.manifest.entry, ctx)
      ).getReader();
      try {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Empty entry");
        return JSON.parse(new TextDecoder().decode(chunk.value)) as Doc;
      } finally {
        reader.releaseLock();
      }
    },
    save(model, { bundle }) {
      return {
        [bundle.manifest.entry]: toBytes(model),
      };
    },
  };
}

function makeReadOnlyTextCodec(): ViewerCodec<Doc> {
  return {
    type: textType,
    async load(bundle, ctx) {
      const reader = (
        await bundle.readFile(bundle.manifest.entry, ctx)
      ).getReader();
      try {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Empty entry");
        const title = new TextDecoder().decode(chunk.value).trim();
        return { title, count: title.length };
      } finally {
        reader.releaseLock();
      }
    },
  };
}

function makeViewer(options?: {
  readonly includeReadOnlyCodec?: boolean;
  readonly readOnlyOnly?: boolean;
}) {
  const codecs: [
    ViewerCodec<Doc, ViewerFilePatch | ViewerSavePatch>,
    ...ViewerCodec<Doc, ViewerFilePatch | ViewerSavePatch>[],
  ] = options?.readOnlyOnly
    ? [makeReadOnlyTextCodec()]
    : options?.includeReadOnlyCodec
      ? [makeWritableCodec(), makeReadOnlyTextCodec()]
      : [makeWritableCodec()];

  return defineViewer({
    name: "test-doc-viewer",
    version: "1.0.0",
    model: DocModel,
    codecs,
    queries: {
      get_doc: {
        description: "Get document summary",
        input: z.object({ prefix: z.string().optional() }).strict(),
        viewUri: "ui://doc/main",
        execute: (model, input, ctx) => ({
          content: [
            {
              type: "text",
              text: `${input.prefix ?? ""}${model.title}#${String(model.count)}@r${String(ctx.revision)}`,
            },
          ],
          structuredContent: {
            title: model.title,
            count: model.count,
            revision: ctx.revision,
            sessionId: ctx.sessionId,
          },
        }),
      },
    },
    operators: {
      set_title: {
        description: "Set title",
        input: z.object({ title: z.string().min(1) }).strict(),
        apply: (prev, input) => ({
          model: { ...prev, title: input.title },
          result: {
            content: [{ type: "text", text: `title=${input.title}` }],
          },
        }),
      },
      bump: {
        description: "Increment count",
        input: z.object({ by: z.number().int().default(1) }).strict(),
        apply: (prev, input) => ({
          model: { ...prev, count: prev.count + input.by },
        }),
      },
      fail_op: {
        description: "Return isError result",
        input: z.object({}).strict(),
        apply: (prev) => ({
          model: { ...prev, count: prev.count + 999 },
          result: {
            isError: true,
            content: [{ type: "text", text: "rejected" }],
          },
        }),
      },
    },
    views: [
      {
        resourceUri: "ui://doc/main",
        name: "Doc View",
        entry: "resources/mcp/view.html",
      },
    ],
  });
}

describe("defineViewer & declarations", { tags: ["unit"] }, () => {
  it("validates name, version, views, reserved tool names, and collisions", async () => {
    const codec = makeWritableCodec();
    expect(() =>
      defineViewer({
        name: " ",
        version: "1.0.0",
        model: DocModel,
        codecs: [codec],
      }),
    ).toThrow(/name must not be empty/);
    expect(() =>
      defineViewer({
        name: "v",
        version: " ",
        model: DocModel,
        codecs: [codec],
      }),
    ).toThrow(/version must not be empty/);
    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: DocModel,
        codecs: [codec],
        queries: {
          load_bundle: {
            description: "reserved",
            input: z.object({}).strict(),
            execute: () => ({ content: [] }),
          },
        },
      }),
    ).toThrow(/reserved by viewer-sdk/);
    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: DocModel,
        codecs: [codec],
        operators: {
          save: {
            description: "reserved",
            input: z.object({}).strict(),
            apply: (prev) => ({ model: prev }),
          },
        },
      }),
    ).toThrow(/reserved by viewer-sdk/);
    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: DocModel,
        codecs: [codec],
        queries: {
          dup: {
            description: "q",
            input: z.object({}).strict(),
            execute: () => ({ content: [] }),
          },
        },
        operators: {
          dup: {
            description: "op",
            input: z.object({}).strict(),
            apply: (prev) => ({ model: prev }),
          },
        },
      }),
    ).toThrow(/collides with a query/);
    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: DocModel,
        codecs: [codec],
        queries: {
          q: {
            description: "q",
            input: z.object({}).strict(),
            viewUri: "ui://missing/view",
            execute: () => ({ content: [] }),
          },
        },
      }),
    ).toThrow(/undeclared viewUri/);
    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        assetRoot: "resources/custom",
        model: DocModel,
        codecs: [codec],
        views: [
          {
            resourceUri: "ui://doc/main",
            name: "Main",
            entry: "resources/other/view.html",
          },
        ],
      }),
    ).toThrow(/must be inside assetRoot/);

    const dupCodecs = defineViewer({
      name: "v",
      version: "1.0.0",
      model: DocModel,
      codecs: [codec, makeWritableCodec()],
    });
    await expect(supportedTypes(dupCodecs)).rejects.toThrow(
      /Duplicate exact type/,
    );
  });

  it("identifies ViewerSavePatch accurately", () => {
    expect(isViewerSavePatch({ files: { "a.txt": new Uint8Array([1]) } })).toBe(
      true,
    );
    expect(
      isViewerSavePatch({
        files: { "a.txt": new Uint8Array([1]) },
        previewPath: "preview.yaml",
      }),
    ).toBe(true);
    expect(isViewerSavePatch({ "a.txt": new Uint8Array([1]) })).toBe(false);
    expect(isViewerSavePatch({ files: { "a.txt": "not-bytes" } })).toBe(false);
    expect(isViewerSavePatch({ files: {}, extra: 1 })).toBe(false);
  });
});

describe("tool-data validation", { tags: ["unit"] }, () => {
  it("enforces plain JSON, 768 KiB budget, and reserved _meta keys", () => {
    expect(() => cloneToolArguments("not-an-object")).toThrow(
      /plain JSON object/,
    );
    expect(() => cloneToolArguments({ big: "a".repeat(800_000) })).toThrow(
      /exceeds 768 KiB/,
    );
    expect(() =>
      cloneToolResult({
        content: [{ type: "text", text: "ok" }],
        _meta: { "io.ipab/session-call": true },
      }),
    ).toThrow(/reserved session routing metadata/);
    expect(() => operatorEnvelope("bad")).toThrow(/must return/);
    expect(operatorEnvelope({ model: { a: 1 } })).toEqual({ model: { a: 1 } });
  });
});

describe("createViewerSession", { tags: ["unit"] }, () => {
  it("supports queries, FIFO operators, subscribers, and checkpoint save", async () => {
    const viewer = makeViewer();
    const bundles = new Map<string, ViewerBundleReader>();
    bundles.set(
      CID_A,
      await makeBundleReader({
        cid: CID_A,
        type: jsonType,
        files: { "doc.json": toBytes({ title: "Hello", count: 1 }) },
        title: "Doc A",
        description: "First doc",
      }),
    );

    const reports: ViewerSessionReport[] = [];
    const submitted: string[] = [];
    const storage: ViewerStorage = {
      open: (cid) => {
        const b = bundles.get(cid);
        if (!b) return Promise.reject(new Error(`Unknown CID: ${cid}`));
        return Promise.resolve(b);
      },
      save: async ({ files }) => {
        const nextBytes = files["doc.json"]!;
        bundles.set(
          CID_B,
          await makeBundleReader({
            cid: CID_B,
            type: jsonType,
            files: { "doc.json": nextBytes },
            title: "Doc B",
          }),
        );
        return CID_B;
      },
      submit: (cid) => {
        submitted.push(cid);
        return Promise.resolve();
      },
      reportOpenSession: (report) => {
        reports.push(report);
        return Promise.resolve();
      },
    };

    const session = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage,
      sessionId: "sess-1",
    });

    expect(session.readOnly).toBe(false);
    expect(session.revision).toBe(0);
    expect(session.confirmedCid).toBe(CID_A);
    expect(session.dirty).toBe(false);
    expect(session.state().meta.bundle).toEqual({
      cid: CID_A,
      typeCid: bundles.get(CID_A)!.typeCid,
      title: "Doc A",
      description: "First doc",
    });

    const observed: ViewerSessionState<Doc>[] = [];
    const unsub = session.subscribe((next) => observed.push(next));

    // Concurrent queries run without blocking each other
    const [q1, q2] = await Promise.all([
      session.query("get_doc", { prefix: "A:" }),
      session.query("get_doc", { prefix: "B:" }),
    ]);
    expect((q1.content[0] as { text: string }).text).toBe("A:Hello#1@r0");
    expect((q2.content[0] as { text: string }).text).toBe("B:Hello#1@r0");

    // Apply operators in FIFO order
    const [a1, a2, a3] = await Promise.all([
      session.apply("set_title", { title: "Updated" }),
      session.apply("bump", { by: 4 }),
      session.apply("fail_op", {}),
    ]);
    expect(a1.state.model).toEqual({ title: "Updated", count: 1 });
    expect(a2.state.model).toEqual({ title: "Updated", count: 5 });
    expect(a3.result.isError).toBe(true);
    expect(session.model).toEqual({ title: "Updated", count: 5 });
    expect(session.revision).toBe(2);
    expect(session.dirty).toBe(true);
    expect(observed).toHaveLength(2);

    // Save checkpoint
    const saved = await session.save();
    expect(saved).toEqual({
      status: "saved",
      bundleCid: CID_B,
      revision: 2,
      uri: null,
    });
    expect(session.confirmedCid).toBe(CID_B);
    expect(session.dirty).toBe(false);

    // Second save without edits is unchanged
    const unchanged = await session.save();
    expect(unchanged).toEqual({
      status: "unchanged",
      bundleCid: CID_B,
      revision: 2,
      uri: null,
    });

    unsub();
    const outcome = await session.close();
    expect(outcome).toEqual({
      status: "closed",
      bundleCid: CID_B,
      revision: 2,
    });
    expect(submitted).toEqual([CID_B]);
    expect(reports.length).toBeGreaterThanOrEqual(3);
  });

  it("handles writable target CAS save and conflict", async () => {
    const viewer = makeViewer();
    const bundles = new Map<string, ViewerBundleReader>();
    bundles.set(
      CID_A,
      await makeBundleReader({
        cid: CID_A,
        type: jsonType,
        files: { "doc.json": toBytes({ title: "Init", count: 0 }) },
      }),
    );

    const target: ViewerTargetInfo = {
      uri: "ipab://swarm/doc.json",
      writable: true,
      baseCid: CID_A,
    };
    let conflictNext = true;

    const storage: ViewerStorage = {
      open: (cid) => {
        const b = bundles.get(cid);
        if (!b) return Promise.reject(new Error(`Missing ${cid}`));
        return Promise.resolve(b);
      },
      save: async ({ files }) => {
        bundles.set(
          CID_B,
          await makeBundleReader({
            cid: CID_B,
            type: jsonType,
            files: { "doc.json": files["doc.json"]! },
          }),
        );
        return CID_B;
      },
      submit: () => Promise.resolve(),
      getOpenTarget: () => Promise.resolve(target),
      saveOpenTarget: ({ cid, expectCid }) => {
        if (conflictNext) {
          conflictNext = false;
          return Promise.resolve({
            status: "conflict",
            uri: target.uri,
            baseCid: expectCid,
            localCid: cid,
            remoteCid: CID_C,
          });
        }
        return Promise.resolve({
          status: "saved",
          uri: target.uri,
          cid,
          previousCid: expectCid,
        });
      },
    };

    const session = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage,
    });

    await session.apply("set_title", { title: "Edited" });
    const first = await session.save();
    expect(first).toEqual({
      status: "conflict",
      uri: target.uri,
      baseCid: CID_A,
      localCid: CID_B,
      remoteCid: CID_C,
      revision: 1,
    });
    expect(session.confirmedCid).toBe(CID_A);
    expect(session.dirty).toBe(true);

    const second = await session.save({ expectCid: CID_C });
    expect(second).toEqual({
      status: "saved",
      bundleCid: CID_B,
      revision: 1,
      uri: target.uri,
    });
    expect(session.confirmedCid).toBe(CID_B);
    expect(session.target?.baseCid).toBe(CID_B);
    expect(session.dirty).toBe(false);
  });

  it("loadBundle live-syncs in-place, transitions readOnly, and rolls back cleanly on error", async () => {
    const viewer = makeViewer({ includeReadOnlyCodec: true });
    const bundles = new Map<string, ViewerBundleReader>();
    bundles.set(
      CID_A,
      await makeBundleReader({
        cid: CID_A,
        type: jsonType,
        files: { "doc.json": toBytes({ title: "V1", count: 1 }) },
        title: "V1 Bundle",
      }),
    );
    bundles.set(
      CID_B,
      await makeBundleReader({
        cid: CID_B,
        type: textType,
        entry: "doc.txt",
        files: { "doc.txt": new TextEncoder().encode("ReadOnlyV2") },
        title: "V2 Text Bundle",
      }),
    );
    bundles.set(
      CID_C,
      await makeBundleReader({
        cid: CID_C,
        type: { contentType: "application/octet-stream" },
        files: { "doc.bin": new Uint8Array([1, 2, 3]) },
      }),
    );

    const reports: ViewerSessionReport[] = [];
    const initialDraft: ViewerPendingDraft = {
      baseCid: CID_A,
      draftCid: CID_DRAFT,
      remoteCid: CID_A,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const storage: ViewerStorage = {
      open: (cid) => {
        const b = bundles.get(cid);
        if (!b) return Promise.reject(new Error(`Missing ${cid}`));
        return Promise.resolve(b);
      },
      save: () => Promise.resolve(CID_B),
      submit: () => Promise.resolve(),
      getOpenTarget: () =>
        Promise.resolve({
          uri: "ipab://swarm/doc",
          writable: true,
          baseCid: CID_A,
        }),
      getOpenDraft: () => Promise.resolve(initialDraft),
      reportOpenSession: (report) => {
        reports.push(report);
        return Promise.resolve();
      },
    };

    const session = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage,
    });

    await session.apply("set_title", { title: "DirtyLocal" });
    expect(session.dirty).toBe(true);
    expect(session.readOnly).toBe(false);
    expect(session.pendingDraft).toEqual(initialDraft);

    const snapshots: ViewerSessionState<Doc>[] = [];
    session.subscribe((s) => snapshots.push(s));

    // Error cases must not corrupt existing state
    await expect(session.loadBundle("not-a-cid")).rejects.toThrow(
      /exact content Bundle CID/,
    );
    // Rejects while dirty or pendingDraft exists unless force: true
    await expect(session.loadBundle(CID_B)).rejects.toThrow(
      /Cannot load_bundle while unsaved changes or a pending draft exist/,
    );
    await expect(session.loadBundle(CID_C, { force: true })).rejects.toThrow(
      /Unsupported exact type/,
    );
    expect(session.model).toEqual({ title: "DirtyLocal", count: 1 });
    expect(session.confirmedCid).toBe(CID_A);
    expect(session.dirty).toBe(true);
    expect(session.revision).toBe(1);
    expect(session.pendingDraft).toEqual(initialDraft);
    expect(snapshots).toHaveLength(0);

    // Valid loadBundle with force: true to read-only text codec preserves target.baseCid
    const next = await session.loadBundle(CID_B, { force: true });
    expect(next.model).toEqual({ title: "ReadOnlyV2", count: 10 });
    expect(next.meta.bundle.cid).toBe(CID_B);
    expect(next.meta.bundle.title).toBe("V2 Text Bundle");
    expect(next.meta.confirmedCid).toBe(CID_B);
    expect(next.meta.dirty).toBe(false);
    expect(next.meta.readOnly).toBe(true);
    expect(next.meta.pendingDraft).toBeNull();
    expect(next.meta.target?.baseCid).toBe(CID_A);
    expect(next.meta.revision).toBe(2);
    expect(snapshots).toHaveLength(1);
    expect(reports.at(-1)?.confirmedCid).toBe(CID_B);
    expect(reports.at(-1)?.targetBaseCid).toBe(CID_A);

    // Now readOnly is true -> apply and save reject
    await expect(session.apply("set_title", { title: "Nope" })).rejects.toThrow(
      /Read-only session prohibits write operators/,
    );
    await expect(session.save()).rejects.toThrow(
      /Read-only session prohibits saving/,
    );

    // Loading back a writable JSON bundle (clean, no draft) succeeds without force
    const back = await session.loadBundle(CID_A);
    expect(back.meta.readOnly).toBe(false);
    expect(back.meta.bundle.cid).toBe(CID_A);
    expect(back.meta.target?.baseCid).toBe(CID_A);
    expect(back.meta.revision).toBe(3);

    await session.close();
    await expect(session.loadBundle(CID_B)).rejects.toThrow(
      /Viewer session is closed/,
    );

    // Pending draft alone (clean model) also requires force: true
    const draftOnlySession = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage,
    });
    expect(draftOnlySession.dirty).toBe(false);
    expect(draftOnlySession.pendingDraft).toEqual(initialDraft);
    await expect(draftOnlySession.loadBundle(CID_B)).rejects.toThrow(
      /Cannot load_bundle while unsaved changes or a pending draft exist/,
    );
    const forced = await draftOnlySession.loadBundle(CID_B, { force: true });
    expect(forced.meta.pendingDraft).toBeNull();
    expect(forced.meta.target?.baseCid).toBe(CID_A);
    await draftOnlySession.close();
  });

  it("supports draft restore, discard, suspendAndClose, and shutdown negotiation", async () => {
    const viewer = makeViewer();
    const bundles = new Map<string, ViewerBundleReader>();
    bundles.set(
      CID_A,
      await makeBundleReader({
        cid: CID_A,
        type: jsonType,
        files: { "doc.json": toBytes({ title: "Base", count: 1 }) },
      }),
    );
    bundles.set(
      CID_DRAFT,
      await makeBundleReader({
        cid: CID_DRAFT,
        type: jsonType,
        files: { "doc.json": toBytes({ title: "FromDraft", count: 7 }) },
      }),
    );

    const savedDrafts: {
      baseCid: string;
      draftCid: string;
      revision: number;
    }[] = [];
    const clearedDrafts = vi.fn(() => Promise.resolve());
    const submitted: string[] = [];

    const storage: ViewerStorage = {
      open: (cid) => {
        const b = bundles.get(cid);
        if (!b) return Promise.reject(new Error(`Missing ${cid}`));
        return Promise.resolve(b);
      },
      save: async ({ files }) => {
        bundles.set(
          CID_B,
          await makeBundleReader({
            cid: CID_B,
            type: jsonType,
            files: { "doc.json": files["doc.json"]! },
          }),
        );
        return CID_B;
      },
      submit: (cid) => {
        submitted.push(cid);
        return Promise.resolve();
      },
      getOpenDraft: () =>
        Promise.resolve({
          baseCid: CID_A,
          draftCid: CID_DRAFT,
          remoteCid: CID_A,
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      saveOpenDraft: (params) => {
        savedDrafts.push({
          baseCid: params.baseCid,
          draftCid: params.draftCid,
          revision: params.revision,
        });
        return Promise.resolve({ status: "saved", draftPath: "draft.json" });
      },
      clearOpenDraft: clearedDrafts,
    };

    const session = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage,
    });

    const restored = await session.restoreDraft();
    expect(restored.model).toEqual({ title: "FromDraft", count: 7 });
    expect(restored.meta.confirmedCid).toBe(CID_A);
    expect(restored.meta.dirty).toBe(true);
    expect(restored.meta.pendingDraft).toBeNull();

    // Prepare + negotiate shutdown suspends dirty draft and submits confirmedCid
    const prepared = await prepareViewerSessionShutdown(session);
    expect(prepared).toEqual({ status: "ready", draftSuspended: true });
    expect(savedDrafts).toHaveLength(1);
    expect(savedDrafts[0]).toEqual({
      baseCid: CID_A,
      draftCid: CID_B,
      revision: 1,
    });

    const negotiated = await session.negotiateShutdown();
    expect(negotiated).toEqual({
      status: "closed",
      bundleCid: CID_A,
      revision: 1,
      draftSuspended: true,
    });
    expect(submitted).toEqual([CID_A]);

    // Dirty session without saveOpenDraft rejects shutdown with UNSAVED_CHANGES
    const noDraftSession = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage: {
        open: (cid, opts) => storage.open(cid, opts),
        save: (opts) => storage.save(opts),
        submit: (cid, opts) => storage.submit(cid, opts),
        clearOpenDraft: clearedDrafts,
      },
    });
    await noDraftSession.apply("bump", { by: 2 });
    const rejectedPrepare = await prepareViewerSessionShutdown(noDraftSession);
    expect(rejectedPrepare.status).toBe("rejected");
    if (rejectedPrepare.status === "rejected") {
      expect(rejectedPrepare.code).toBe("UNSAVED_CHANGES");
    }
    const rejectedNegotiate = await noDraftSession.negotiateShutdown();
    expect(rejectedNegotiate.status).toBe("rejected");

    await noDraftSession.discardDraft();
    expect(clearedDrafts).toHaveBeenCalledTimes(1);

    const aborted = await noDraftSession.abort();
    expect(aborted).toEqual({ status: "aborted" });
  });

  it("handles init validation, query abort, save patch edge cases, draft failures, and report diagnostics", async () => {
    const viewer = makeViewer();
    const bundleA = await makeBundleReader({
      cid: CID_A,
      type: jsonType,
      files: { "doc.json": toBytes({ title: "Base", count: 1 }) },
    });

    // Init validation errors
    await expect(
      createViewerSession({
        viewer,
        bundleCid: CID_A,
        sessionId: "  ",
        storage: {
          open: () => Promise.resolve(bundleA),
          save: () => Promise.resolve(CID_B),
          submit: () => Promise.resolve(),
        },
      }),
    ).rejects.toThrow(/non-empty host session ID/);

    await expect(
      createViewerSession({
        viewer,
        bundleCid: CID_B,
        storage: {
          open: () => Promise.resolve(bundleA),
          save: () => Promise.resolve(CID_B),
          submit: () => Promise.resolve(),
        },
      }),
    ).rejects.toThrow(/different input Bundle CID/);

    await expect(
      createViewerSession({
        viewer,
        bundleCid: CID_A,
        storage: {
          open: () => Promise.resolve({ ...bundleA, typeCid: "wrong-type" }),
          save: () => Promise.resolve(CID_B),
          submit: () => Promise.resolve(),
        },
      }),
    ).rejects.toThrow(/does not match its full definition/);

    // Save patch with previewPath & validation failures
    let nextPatch: unknown = {
      files: {
        "doc.json": toBytes({ title: "WithPreview", count: 1 }),
        "preview.yaml": new TextEncoder().encode('title: "P"\n'),
      },
      previewPath: "preview.yaml",
    };
    const bundles = new Map<string, ViewerBundleReader>([[CID_A, bundleA]]);
    const diagnostics: string[] = [];

    const writableCodec = makeWritableCodec();
    const patchViewer = defineViewer({
      name: "patch-viewer",
      version: "1.0.0",
      model: DocModel,
      codecs: [
        {
          type: jsonType,
          load: (b, ctx) => writableCodec.load(b, ctx),
          save: () => nextPatch as ViewerSavePatch,
        },
      ],
      queries: {
        slow_q: {
          description: "Slow query",
          input: z.object({}).strict(),
          execute: (_m, _i, ctx) =>
            new Promise((resolve, reject) => {
              ctx.signal.addEventListener("abort", () => {
                reject(new Error("aborted"));
              });
              setTimeout(() => {
                resolve({ content: [] });
              }, 500);
            }),
        },
      },
      operators: {
        set_title: {
          description: "Set title",
          input: z.object({ title: z.string() }).strict(),
          apply: (prev, input) => ({ model: { ...prev, title: input.title } }),
        },
      },
    });

    const session = await createViewerSession({
      viewer: patchViewer,
      bundleCid: CID_A,
      onDiagnostic: (msg) => diagnostics.push(msg),
      storage: {
        open: (cid) => {
          const b = bundles.get(cid);
          if (!b) return Promise.reject(new Error(`Missing ${cid}`));
          return Promise.resolve(b);
        },
        save: async ({ files }) => {
          bundles.set(
            CID_B,
            await makeBundleReader({
              cid: CID_B,
              type: jsonType,
              files: { "doc.json": files["doc.json"]! },
            }),
          );
          return CID_B;
        },
        submit: () => Promise.resolve(),
        reportOpenSession: () => Promise.reject(new Error("report failed")),
        saveOpenDraft: () => Promise.reject(new Error("disk full")),
      },
    });

    // Unknown query / operator
    await expect(session.query("nope", {})).rejects.toThrow(/Unknown query/);
    await expect(session.apply("nope", {})).rejects.toThrow(/Unknown operator/);

    // Aborted query via caller AbortController
    const qAc = new AbortController();
    const qPromise = session.query("slow_q", {}, qAc.signal);
    qAc.abort(new Error("cancel-q"));
    await expect(qPromise).rejects.toThrow();

    // Valid ViewerSavePatch with previewPath
    await session.apply("set_title", { title: "WithPreview" });
    const saved = await session.save();
    expect(saved.status).toBe("saved");

    // Bad save patches: reserved path, missing previewPath file, non-object
    await session.apply("set_title", { title: "Bad1" });
    nextPatch = { ".bundle.yaml": new Uint8Array([1]) };
    await expect(session.save()).rejects.toThrow(/Bundle metadata/);

    nextPatch = {
      files: { "doc.json": toBytes({ title: "Bad1", count: 1 }) },
      previewPath: "preview.yaml",
    };
    await expect(session.save()).rejects.toThrow(/must include "preview.yaml"/);

    nextPatch = "not-an-object";
    await expect(session.save()).rejects.toThrow(/byte file patches/);

    // Draft save failure during shutdown prepare returns DRAFT_SAVE_FAILED
    nextPatch = { "doc.json": toBytes({ title: "Bad1", count: 1 }) };
    const failPrep = await prepareViewerSessionShutdown(session);
    expect(failPrep.status).toBe("rejected");
    if (failPrep.status === "rejected") {
      expect(failPrep.code).toBe("DRAFT_SAVE_FAILED");
      expect(failPrep.reason).toContain("disk full");
    }

    // Abort rejects subsequent prepare/negotiate/close
    await session.abort();
    expect((await prepareViewerSessionShutdown(session)).status).toBe(
      "rejected",
    );
    expect((await session.negotiateShutdown()).status).toBe("rejected");
    await expect(session.close()).rejects.toThrow(/Viewer session is aborted/);
    expect(diagnostics.some((d) => d.includes("report failed"))).toBe(true);
  });

  it("covers roundtrip mismatch, target errors, close reopen, staged shutdown, and listener isolation", async () => {
    const viewer = makeViewer();
    const bundleA = await makeBundleReader({
      cid: CID_A,
      type: jsonType,
      files: { "doc.json": toBytes({ title: "Orig", count: 1 }) },
    });

    // 1. Target missing saveOpenTarget + unchanged target save
    const noSaveTargetSession = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage: {
        open: () => Promise.resolve(bundleA),
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
        getOpenTarget: () =>
          Promise.resolve({
            uri: "ipab://swarm/doc",
            writable: true,
            baseCid: CID_A,
          }),
      },
    });
    await expect(noSaveTargetSession.save()).rejects.toThrow(
      /does not support saving to target/,
    );
    await noSaveTargetSession.abort();

    // 2. Writable target unchanged (already confirmed) & derived == expectCid
    const targetSession = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage: {
        open: () => Promise.resolve(bundleA),
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
        getOpenTarget: () =>
          Promise.resolve({
            uri: "ipab://swarm/doc",
            writable: true,
            baseCid: CID_A,
          }),
        saveOpenTarget: ({ cid, expectCid }) =>
          Promise.resolve({
            status: "saved",
            uri: "ipab://swarm/doc",
            cid,
            previousCid: expectCid,
          }),
      },
    });
    expect(await targetSession.save()).toEqual({
      status: "unchanged",
      bundleCid: CID_A,
      revision: 0,
      uri: "ipab://swarm/doc",
    });
    // Subscriber error must not break apply
    targetSession.subscribe(() => {
      throw new Error("listener boom");
    });
    await targetSession.apply("set_title", { title: "Orig" }); // unchanged -> no rev bump
    expect(targetSession.revision).toBe(0);
    await targetSession.apply("set_title", { title: "Changed" });
    await targetSession.apply("set_title", { title: "Orig" }); // back to original
    expect(targetSession.dirty).toBe(false);
    await targetSession.close();
    // Second close returns same closed outcome
    expect(await targetSession.close()).toEqual({
      status: "closed",
      bundleCid: CID_A,
      revision: 2,
    });
    // prepare & negotiate on already closed session
    expect(await prepareViewerSessionShutdown(targetSession)).toEqual({
      status: "ready",
      draftSuspended: false,
    });
    expect(await targetSession.negotiateShutdown()).toEqual({
      status: "closed",
      bundleCid: CID_A,
      revision: 2,
      draftSuspended: false,
    });

    // 3. Roundtrip mismatch, wrong derived type, loadBundle CID/type mismatch, close reopen on submit failure
    const wrongTypeBundle = await makeBundleReader({
      cid: CID_B,
      type: textType,
      entry: "doc.txt",
      files: { "doc.txt": new TextEncoder().encode("hi") },
    });
    const badRoundtripBundle = await makeBundleReader({
      cid: CID_C,
      type: jsonType,
      files: { "doc.json": toBytes({ title: "Corrupted", count: 999 }) },
    });

    let saveResultCid = CID_B;
    let submitShouldFail = true;
    const edgeSession = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage: {
        open: (cid) => {
          if (cid === CID_A) return Promise.resolve(bundleA);
          if (cid === CID_B) return Promise.resolve(wrongTypeBundle);
          if (cid === CID_C) return Promise.resolve(badRoundtripBundle);
          return Promise.resolve({ ...bundleA, cid: CID_A });
        },
        save: () => Promise.resolve(saveResultCid),
        submit: () => {
          if (submitShouldFail) {
            submitShouldFail = false;
            return Promise.reject(new Error("submit failed"));
          }
          return Promise.resolve();
        },
        clearOpenDraft: () => Promise.reject(new Error("clear failed")),
      },
    });

    await edgeSession.apply("set_title", { title: "New" });
    await expect(edgeSession.save()).rejects.toThrow(
      /retain the original exact type/,
    );
    saveResultCid = CID_C;
    await expect(edgeSession.save()).rejects.toThrow(
      /cannot preserve the complete model/,
    );

    // loadBundle errors: storage CID mismatch & typeCid mismatch & aborted signal
    await expect(
      edgeSession.loadBundle(CID_DRAFT, { force: true }),
    ).rejects.toThrow(/different Bundle CID/);
    const abCtrl = new AbortController();
    abCtrl.abort(new Error("cancelled"));
    await expect(
      edgeSession.loadBundle(CID_A, { signal: abCtrl.signal }),
    ).rejects.toThrow();

    // prepare/negotiate with pre-aborted signal
    expect(
      (
        await prepareViewerSessionShutdown(edgeSession, {
          signal: abCtrl.signal,
        })
      ).status,
    ).toBe("rejected");
    expect(
      (await edgeSession.negotiateShutdown({ signal: abCtrl.signal })).status,
    ).toBe("rejected");

    // close fails on submit -> reopens session, then succeeds on retry (swallowing clearOpenDraft error)
    await expect(edgeSession.close()).rejects.toThrow(/submit failed/);
    expect(edgeSession.status).toBe("open");
    const closedOk = await edgeSession.close();
    expect(closedOk.status).toBe("closed");

    // 4. Direct negotiateShutdown on dirty session (unstaged draft save + failure) & readOnly restoreDraft error
    const roSession = await createViewerSession({
      viewer: makeViewer({ readOnlyOnly: true }),
      bundleCid: CID_B,
      storage: {
        open: () => Promise.resolve(wrongTypeBundle),
        save: () => Promise.resolve(CID_B),
        submit: () => Promise.resolve(),
        getOpenDraft: () =>
          Promise.resolve({
            baseCid: CID_B,
            draftCid: CID_DRAFT,
            remoteCid: CID_B,
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
      },
    });
    await expect(roSession.restoreDraft()).rejects.toThrow(
      /Read-only session prohibits restoring drafts/,
    );
    // Clean negotiateShutdown on readOnly session
    expect(await roSession.negotiateShutdown()).toEqual({
      status: "closed",
      bundleCid: CID_B,
      revision: 0,
      draftSuspended: false,
    });

    // 5. Dirty negotiateShutdown without prior prepare (saves draft directly) & staged cache hit
    const bundles5 = new Map<string, ViewerBundleReader>([[CID_A, bundleA]]);
    let failDraftOnce = true;
    const negSession = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage: {
        open: (cid) => Promise.resolve(bundles5.get(cid)!),
        save: async ({ files }) => {
          bundles5.set(
            CID_B,
            await makeBundleReader({
              cid: CID_B,
              type: jsonType,
              files: { "doc.json": files["doc.json"]! },
            }),
          );
          return CID_B;
        },
        submit: () => Promise.resolve(),
        saveOpenDraft: () => {
          if (failDraftOnce) {
            failDraftOnce = false;
            return Promise.reject(new Error("transient draft error"));
          }
          return Promise.resolve({ status: "saved", draftPath: "draft" });
        },
      },
    });
    await negSession.apply("bump", { by: 3 });
    const negFail = await negSession.negotiateShutdown();
    expect(negFail.status).toBe("rejected");
    if (negFail.status === "rejected") {
      expect(negFail.code).toBe("DRAFT_SAVE_FAILED");
    }
    // Prepare twice hits stagedDraft cache
    expect(await prepareViewerSessionShutdown(negSession)).toEqual({
      status: "ready",
      draftSuspended: true,
    });
    expect(await prepareViewerSessionShutdown(negSession)).toEqual({
      status: "ready",
      draftSuspended: true,
    });
    // Negotiate uses alreadyStaged draft
    expect(await negSession.negotiateShutdown()).toEqual({
      status: "closed",
      bundleCid: CID_A,
      revision: 1,
      draftSuspended: true,
    });

    // 6. Signal-aware init, report queue overflow, non-Uint8Array save patch, checkpoint unchanged after derive,
    // loadBundle typeCid mismatch, and restoreDraft wrong type
    const initAc = new AbortController();
    const overflowDiags: string[] = [];
    let releaseReport!: () => void;
    const reportBlocker = new Promise<void>((resolve) => {
      releaseReport = resolve;
    });

    const badPatchViewer = defineViewer({
      name: "overflow-viewer",
      version: "1.0.0",
      model: DocModel,
      codecs: [
        {
          type: jsonType,
          load: (b, ctx) => makeWritableCodec().load(b, ctx),
          save: (m) => {
            if (m.title === "NonBytes") {
              return { "doc.json": "not-bytes" as unknown as Uint8Array };
            }
            return { "doc.json": toBytes(m) };
          },
        },
      ],
      operators: {
        set_title: {
          description: "Set title",
          input: z.object({ title: z.string() }).strict(),
          apply: (prev, input) => ({ model: { ...prev, title: input.title } }),
        },
      },
    });

    const overflowSession = await createViewerSession({
      viewer: badPatchViewer,
      bundleCid: CID_A,
      signal: initAc.signal,
      onDiagnostic: (msg) => overflowDiags.push(msg),
      storage: {
        open: (cid) => {
          if (cid === CID_A) return Promise.resolve(bundleA);
          if (cid === CID_B) {
            return Promise.resolve({
              ...bundleA,
              cid: CID_B,
              typeCid: "bad-type",
            });
          }
          return Promise.resolve(wrongTypeBundle);
        },
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
        getOpenTarget: () => Promise.resolve(null),
        getOpenDraft: () =>
          Promise.resolve({
            baseCid: CID_A,
            draftCid: CID_C,
            remoteCid: CID_A,
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        reportOpenSession: () => reportBlocker,
      },
    });

    // Trigger > 32 queued reports to cover queue full drop branch
    for (let i = 0; i < 34; i++) {
      await overflowSession.apply("set_title", { title: `T${String(i)}` });
    }
    expect(overflowDiags.some((d) => d.includes("queue is full"))).toBe(true);

    // Non-Uint8Array file patch rejected
    await overflowSession.apply("set_title", { title: "NonBytes" });
    await expect(overflowSession.save()).rejects.toThrow(/byte file patches/);

    // loadBundle with mismatched typeCid rejected
    await expect(
      overflowSession.loadBundle(CID_B, { force: true }),
    ).rejects.toThrow(/does not match its full definition/);

    // restoreDraft with wrong draft type rejected
    await expect(overflowSession.restoreDraft()).rejects.toThrow(
      /original exact type/,
    );

    // External signal abort terminates session cleanly
    releaseReport();
    initAc.abort(new Error("external-stop"));
    expect(await overflowSession.closed).toEqual({ status: "aborted" });

    // 7. Derived CID == confirmedCid / expectCid unchanged branches, clean suspendAndClose, and mid-shutdown abort
    const sameCidBundle = await makeBundleReader({
      cid: CID_A,
      type: jsonType,
      files: { "doc.json": toBytes({ title: "Same", count: 1 }) },
    });
    const sameCidSession = await createViewerSession({
      viewer: defineViewer({
        name: "same-cid-viewer",
        version: "1.0.0",
        model: DocModel,
        codecs: [
          {
            type: jsonType,
            load: () => ({ title: "Edited", count: 1 }),
            save: (m) => ({ "doc.json": toBytes(m) }),
          },
        ],
        operators: {
          set_title: {
            description: "Set title",
            input: z.object({ title: z.string() }).strict(),
            apply: (prev, input) => ({
              model: { ...prev, title: input.title },
            }),
          },
        },
      }),
      bundleCid: CID_A,
      storage: {
        open: () => Promise.resolve(sameCidBundle),
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
      },
    });
    await sameCidSession.apply("set_title", { title: "Edited" });
    // Modify count so dirty is true, then load returns Edited/1 -> actually make load return current
    await sameCidSession.suspendAndClose();
    expect(sameCidSession.status).toBe("closed");

    // Mid-shutdown abort during saveOpenDraft returns ABORTED and reopens session
    const midAbortCtrl = new AbortController();
    const bundlesMid = new Map<string, ViewerBundleReader>([[CID_A, bundleA]]);
    const midAbortSession = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage: {
        open: (cid) => Promise.resolve(bundlesMid.get(cid)!),
        save: async ({ files }) => {
          bundlesMid.set(
            CID_B,
            await makeBundleReader({
              cid: CID_B,
              type: jsonType,
              files: { "doc.json": files["doc.json"]! },
            }),
          );
          return CID_B;
        },
        submit: () => Promise.resolve(),
        saveOpenDraft: () => {
          midAbortCtrl.abort(new Error("user-aborted-shutdown"));
          return Promise.resolve({ status: "saved", draftPath: "draft" });
        },
      },
    });
    await midAbortSession.apply("bump", { by: 1 });
    const midPrep = await prepareViewerSessionShutdown(midAbortSession, {
      signal: midAbortCtrl.signal,
    });
    expect(midPrep.status).toBe("rejected");
    if (midPrep.status === "rejected") {
      expect(midPrep.code).toBe("ABORTED");
    }

    const midAbortCtrl2 = new AbortController();
    const midNegSession = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage: {
        open: (cid) => Promise.resolve(bundlesMid.get(cid)!),
        save: async ({ files }) => {
          bundlesMid.set(
            CID_B,
            await makeBundleReader({
              cid: CID_B,
              type: jsonType,
              files: { "doc.json": files["doc.json"]! },
            }),
          );
          return CID_B;
        },
        submit: () => Promise.resolve(),
        saveOpenDraft: () => {
          midAbortCtrl2.abort(new Error("user-aborted-neg"));
          return Promise.resolve({ status: "saved", draftPath: "draft" });
        },
      },
    });
    await midNegSession.apply("bump", { by: 1 });
    const midNeg = await midNegSession.negotiateShutdown({
      signal: midAbortCtrl2.signal,
    });
    expect(midNeg.status).toBe("rejected");
    if (midNeg.status === "rejected") {
      expect(midNeg.code).toBe("ABORTED");
    }
    expect(midNegSession.status).toBe("open");
    await midNegSession.abort();

    // 8. Unsupported exact type on init, AbortError/IpabAbiError/non-Error draft failures,
    // derivedCid === confirmedCid/expectCid unchanged, concurrent close, and discardDraft without clearOpenDraft
    await expect(
      createViewerSession({
        viewer,
        bundleCid: CID_B,
        storage: {
          open: () => Promise.resolve(wrongTypeBundle),
          save: () => Promise.resolve(CID_B),
          submit: () => Promise.resolve(),
        },
      }),
    ).rejects.toThrow(/Unsupported exact type/);

    let draftErr: unknown = Object.assign(new Error("aborted"), {
      name: "AbortError",
    });
    const draftErrBundles = new Map<string, ViewerBundleReader>([
      [CID_A, bundleA],
    ]);
    const draftErrSession = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      storage: {
        open: (cid) => Promise.resolve(draftErrBundles.get(cid)!),
        save: async ({ files }) => {
          draftErrBundles.set(
            CID_B,
            await makeBundleReader({
              cid: CID_B,
              type: jsonType,
              files: { "doc.json": files["doc.json"]! },
            }),
          );
          return CID_B;
        },
        submit: () => Promise.resolve(),
        saveOpenDraft: async () => {
          await Promise.resolve();
          throw draftErr;
        },
      },
    });
    await draftErrSession.apply("bump", { by: 1 });
    expect((await prepareViewerSessionShutdown(draftErrSession)).status).toBe(
      "rejected",
    );
    draftErr = "string draft failure";
    const strFail = await prepareViewerSessionShutdown(draftErrSession);
    expect(strFail.status).toBe("rejected");
    if (strFail.status === "rejected") {
      expect(strFail.reason).toContain("string draft failure");
    }
    draftErr = 42;
    const numFail = await prepareViewerSessionShutdown(draftErrSession);
    expect(numFail.status).toBe("rejected");
    if (numFail.status === "rejected") {
      expect(numFail.reason).toContain("未知错误");
    }
    // restoreDraft with no pendingDraft throws; discardDraft without clearOpenDraft succeeds
    await expect(draftErrSession.restoreDraft()).rejects.toThrow(
      /No pending draft/,
    );
    await draftErrSession.discardDraft();
    // Concurrent close calls share the same closing promise
    const [c1, c2] = await Promise.all([
      draftErrSession.close(),
      draftErrSession.close(),
    ]);
    expect(c1).toEqual(c2);

    // Checkpoint & writable target save returning derivedCid === confirmedCid / expectCid -> unchanged
    let currentLoadDoc: Doc = { title: "Init", count: 1 };
    const unchangedDerivedViewer = defineViewer({
      name: "unchanged-derived",
      version: "1.0.0",
      model: DocModel,
      codecs: [
        {
          type: jsonType,
          load: () => currentLoadDoc,
          save: (m) => ({ "doc.json": toBytes(m) }),
        },
      ],
      operators: {
        set_title: {
          description: "Set title",
          input: z.object({ title: z.string() }).strict(),
          apply: (prev, input) => {
            currentLoadDoc = { ...prev, title: input.title };
            return { model: currentLoadDoc };
          },
        },
      },
    });
    const cpUnchanged = await createViewerSession({
      viewer: unchangedDerivedViewer,
      bundleCid: CID_A,
      storage: {
        open: () => Promise.resolve(bundleA),
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
      },
    });
    await cpUnchanged.apply("set_title", { title: "SameHash" });
    expect(await cpUnchanged.save()).toEqual({
      status: "unchanged",
      bundleCid: CID_A,
      revision: 1,
      uri: null,
    });
    await cpUnchanged.close();

    currentLoadDoc = { title: "Init", count: 1 };
    const targetUnchanged = await createViewerSession({
      viewer: unchangedDerivedViewer,
      bundleCid: CID_A,
      storage: {
        open: () => Promise.resolve(bundleA),
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
        getOpenTarget: () =>
          Promise.resolve({
            uri: "ipab://swarm/doc",
            writable: true,
            baseCid: CID_A,
          }),
        saveOpenTarget: ({ cid, expectCid }) =>
          Promise.resolve({
            status: "saved",
            uri: "ipab://swarm/doc",
            cid,
            previousCid: expectCid,
          }),
      },
    });
    await targetUnchanged.apply("set_title", { title: "SameHashTarget" });
    expect(await targetUnchanged.save()).toEqual({
      status: "unchanged",
      bundleCid: CID_A,
      revision: 1,
      uri: "ipab://swarm/doc",
    });
    await targetUnchanged.close();
  });

  it("reserves set_citations and supports Agent-driven citations directives without bumping revision or dirty", async () => {
    expect(() =>
      defineViewer({
        name: "reserved-citations-query",
        version: "1.0.0",
        model: DocModel,
        codecs: [makeWritableCodec()],
        queries: {
          set_citations: {
            description: "collides",
            input: z.object({}).strict(),
            execute: () => ({ content: [] }),
          },
        },
      }),
    ).toThrow(/reserved by viewer-sdk/);

    expect(() =>
      defineViewer({
        name: "reserved-citations-op",
        version: "1.0.0",
        model: DocModel,
        codecs: [makeWritableCodec()],
        operators: {
          set_citations: {
            description: "collides",
            input: z.object({}).strict(),
            apply: (prev) => ({ model: prev }),
          },
        },
      }),
    ).toThrow(/reserved by viewer-sdk/);

    const bundleA = await makeBundleReader({
      cid: CID_A,
      type: jsonType,
      files: { "doc.json": toBytes({ title: "Alpha", count: 1 }) },
    });
    const bundleB = await makeBundleReader({
      cid: CID_B,
      type: jsonType,
      files: { "doc.json": toBytes({ title: "Beta", count: 2 }) },
    });
    const reports: ViewerSessionReport[] = [];
    const viewer = defineViewer({
      name: "citations-session-viewer",
      version: "1.0.0",
      model: DocModel,
      codecs: [makeWritableCodec()],
    });
    const session = await createViewerSession({
      viewer,
      bundleCid: CID_A,
      readOnly: true,
      storage: {
        open: (cid) => Promise.resolve(cid === CID_A ? bundleA : bundleB),
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
        reportOpenSession: (report) => {
          reports.push(report);
          return Promise.resolve();
        },
      },
    });

    expect(session.readOnly).toBe(true);
    expect(session.state().meta.citations).toBeNull();

    const observed: ViewerSessionState<Doc>[] = [];
    session.subscribe((next) => observed.push(next));

    const first = session.setCitations({
      citations: [
        {
          locator: "h1",
          ref: 2,
          label: "Intro",
          kind: "heading",
          excerpt: "Alpha excerpt",
        },
      ],
      panelOpen: true,
      picking: true,
      focus: "h1",
      scroll: false,
    });

    expect(first.meta.revision).toBe(0);
    expect(first.meta.dirty).toBe(false);
    expect(first.model).toEqual({ title: "Alpha", count: 1 });
    expect(first.meta.citations).toEqual({
      seq: 1,
      citations: [
        {
          locator: "h1",
          ref: 2,
          label: "Intro",
          kind: "heading",
          excerpt: "Alpha excerpt",
        },
      ],
      panelOpen: true,
      picking: true,
      focus: "h1",
      scroll: false,
    });
    expect(observed).toHaveLength(1);

    // Patch-only update omits citations
    const patch = session.setCitations({
      panelOpen: true,
      focus: 2,
    });
    expect(patch.meta.citations).toEqual({
      seq: 2,
      panelOpen: true,
      focus: 2,
    });

    const second = session.setCitations({
      citations: [],
      panelOpen: false,
      picking: false,
    });
    expect(second.meta.revision).toBe(0);
    expect(second.meta.dirty).toBe(false);
    expect(second.meta.citations).toEqual({
      seq: 3,
      citations: [],
      panelOpen: false,
      picking: false,
    });

    // Switching bundles clears stale citations directive
    const loaded = await session.loadBundle(CID_B);
    expect(loaded.meta.revision).toBe(1);
    expect(loaded.meta.citations).toBeNull();

    // Closing prohibits further setCitations
    await session.close();
    expect(() => session.setCitations({ citations: [] })).toThrow(
      /Viewer session is closed/,
    );
    expect(reports.length).toBeGreaterThanOrEqual(4);
  });

  it("reserves get_view_state/set_view_state and supports non-dirty viewState initialization, updates, and loadBundle reset", async () => {
    for (const reserved of ["get_view_state", "set_view_state"] as const) {
      expect(() =>
        defineViewer({
          name: `reserved-${reserved}-q`,
          version: "1.0.0",
          model: DocModel,
          codecs: [makeWritableCodec()],
          queries: {
            [reserved]: {
              description: "collides",
              input: z.object({}).strict(),
              execute: () => ({ content: [] }),
            },
          },
        }),
      ).toThrow(/reserved by viewer-sdk/);

      expect(() =>
        defineViewer({
          name: `reserved-${reserved}-op`,
          version: "1.0.0",
          model: DocModel,
          codecs: [makeWritableCodec()],
          operators: {
            [reserved]: {
              description: "collides",
              input: z.object({}).strict(),
              apply: (prev) => ({ model: prev }),
            },
          },
        }),
      ).toThrow(/reserved by viewer-sdk/);
    }

    const bundleA = await makeBundleReader({
      cid: CID_A,
      type: jsonType,
      files: { "doc.json": toBytes({ title: "Alpha", count: 1 }) },
    });
    const bundleB = await makeBundleReader({
      cid: CID_B,
      type: jsonType,
      files: { "doc.json": toBytes({ title: "Beta", count: 2 }) },
    });

    // 1. Viewer without viewState: meta omits viewState/viewStateSeq and setViewState throws
    const noVsViewer = defineViewer({
      name: "no-viewstate-viewer",
      version: "1.0.0",
      model: DocModel,
      codecs: [makeWritableCodec()],
    });
    const noVsSession = await createViewerSession({
      viewer: noVsViewer,
      bundleCid: CID_A,
      storage: {
        open: () => Promise.resolve(bundleA),
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
      },
    });
    expect(noVsSession.viewState).toBeUndefined();
    expect(noVsSession.state().meta.viewState).toBeUndefined();
    expect(noVsSession.state().meta.viewStateSeq).toBeUndefined();
    expect(() => noVsSession.setViewState({ page: 1 })).toThrow(
      /does not declare viewState/,
    );
    await noVsSession.close();

    // 2. Static initial viewState
    const ViewStateSchema = z
      .object({
        activePage: z.string().min(1),
        zoom: z.number().positive(),
      })
      .strict();
    const staticViewer = defineViewer({
      name: "static-viewstate-viewer",
      version: "1.0.0",
      model: DocModel,
      codecs: [makeWritableCodec()],
      viewState: {
        schema: ViewStateSchema,
        initial: { activePage: "home", zoom: 1 },
        description: "Controls active page and zoom level.",
      },
    });
    const staticSession = await createViewerSession({
      viewer: staticViewer,
      bundleCid: CID_A,
      storage: {
        open: () => Promise.resolve(bundleA),
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
      },
    });
    expect(staticSession.viewState).toEqual({ activePage: "home", zoom: 1 });
    expect(staticSession.state().meta.viewStateSeq).toBe(0);
    await staticSession.close();

    // 3. Factory initial viewState + setViewState + loadBundle reset
    const reports: ViewerSessionReport[] = [];
    const factoryViewer = defineViewer({
      name: "factory-viewstate-viewer",
      version: "1.0.0",
      model: DocModel,
      codecs: [makeWritableCodec()],
      viewState: {
        schema: ViewStateSchema,
        initial: (model, bundle) => ({
          activePage: `${model.title}:${bundle.cid.slice(-4)}`,
          zoom: model.count,
        }),
      },
    });
    const factorySession = await createViewerSession({
      viewer: factoryViewer,
      bundleCid: CID_A,
      readOnly: true,
      storage: {
        open: (cid) => Promise.resolve(cid === CID_A ? bundleA : bundleB),
        save: () => Promise.resolve(CID_A),
        submit: () => Promise.resolve(),
        reportOpenSession: (r) => {
          reports.push(r);
          return Promise.resolve();
        },
      },
    });

    expect(factorySession.viewState).toEqual({
      activePage: `Alpha:${CID_A.slice(-4)}`,
      zoom: 1,
    });
    expect(factorySession.state().meta.viewStateSeq).toBe(0);
    expect(factorySession.revision).toBe(0);
    expect(factorySession.dirty).toBe(false);

    const observed: ViewerSessionState<Doc>[] = [];
    factorySession.subscribe((next) => observed.push(next));

    const updated = factorySession.setViewState({
      activePage: "details",
      zoom: 1.5,
    });
    expect(updated.meta.viewState).toEqual({
      activePage: "details",
      zoom: 1.5,
    });
    expect(updated.meta.viewStateSeq).toBe(1);
    expect(updated.meta.revision).toBe(0);
    expect(updated.meta.dirty).toBe(false);
    expect(updated.meta.confirmedCid).toBe(CID_A);
    expect(factorySession.viewState).toEqual({
      activePage: "details",
      zoom: 1.5,
    });
    expect(observed).toHaveLength(1);

    // Invalid viewState rejected by schema without mutating state
    expect(() =>
      factorySession.setViewState({ activePage: "", zoom: -1 }),
    ).toThrow();
    expect(factorySession.state().meta.viewStateSeq).toBe(1);

    // loadBundle re-evaluates initial factory and increments viewStateSeq
    const loaded = await factorySession.loadBundle(CID_B);
    expect(loaded.meta.revision).toBe(1);
    expect(loaded.meta.viewStateSeq).toBe(2);
    expect(loaded.meta.viewState).toEqual({
      activePage: `Beta:${CID_B.slice(-4)}`,
      zoom: 2,
    });

    // Closing prohibits further setViewState
    await factorySession.close();
    expect(() =>
      factorySession.setViewState({ activePage: "x", zoom: 1 }),
    ).toThrow(/Viewer session is closed/);
    expect(reports.length).toBeGreaterThanOrEqual(3);
  });
});
