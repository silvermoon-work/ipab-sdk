import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { BundleType } from "@ipab/bundle";
import {
  createCardPreviewPatch,
  defineEditor,
  isOpenSavePatch,
  pathsConflict,
  supportedTypes,
  validateCardPreviewPath,
} from "../src/index.js";
import {
  cloneToolArguments,
  cloneToolResult,
  operatorEnvelope,
} from "../src/tool-data.js";

const noteType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["text"],
    properties: { text: { type: "string" } },
    additionalProperties: false,
  },
};

const noteModel = z.object({ text: z.string() }).strict();
const emptyInput = z.object({}).strict();

function makeValidEditor() {
  return defineEditor({
    name: "note-editor",
    version: "1.0.0",
    model: noteModel,
    codecs: [
      {
        type: noteType,
        load: () => ({ text: "hello" }),
        save: (model) => ({
          "data.json": new TextEncoder().encode(JSON.stringify(model)),
        }),
      },
    ],
    queries: {
      read_note: {
        description: "Read note",
        input: emptyInput,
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
          result: { content: [{ type: "text", text: "ok" }] },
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

describe("defineEditor & supportedTypes", () => {
  it("freezes a valid EditorDefinition and resolves supportedTypes", async () => {
    const editor = makeValidEditor();
    expect(Object.isFrozen(editor)).toBe(true);
    expect(editor.name).toBe("note-editor");
    expect(editor.version).toBe("1.0.0");
    expect(editor.views?.[0]?.entry).toBe("resources/mcp/editor.html");

    const types = await supportedTypes(editor);
    expect(types).toHaveLength(1);
    expect(types[0]?.type.contentType).toBe("application/json");
    expect(types[0]?.typeCid).toMatch(/^bafy/);
  });

  it("normalizes top-level and view assetRoot", () => {
    const editor = defineEditor({
      name: "asset-editor",
      version: "0.1.0",
      assetRoot: "resources/custom/",
      model: noteModel,
      codecs: [{ type: noteType, load: () => ({ text: "" }) }],
      views: [
        {
          name: "v",
          resourceUri: "ui://a/v.html",
          assetRoot: "resources/view/",
          entry: "resources/view/v.html",
        },
      ],
    });
    expect(editor.assetRoot).toBe("resources/custom");
    expect(editor.views?.[0]?.assetRoot).toBe("resources/view");
  });

  it("rejects empty name/version, missing codecs, reserved tool names, and bad views", () => {
    expect(() =>
      defineEditor({
        name: "  ",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        views: [],
      }),
    ).toThrow(/Editor name must not be empty/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        views: [],
      }),
    ).toThrow(/Editor version must not be empty/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [] as unknown as [
          { type: BundleType; load: () => { text: string } },
        ],
        views: [],
      }),
    ).toThrow(/at least one BundleCodec/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        queries: {
          derive: {
            description: "bad",
            input: emptyInput,
            execute: () => ({ content: [] }),
          },
        },
        views: [],
      }),
    ).toThrow(/reserved/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        operators: {
          submit: {
            description: "bad",
            input: emptyInput,
            apply: (m) => ({ model: m, result: { content: [] } }),
          },
        },
        views: [],
      }),
    ).toThrow(/reserved/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        queries: {
          dup: {
            description: "q",
            input: emptyInput,
            execute: () => ({ content: [] }),
          },
        },
        operators: {
          dup: {
            description: "op",
            input: emptyInput,
            apply: (m) => ({ model: m, result: { content: [] } }),
          },
        },
        views: [],
      }),
    ).toThrow(/collides/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        queries: {
          q: {
            description: "q",
            input: emptyInput,
            viewUri: "ui://missing/view.html",
            execute: () => ({ content: [] }),
          },
        },
        views: [],
      }),
    ).toThrow(/undeclared view/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        views: [
          {
            name: "a",
            resourceUri: "ui://dup/v.html",
            entry: "resources/mcp/a.html",
          },
          {
            name: "b",
            resourceUri: "ui://dup/v.html",
            entry: "resources/mcp/b.html",
          },
        ],
      }),
    ).toThrow(/Duplicate editor view resourceUri/);
  });

  it("identifies OpenSavePatch and re-exports preview helpers", () => {
    expect(isOpenSavePatch({ files: { "a.txt": new Uint8Array([1]) } })).toBe(
      true,
    );
    expect(
      isOpenSavePatch({
        files: { "a.txt": new Uint8Array([1]) },
        previewPath: "a.txt",
      }),
    ).toBe(true);
    expect(isOpenSavePatch({ "a.txt": new Uint8Array([1]) })).toBe(false);
    expect(isOpenSavePatch({ files: "not-object" })).toBe(false);
    expect(isOpenSavePatch({ files: {}, extra: true })).toBe(false);
    expect(isOpenSavePatch({ files: {}, previewPath: 123 })).toBe(false);
    expect(isOpenSavePatch({ files: { "a.txt": "bad" } })).toBe(false);
    expect(isOpenSavePatch(null)).toBe(false);
    expect(typeof createCardPreviewPatch).toBe("function");
    expect(typeof pathsConflict).toBe("function");
    expect(typeof validateCardPreviewPath).toBe("function");
  });

  it("rejects view name/entry/assetRoot and empty query/operator names", () => {
    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        views: [
          {
            name: "v",
            resourceUri: "http://a/v.html" as `ui://${string}`,
            entry: "v.html",
          },
        ],
      }),
    ).toThrow(/must start with "ui:\/\/"/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        views: [{ name: "v", resourceUri: "ui://a b/v.html", entry: "v.html" }],
      }),
    ).toThrow(/must not contain whitespace/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        views: [{ name: "v", resourceUri: "ui:///v.html", entry: "v.html" }],
      }),
    ).toThrow(/non-empty host\/path/);
    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        views: [{ name: " ", resourceUri: "ui://a/v.html", entry: "v.html" }],
      }),
    ).toThrow(/view name must not be empty/i);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        views: [{ name: "v", resourceUri: "ui://a/v.html", entry: "  " }],
      }),
    ).toThrow(/entry must not be empty/i);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        views: [
          { name: "dup", resourceUri: "ui://a/1.html", entry: "1.html" },
          { name: "dup", resourceUri: "ui://a/2.html", entry: "2.html" },
        ],
      }),
    ).toThrow(/Duplicate editor view name/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        assetRoot: "resources/ui",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        views: [
          {
            name: "v",
            resourceUri: "ui://a/v.html",
            entry: "resources/other/v.html",
          },
        ],
      }),
    ).toThrow(/must be inside assetRoot/);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        queries: {
          " ": {
            description: "bad",
            input: emptyInput,
            execute: () => ({ content: [] }),
          },
        },
        views: [],
      }),
    ).toThrow(/query name must not be empty/i);

    expect(() =>
      defineEditor({
        name: "e",
        version: "1.0.0",
        model: noteModel,
        codecs: [{ type: noteType, load: () => ({ text: "" }) }],
        operators: {
          " ": {
            description: "bad",
            input: emptyInput,
            apply: (m) => ({ model: m, result: { content: [] } }),
          },
        },
        views: [],
      }),
    ).toThrow(/operator name must not be empty/i);
  });

  it("validates tool-data arguments, results, and operator envelopes", () => {
    expect(() => cloneToolArguments("not-object")).toThrow(/plain JSON object/);
    expect(() => cloneToolArguments({ n: Number.NaN })).toThrow(
      /acyclic plain JSON/,
    );
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(() => cloneToolArguments(cyclic)).toThrow(/acyclic plain JSON/);

    const withSym: Record<PropertyKey, unknown> = { a: 1 };
    withSym[Symbol("s")] = 2;
    expect(() => cloneToolArguments(withSym)).toThrow(/symbol keys/);

    const sparse: unknown[] = [];
    sparse[2] = "x";
    expect(() => cloneToolArguments({ arr: sparse })).toThrow(
      /dense JSON arrays/,
    );

    const withGetter = Object.defineProperty({}, "g", {
      enumerable: true,
      get: () => 1,
    });
    expect(() => cloneToolArguments(withGetter)).toThrow(
      /enumerable data properties/,
    );

    expect(() => cloneToolArguments({ big: "a".repeat(800_000) })).toThrow(
      /exceeds 768 KiB/,
    );

    expect(() => cloneToolResult("bad")).toThrow(/plain JSON object/);
    expect(() => cloneToolResult({})).toThrow(/explicit content array/);
    expect(() => cloneToolResult({ content: [{ type: "invalid" }] })).toThrow(
      /CallToolResult schema/,
    );
    expect(() =>
      cloneToolResult({
        content: [{ type: "text", text: "ok" }],
        _meta: { "io.ipab/session-call": true },
      }),
    ).toThrow(/reserved session routing metadata/);

    expect(() => operatorEnvelope("bad")).toThrow(/Operator must return/);
    const getterEnv = Object.defineProperty({}, "model", {
      enumerable: true,
      get: () => ({}),
    });
    expect(() => operatorEnvelope(getterEnv)).toThrow(/data properties/);
    expect(operatorEnvelope({ model: { text: "a" } })).toEqual({
      model: { text: "a" },
    });
  });
});
