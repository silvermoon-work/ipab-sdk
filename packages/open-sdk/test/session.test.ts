import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { encodeSchema, type BundleType } from "@ipab/bundle/data";
import {
  createOpenSession,
  defineEditor,
  type OpenBundleReader,
  type OpenDeriveHandler,
  type OpenStorage,
  type OpenSubmitHandler,
} from "../src/index.js";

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
const DERIVED_CID_1 =
  "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";
const DERIVED_CID_2 =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const HEAD_CID = "bafyreigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

const noteModel = z.object({ text: z.string().min(1) }).strict();
const emptyInput = z.object({}).strict();

function streamFrom(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function makeEditor(withSave = true) {
  return defineEditor({
    name: "note-editor",
    version: "1.0.0",
    model: noteModel,
    codecs: [
      {
        type: noteType,
        async load(bundle) {
          const stream = await bundle.readFile(bundle.manifest.entry);
          const reader = stream.getReader();
          const chunks: Uint8Array[] = [];
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
          }
          const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const c of chunks) {
            merged.set(c, offset);
            offset += c.byteLength;
          }
          return JSON.parse(new TextDecoder().decode(merged)) as {
            text: string;
          };
        },
        ...(withSave
          ? {
              save: (model: { text: string }) => ({
                "data.json": new TextEncoder().encode(JSON.stringify(model)),
              }),
            }
          : {}),
      },
    ],
    queries: {
      read_note: {
        description: "Read note",
        input: emptyInput,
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
    views: [],
  });
}

function createFixture() {
  const bundles = new Map<string, Record<string, Uint8Array>>();
  bundles.set(INITIAL_CID, {
    "data.json": new TextEncoder().encode(JSON.stringify({ text: "init" })),
  });

  const openBundle = (cid: string): Promise<OpenBundleReader> => {
    const files = bundles.get(cid);
    if (!files) {
      return Promise.reject(new Error(`Missing bundle ${cid}`));
    }
    const reader: OpenBundleReader = {
      cid,
      typeCid: NOTE_TYPE_CID,
      type: noteType,
      manifest: {
        title: "Note",
        description: "Test note",
        type: NOTE_TYPE_CID,
        entry: "data.json",
      },
      files: Object.keys(files),
      readFile: (path) => {
        const bytes = files[path];
        if (!bytes) {
          return Promise.reject(new Error(`Missing file ${path}`));
        }
        return Promise.resolve(streamFrom(bytes));
      },
    };
    return Promise.resolve(reader);
  };

  const storage: OpenStorage = { openBundle };

  let deriveCount = 0;
  const derive: OpenDeriveHandler = vi.fn<OpenDeriveHandler>(({ patch }) => {
    deriveCount += 1;
    const nextCid = deriveCount === 1 ? DERIVED_CID_1 : DERIVED_CID_2;
    const nextFiles: Record<string, Uint8Array> = {
      ...(bundles.get(INITIAL_CID) ?? {}),
    };
    for (const [k, v] of Object.entries(patch.files)) {
      nextFiles[k] = v;
    }
    bundles.set(nextCid, nextFiles);
    return Promise.resolve({ bundleCid: nextCid });
  });

  let boundCid = INITIAL_CID;
  const submit: OpenSubmitHandler = vi.fn<OpenSubmitHandler>(
    ({ baseCid, bundleCid }) => {
      if (boundCid !== baseCid) {
        return Promise.resolve({
          status: "conflict" as const,
          baseCid,
          bundleCid,
          headCid: HEAD_CID,
          path: "notes/doc",
          reason: "CAS conflict",
        });
      }
      boundCid = bundleCid;
      return Promise.resolve({
        status: "submitted" as const,
        bundleCid,
        headCid: HEAD_CID,
        path: "notes/doc",
      });
    },
  );

  return {
    storage,
    derive,
    submit,
    initialCid: INITIAL_CID,
    setBoundCid: (cid: string) => {
      boundCid = cid;
    },
  };
}

describe("createOpenSession", () => {
  it("loads, queries, applies edits, derives, submits with CAS, and closes", async () => {
    const { storage, derive, submit, initialCid } = createFixture();
    const editor = makeEditor(true);
    const session = await createOpenSession({
      editor,
      bundleCid: initialCid,
      storage,
      derive,
      submit,
    });

    const listener = vi.fn();
    const unsubscribe = session.subscribe(listener);

    expect(session.state.model).toEqual({ text: "init" });
    expect(session.meta.dirty).toBe(false);
    expect(session.meta.canDerive).toBe(true);
    expect(session.meta.canSubmit).toBe(true);

    const unchangedDerive = await session.derive();
    expect(unchangedDerive.status).toBe("unchanged");
    const unchangedSubmit = await session.submit();
    expect(unchangedSubmit.status).toBe("unchanged");

    const q = await session.query("read_note", {});
    expect(q.content).toEqual([{ type: "text", text: "init" }]);

    await expect(session.apply("set_text", { text: "" })).rejects.toThrow();
    expect(session.state.model).toEqual({ text: "init" });
    expect(session.meta.dirty).toBe(false);

    await session.apply("set_text", { text: "edited" });
    expect(session.state.model).toEqual({ text: "edited" });
    expect(session.meta.dirty).toBe(true);
    expect(session.meta.revision).toBe(1);
    expect(listener).toHaveBeenCalled();

    await expect(
      session.apply("set_text", { text: "stale" }, { expectedRevision: 0 }),
    ).rejects.toThrow(/revision/i);

    const derived = await session.derive();
    expect(derived.status).toBe("derived");
    expect(derived.bundleCid).toBe(DERIVED_CID_1);
    expect(session.meta.derivedCid).toBe(DERIVED_CID_1);

    const derivedAgain = await session.derive();
    expect(derivedAgain.status).toBe("unchanged");
    expect(derivedAgain.bundleCid).toBe(DERIVED_CID_1);

    const submitted = await session.submit();
    expect(submitted.status).toBe("submitted");
    expect(session.meta.dirty).toBe(false);
    expect(session.meta.baseCid).toBe(DERIVED_CID_1);

    unsubscribe();
    const closed = await session.close();
    expect(closed.status).toBe("closed");
    expect(session.meta.status).toBe("closed");
    await expect(session.query("read_note", {})).rejects.toThrow(/closed/i);
  });

  it("requires derive before submit and preserves dirty state on CAS conflict", async () => {
    const { storage, derive, submit, initialCid, setBoundCid } =
      createFixture();
    const session = await createOpenSession({
      editor: makeEditor(true),
      bundleCid: initialCid,
      storage,
      derive,
      submit,
    });

    await session.apply("set_text", { text: "local" });
    await expect(session.submit()).rejects.toThrow(
      /call derive\(\) before submit\(\)/,
    );

    await session.derive();
    setBoundCid(DERIVED_CID_2);

    const outcome = await session.submit();
    expect(outcome.status).toBe("conflict");
    expect(session.meta.dirty).toBe(true);
    expect(session.meta.derivedCid).not.toBeNull();

    const aborted = await session.abort();
    expect(aborted.status).toBe("aborted");
  });

  it("enforces readOnly mode and missing codec.save", async () => {
    const { storage, derive, submit, initialCid } = createFixture();
    const readOnlySession = await createOpenSession({
      editor: makeEditor(true),
      bundleCid: initialCid,
      storage,
      derive,
      submit,
      readOnly: true,
    });

    expect(readOnlySession.meta.readOnly).toBe(true);
    expect(readOnlySession.meta.canDerive).toBe(false);
    expect(readOnlySession.meta.canSubmit).toBe(false);
    await expect(
      readOnlySession.apply("set_text", { text: "x" }),
    ).rejects.toThrow(/read-only/i);
    await expect(readOnlySession.derive()).rejects.toThrow(/derive|read-only/i);
    await expect(readOnlySession.submit()).rejects.toThrow(/submit|read-only/i);

    const noSaveSession = await createOpenSession({
      editor: makeEditor(false),
      bundleCid: initialCid,
      storage,
      derive,
      submit,
    });
    expect(noSaveSession.meta.canDerive).toBe(false);
    expect(noSaveSession.meta.canSubmit).toBe(false);
  });

  it("handles unchanged derive/submit, expectedBundleCid mismatch, abort signal, and subscriber isolation", async () => {
    const { storage, derive, submit, initialCid } = createFixture();
    const ac = new AbortController();
    const session = await createOpenSession({
      editor: makeEditor(true),
      bundleCid: initialCid,
      storage,
      derive,
      submit,
      signal: ac.signal,
    });

    // Unchanged derive and submit when clean
    const cleanDerive = await session.derive();
    expect(cleanDerive.status).toBe("unchanged");
    expect(cleanDerive.bundleCid).toBe(initialCid);

    const cleanSubmit = await session.submit();
    expect(cleanSubmit.status).toBe("unchanged");

    // Subscriber that throws should not break session
    const unsub = session.subscribe(() => {
      throw new Error("boom listener");
    });
    await session.apply("set_text", { text: "v2" });
    unsub();

    const d1 = await session.derive();
    expect(d1.status).toBe("derived");
    // Second derive on same revision returns unchanged
    const d2 = await session.derive();
    expect(d2.status).toBe("unchanged");
    expect(d2.bundleCid).toBe(d1.bundleCid);

    await expect(
      session.submit({ expectedBundleCid: initialCid }),
    ).rejects.toThrow(/does not match current derivedCid/);

    // External signal abort
    ac.abort();
    const outcome = await session.closed;
    expect(outcome.status).toBe("aborted");
    // Idempotent close & abort after abort
    expect((await session.close()).status).toBe("aborted");
    expect((await session.abort()).status).toBe("aborted");
  });

  it("rejects derive with invalid CID or mismatched typeCid", async () => {
    const { storage, initialCid } = createFixture();
    const badDeriveSession = await createOpenSession({
      editor: makeEditor(true),
      bundleCid: initialCid,
      storage,
      derive: () => Promise.resolve({ bundleCid: "" }),
    });
    await badDeriveSession.apply("set_text", { text: "bad" });
    await expect(badDeriveSession.derive()).rejects.toThrow(
      /must return a valid bundleCid/,
    );
    await badDeriveSession.close();
  });

  it("validates unsupported typeCid, unknown tools, expectedRevision, no-op apply, and save patch rules", async () => {
    const { storage, initialCid, derive } = createFixture();
    const otherType: BundleType = {
      contentType: "text/plain",
      schema: { type: "string" },
    };
    const mismatchEditor = defineEditor({
      name: "other",
      version: "1.0.0",
      model: z.object({ text: z.string() }),
      codecs: [{ type: otherType, load: () => ({ text: "" }) }],
      views: [],
    });
    await expect(
      createOpenSession({
        editor: mismatchEditor,
        bundleCid: initialCid,
        storage,
      }),
    ).rejects.toThrow(/Unsupported Bundle Type CID/);

    const acAborted = new AbortController();
    acAborted.abort();
    const abortedSession = await createOpenSession({
      editor: makeEditor(true),
      bundleCid: initialCid,
      storage,
      signal: acAborted.signal,
    });
    expect((await abortedSession.closed).status).toBe("aborted");
    await expect(abortedSession.query("read_note", {})).rejects.toThrow(
      /must be "open"/,
    );

    let nextSavePatch: unknown = {
      "data.json": new TextEncoder().encode('{"text":"v2"}'),
    };
    const customEditor = defineEditor({
      name: "custom",
      version: "1.0.0",
      model: z.object({ text: z.string() }),
      codecs: [
        {
          type: noteType,
          load: () => ({ text: "v1" }),
          save: () => nextSavePatch as Record<string, Uint8Array>,
        },
      ],
      queries: {
        q: {
          description: "q",
          input: z.object({}).strict(),
          execute: (m) => ({ content: [{ type: "text", text: m.text }] }),
        },
      },
      operators: {
        noop: {
          description: "noop",
          input: z.object({ text: z.string() }).strict(),
          apply: (_m, input) => ({ model: { text: input.text } }),
        },
      },
      views: [],
    });

    const session = await createOpenSession({
      editor: customEditor,
      bundleCid: initialCid,
      storage,
      derive,
    });

    await expect(session.query("missing_q", {})).rejects.toThrow(
      /Unknown query/,
    );
    await expect(session.apply("missing_op", {})).rejects.toThrow(
      /Unknown operator/,
    );
    await expect(
      session.apply("noop", { text: "v1" }, { expectedRevision: 99 }),
    ).rejects.toThrow(/Revision conflict/);

    // No-op apply (same model, no explicit result)
    const noopRes = await session.apply("noop", { text: "v1" });
    expect(noopRes.content).toBeDefined();
    expect(session.meta.revision).toBe(0);
    expect(session.meta.dirty).toBe(false);

    // Real change
    await session.apply("noop", { text: "v2" });
    expect(session.meta.revision).toBe(1);

    // Invalid patch value (non-Uint8Array)
    nextSavePatch = { "data.json": "not-bytes" };
    await expect(session.derive()).rejects.toThrow(/must be a Uint8Array/);

    // Reserved bundle path
    nextSavePatch = { ".bundle.yaml": new Uint8Array([1]) };
    await expect(session.derive()).rejects.toThrow(/reserved bundle path/);

    // previewPath missing file
    nextSavePatch = {
      files: { "data.json": new Uint8Array([1]) },
      previewPath: "preview.svg",
    };
    await expect(session.derive()).rejects.toThrow(
      /without providing that file/,
    );

    // Valid plain OpenFilePatch + valid previewPath
    nextSavePatch = {
      files: {
        "data.json": new TextEncoder().encode('{"text":"v2"}'),
        "preview.svg": new TextEncoder().encode("<svg/>"),
      },
      previewPath: "preview.svg",
    };
    const d = await session.derive();
    expect(d.status).toBe("derived");
    await session.close();
  });
});
