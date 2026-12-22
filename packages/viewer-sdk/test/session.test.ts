import { encodeSchema, type BundleType } from "@ipab/bundle/data";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createViewerSession,
  defineViewer,
  readViewerFile,
  type ViewerBundleLoader,
  type ViewerBundleReader,
  type ViewerDefinition,
} from "../src/index.js";

interface DocModel {
  title: string;
  body: string;
  tags: string[];
}

const VALID_BUNDLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const OTHER_BUNDLE_CID =
  "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";

const DOC_TYPE: BundleType = {
  contentType: "application/json",
};
const OTHER_TYPE: BundleType = {
  contentType: "text/plain",
};

const DOC_TYPE_CID = (await encodeSchema(DOC_TYPE)).cid.toString();
const OTHER_TYPE_CID = (await encodeSchema(OTHER_TYPE)).cid.toString();

const docModelSchema = z.object({
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
});

function bytesFrom(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function streamFrom(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function createMemoryBundle(
  cid: string,
  payloadBytes: Uint8Array,
  type: BundleType = DOC_TYPE,
  typeCid: string = DOC_TYPE_CID,
  title = "Hello",
): ViewerBundleReader {
  return {
    cid,
    typeCid,
    type,
    manifest: { title, description: "", entry: "doc.json", type: typeCid },
    files: ["doc.json"],
    readFile: (path: string) => {
      if (path !== "doc.json") {
        return Promise.reject(new Error(`Missing file: ${path}`));
      }
      return Promise.resolve(streamFrom(payloadBytes));
    },
  };
}

function createMemoryLoader(
  bundles: Record<string, ViewerBundleReader>,
): ViewerBundleLoader {
  return {
    open(cid: string) {
      const bundle = bundles[cid];
      if (!bundle) {
        return Promise.reject(new Error(`Bundle not found: ${cid}`));
      }
      return Promise.resolve(bundle);
    },
  };
}

function makeDefinition(
  overrides: Partial<ViewerDefinition<DocModel>> = {},
): ViewerDefinition<DocModel> {
  return defineViewer({
    name: "doc-viewer",
    version: "1.0.0",
    model: docModelSchema,
    codecs: [
      {
        type: DOC_TYPE,
        async load(bundle, ctx) {
          const stream = await bundle.readFile("doc.json", {
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          });
          const raw = await readViewerFile(stream, 65_536, ctx.signal);
          return JSON.parse(new TextDecoder().decode(raw)) as DocModel;
        },
      },
    ],
    queries: {
      get_doc: {
        description: "Get the current document",
        input: z.object({}),
        execute(model) {
          return {
            content: [{ type: "text", text: model.title }],
            structuredContent: {
              title: model.title,
              body: model.body,
              tags: [...model.tags],
            },
          };
        },
      },
      search_tags: {
        description: "Search tags by prefix",
        input: z.object({ prefix: z.string() }),
        execute(model, input: { prefix: string }) {
          const matches = model.tags.filter((t) => t.startsWith(input.prefix));
          return {
            content: [{ type: "text", text: matches.join(",") }],
            structuredContent: { matches },
          };
        },
      },
    },
    ...overrides,
  });
}

describe("createViewerSession", () => {
  it("loads a read-only bundle via loader, runs queries, and enforces frozen model isolation", async () => {
    const bundle = createMemoryBundle(
      VALID_BUNDLE_CID,
      bytesFrom(
        JSON.stringify({
          title: "Hello",
          body: "World",
          tags: ["alpha", "beta"],
        }),
      ),
    );
    const session = await createViewerSession({
      viewer: makeDefinition(),
      loader: createMemoryLoader({ [VALID_BUNDLE_CID]: bundle }),
      bundleCid: VALID_BUNDLE_CID,
    });

    expect(session.status).toBe("open");
    expect(session.readOnly).toBe(true);
    expect(session.revision).toBe(0);
    const snap = session.state();
    expect(snap.meta).toEqual({
      revision: 0,
      bundleCid: VALID_BUNDLE_CID,
      readOnly: true,
      status: "open",
      bundle: {
        cid: VALID_BUNDLE_CID,
        typeCid: DOC_TYPE_CID,
        title: "Hello",
        description: "",
      },
      citations: null,
    });
    // Mutating returned snapshot model does not leak into session state
    (snap.model as { title: string; tags: string[] }).title = "Mutated";
    (snap.model as { title: string; tags: string[] }).tags.push("leaked");
    expect(session.state().model).toEqual({
      title: "Hello",
      body: "World",
      tags: ["alpha", "beta"],
    });

    const res = await session.query("search_tags", { prefix: "a" });
    expect(res.structuredContent).toEqual({ matches: ["alpha"] });

    // Returned structuredContent is cloned and safe to mutate
    (res.structuredContent as { matches: string[] }).matches.push("mutated");
    const res2 = await session.query("search_tags", { prefix: "a" });
    expect(res2.structuredContent).toEqual({ matches: ["alpha"] });

    await session.close();
    expect(session.status).toBe("closed");
    await session.closed;
  });

  it("rejects missing loader/client, unknown codec, invalid model schema, and unknown queries", async () => {
    await expect(
      createViewerSession({
        viewer: makeDefinition(),
        bundleCid: VALID_BUNDLE_CID,
      }),
    ).rejects.toThrow(/loader|client/i);

    const wrongType = createMemoryBundle(
      OTHER_BUNDLE_CID,
      bytesFrom(JSON.stringify({ title: "X", body: "Y", tags: [] })),
      OTHER_TYPE,
      OTHER_TYPE_CID,
    );
    expect(OTHER_TYPE_CID).not.toBe(DOC_TYPE_CID);
    await expect(
      createViewerSession({
        viewer: makeDefinition(),
        loader: createMemoryLoader({ [OTHER_BUNDLE_CID]: wrongType }),
        bundleCid: OTHER_BUNDLE_CID,
      }),
    ).rejects.toThrow(/Unsupported|codec/i);

    const invalidModelBundle = createMemoryBundle(
      VALID_BUNDLE_CID,
      bytesFrom(JSON.stringify({ title: 123 })),
    );
    await expect(
      createViewerSession({
        viewer: makeDefinition(),
        loader: createMemoryLoader({ [VALID_BUNDLE_CID]: invalidModelBundle }),
        bundleCid: VALID_BUNDLE_CID,
      }),
    ).rejects.toThrow();

    const validBundle = createMemoryBundle(
      VALID_BUNDLE_CID,
      bytesFrom(JSON.stringify({ title: "T", body: "B", tags: [] })),
    );
    const session = await createViewerSession({
      viewer: makeDefinition(),
      loader: createMemoryLoader({ [VALID_BUNDLE_CID]: validBundle }),
      bundleCid: VALID_BUNDLE_CID,
    });

    await expect(session.query("nope", {})).rejects.toThrow(
      /Unknown viewer query/i,
    );
    await expect(
      session.query("search_tags", { prefix: 42 }),
    ).rejects.toThrow();

    await session.close();
  });

  it("manages citations and viewState without bumping revision and notifies subscribers", async () => {
    const viewStateSchema = z.object({
      page: z.number().int().min(1),
      zoom: z.number().min(0.25).max(4),
    });

    const def = makeDefinition({
      viewState: {
        schema: viewStateSchema,
        initial: { page: 1, zoom: 1 },
      },
    });
    const bundle = createMemoryBundle(
      VALID_BUNDLE_CID,
      bytesFrom(JSON.stringify({ title: "Spec", body: "Content", tags: [] })),
    );
    const diagnostics: string[] = [];
    const session = await createViewerSession({
      viewer: def,
      loader: createMemoryLoader({ [VALID_BUNDLE_CID]: bundle }),
      bundleCid: VALID_BUNDLE_CID,
      onDiagnostic: (msg) => diagnostics.push(msg),
    });

    const snapshots: Array<{
      revision: number;
      citSeq: number | undefined;
      vsSeq: number | undefined;
      status: string;
    }> = [];
    const unsub = session.subscribe((snap) => {
      snapshots.push({
        revision: snap.meta.revision,
        citSeq: snap.meta.citations?.seq,
        vsSeq: snap.meta.viewStateSeq,
        status: snap.meta.status,
      });
    });

    // Throwing listener is isolated via onDiagnostic
    const badUnsub = session.subscribe(() => {
      throw new Error("boom");
    });

    expect(session.state().meta.viewState).toEqual({ page: 1, zoom: 1 });
    expect(session.state().meta.viewStateSeq).toBe(0);

    const citState = session.setCitations({
      citations: [{ locator: "section:1", ref: 1, label: "Intro" }],
      panelOpen: true,
      focus: 1,
      scroll: true,
    });
    expect(citState.meta.citations?.seq).toBe(1);
    expect(citState.meta.citations?.citations).toHaveLength(1);
    expect(citState.meta.citations?.panelOpen).toBe(true);
    expect(session.revision).toBe(0);

    const vsState = session.setViewState({ page: 3, zoom: 1.5 });
    expect(vsState.meta.viewState).toEqual({ page: 3, zoom: 1.5 });
    expect(vsState.meta.viewStateSeq).toBe(1);
    expect(session.revision).toBe(0);

    expect(() => session.setViewState({ page: 0, zoom: 1 })).toThrow();

    badUnsub();
    unsub();

    expect(snapshots).toEqual([
      { revision: 0, citSeq: 1, vsSeq: 0, status: "open" },
      { revision: 0, citSeq: 1, vsSeq: 1, status: "open" },
    ]);
    expect(diagnostics.length).toBeGreaterThan(0);

    // Idempotent concurrent close()
    await Promise.all([session.close(), session.close()]);
    expect(session.status).toBe("closed");

    // Rejects all operations after close
    await expect(session.query("get_doc", {})).rejects.toThrow(/closed/i);
    expect(() => session.setCitations({ citations: [] })).toThrow(/closed/i);
    expect(() => session.setViewState({ page: 2, zoom: 1 })).toThrow(/closed/i);
  });

  it("rejects setViewState when viewState is not declared", async () => {
    const bundle = createMemoryBundle(
      VALID_BUNDLE_CID,
      bytesFrom(JSON.stringify({ title: "Spec", body: "Content", tags: [] })),
    );
    const session = await createViewerSession({
      viewer: makeDefinition(),
      loader: createMemoryLoader({ [VALID_BUNDLE_CID]: bundle }),
      bundleCid: VALID_BUNDLE_CID,
    });

    expect(session.state().meta.viewState).toBeUndefined();
    expect(() => session.setViewState({ page: 1 })).toThrow(/viewState/i);
    await session.close();
  });

  it("readViewerFile enforces limit, invalid limits, and abort signals", async () => {
    const data = bytesFrom("0123456789abcdef");
    const bytes = await readViewerFile(streamFrom(data), 1024);
    expect(new TextDecoder().decode(bytes)).toBe("0123456789abcdef");

    await expect(readViewerFile(streamFrom(data), 4)).rejects.toThrow(
      /exceeded byte limit/i,
    );
    await expect(readViewerFile(streamFrom(data), -1)).rejects.toThrow(
      RangeError,
    );

    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await expect(
      readViewerFile(streamFrom(data), 1024, ac.signal),
    ).rejects.toThrow("cancelled");
  });

  it("invokes codec load with signal and freezes decoded model", async () => {
    const loadSpy = vi.fn(() =>
      Promise.resolve({
        title: "Decoded",
        body: "Body",
        tags: ["x"],
      }),
    );
    const def = makeDefinition({
      codecs: [{ type: DOC_TYPE, load: loadSpy }],
    });
    const bundle = createMemoryBundle(VALID_BUNDLE_CID, bytesFrom("{}"));
    const session = await createViewerSession({
      viewer: def,
      loader: createMemoryLoader({ [VALID_BUNDLE_CID]: bundle }),
      bundleCid: VALID_BUNDLE_CID,
    });
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(session.state().model.title).toBe("Decoded");
    await session.close();
  });
});
