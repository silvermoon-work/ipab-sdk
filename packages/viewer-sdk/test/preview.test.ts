import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { BundleType } from "@ipab/bundle/data";
import {
  defineViewer,
  isViewerSavePatch,
  type ViewerCodec,
} from "../src/declarations.js";
import {
  createCardPreviewPatch,
  pathsConflict,
  validateCardPreviewPath,
} from "../src/preview.js";
import {
  cloneToolArguments,
  cloneToolResult,
  operatorEnvelope,
} from "../src/tool-data.js";

// Minimal valid 1x1 PNG header + bytes for detectSafeThumbnailMime
const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02,
  0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
]);

const SimpleModel = z.object({ v: z.number() }).strict();
const jsonType: BundleType = { contentType: "application/json" };
const dummyCodec: ViewerCodec<{ v: number }> = {
  type: jsonType,
  load: () => ({ v: 1 }),
};

describe("preview helpers", { tags: ["unit"] }, () => {
  it("handles thumbnail metadata, PNG bytes, layout, null dimensions, and empty preview", () => {
    const patchWithThumb = createCardPreviewPatch({
      previewPath: "preview.yaml",
      preview: {
        title: "Card\u2028Title",
        description: "Desc",
        layout: "large",
        thumbnail: {
          path: "assets/thumb.png",
          alt: "Thumb alt",
          width: 320,
          height: 180,
        },
      },
      thumbnailBytes: VALID_PNG,
    });
    const yaml = new TextDecoder().decode(patchWithThumb["preview.yaml"]);
    expect(yaml).toContain("\\u2028");
    expect(yaml).toContain("layout: large");
    expect(yaml).toContain('path: "assets/thumb.png"');
    expect(yaml).toContain('alt: "Thumb alt"');
    expect(yaml).toContain("width: 320");
    expect(yaml).toContain("height: 180");
    expect(patchWithThumb["assets/thumb.png"]).toEqual(VALID_PNG);

    // Null width/height normalization
    const patchNullDims = createCardPreviewPatch({
      previewPath: "preview.yaml",
      preview: {
        thumbnail: {
          path: "assets/thumb.png",
          alt: "",
          width: null,
          height: null,
        },
      },
    });
    const yamlNullDims = new TextDecoder().decode(
      patchNullDims["preview.yaml"],
    );
    expect(yamlNullDims).toContain('path: "assets/thumb.png"');
    expect(yamlNullDims).not.toContain("width:");

    // Empty preview renders "{}\n"
    const emptyPatch = createCardPreviewPatch({
      previewPath: "preview.yaml",
      preview: {},
    });
    expect(new TextDecoder().decode(emptyPatch["preview.yaml"])).toBe("{}\n");
  });

  it("rejects invalid preview inputs, conflicting paths, and bad thumbnailBytes", () => {
    expect(() => createCardPreviewPatch(null as unknown as never)).toThrow(
      /plain object/,
    );
    expect(() =>
      validateCardPreviewPath("custom.yaml", ["custom.yaml"]),
    ).toThrow(/conflicts/);
    expect(pathsConflict("dir", "DIR/sub")).toBe(true);

    expect(() =>
      createCardPreviewPatch({
        previewPath: "assets/thumb.png",
        preview: {
          thumbnail: {
            path: "assets/thumb.png",
            alt: "",
            width: null,
            height: null,
          },
        },
      }),
    ).toThrow(/conflicts with previewPath/);

    expect(() =>
      createCardPreviewPatch({
        previewPath: "preview.yaml",
        preview: { title: "No thumb" },
        thumbnailBytes: VALID_PNG,
      }),
    ).toThrow(/requires "preview.thumbnail"/);

    expect(() =>
      createCardPreviewPatch({
        previewPath: "preview.yaml",
        preview: {
          thumbnail: {
            path: "assets/thumb.png",
            alt: "",
            width: null,
            height: null,
          },
        },
        thumbnailBytes: "not-bytes" as unknown as Uint8Array,
      }),
    ).toThrow(/must be a Uint8Array/);

    expect(() =>
      createCardPreviewPatch({
        previewPath: "preview.yaml",
        preview: {
          thumbnail: {
            path: "assets/thumb.png",
            alt: "",
            width: null,
            height: null,
          },
        },
        thumbnailBytes: new Uint8Array(0),
      }),
    ).toThrow(/cannot be empty/);

    expect(() =>
      createCardPreviewPatch({
        previewPath: "preview.yaml",
        preview: {
          thumbnail: {
            path: "assets/thumb.png",
            alt: "",
            width: null,
            height: null,
          },
        },
        thumbnailBytes: new Uint8Array(600_000),
      }),
    ).toThrow(/exceeds maximum size/);
  });
});

describe("tool-data edge cases", { tags: ["unit"] }, () => {
  it("rejects cycles, symbols, sparse arrays, getters, non-finite numbers, and UTF-8 overflow", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(() => cloneToolArguments(cyclic)).toThrow(/acyclic plain JSON/);

    const withSym: Record<string | symbol, unknown> = { a: 1 };
    withSym[Symbol("x")] = 2;
    expect(() => cloneToolArguments(withSym)).toThrow(/symbol keys/);

    const sparse: unknown[] = [];
    sparse[2] = "x";
    expect(() => cloneToolArguments({ arr: sparse })).toThrow(/dense JSON/);

    const withGetter = {};
    Object.defineProperty(withGetter, "x", {
      enumerable: true,
      get: () => 1,
    });
    expect(() => cloneToolArguments(withGetter)).toThrow(
      /enumerable data properties/,
    );

    expect(() => cloneToolArguments({ n: Number.NaN })).toThrow(
      /acyclic plain JSON/,
    );

    // Multi-byte UTF-8 string under char limit but over 768 KiB UTF-8 byte limit
    expect(() => cloneToolArguments({ s: "中".repeat(300_000) })).toThrow(
      /exceeds 768 KiB/,
    );
  });

  it("validates CallToolResult and operatorEnvelope strictly", () => {
    expect(() => cloneToolResult("bad")).toThrow(/plain JSON object/);
    expect(() => cloneToolResult({})).toThrow(/explicit content array/);
    expect(() =>
      cloneToolResult({ content: [{ type: "unknown-kind" }] }),
    ).toThrow(/CallToolResult schema/);
    expect(() =>
      cloneToolResult({
        content: [{ type: "text", text: "ok" }],
        _meta: { "io.ipab/session-view": true },
      }),
    ).toThrow(/reserved session routing metadata/);

    const badEnv = {};
    Object.defineProperty(badEnv, "model", { enumerable: true, get: () => 1 });
    expect(() => operatorEnvelope(badEnv)).toThrow(/data properties/);
    expect(() => operatorEnvelope({})).toThrow(/data properties/);
  });
});

describe("declarations edge cases", { tags: ["unit"] }, () => {
  it("validates isViewerSavePatch edge cases", () => {
    expect(isViewerSavePatch(null)).toBe(false);
    expect(isViewerSavePatch({ files: null })).toBe(false);
    expect(isViewerSavePatch({ files: {}, previewPath: 123 })).toBe(false);
    expect(isViewerSavePatch({ files: {}, previewPath: undefined })).toBe(true);
  });

  it("validates views, queries, operators, and codecs in defineViewer", () => {
    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: SimpleModel,
        codecs: [] as unknown as [ViewerCodec<{ v: number }>],
      }),
    ).toThrow(/at least one codec/);

    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: SimpleModel,
        codecs: [dummyCodec],
        views: [
          {
            resourceUri: "ui://v/main",
            name: " ",
            entry: "resources/mcp/view.html",
          },
        ],
      }),
    ).toThrow(/view name must not be empty/);

    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: SimpleModel,
        codecs: [dummyCodec],
        views: [
          {
            resourceUri: "ui://v/main",
            name: "Main",
            entry: " ",
          },
        ],
      }),
    ).toThrow(/entry must not be empty/);

    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: SimpleModel,
        codecs: [dummyCodec],
        views: [
          {
            resourceUri: "http://bad" as `ui://${string}`,
            name: "Main",
            entry: "resources/mcp/view.html",
          },
        ],
      }),
    ).toThrow(/must start with "ui:\/\/"/);

    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: SimpleModel,
        codecs: [dummyCodec],
        views: [
          {
            resourceUri: "ui://bad space",
            name: "Main",
            entry: "resources/mcp/view.html",
          },
        ],
      }),
    ).toThrow(/must not contain whitespace/);

    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: SimpleModel,
        codecs: [dummyCodec],
        views: [
          {
            resourceUri: "ui:///leading-slash",
            name: "Main",
            entry: "resources/mcp/view.html",
          },
        ],
      }),
    ).toThrow(/non-empty host\/path/);

    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: SimpleModel,
        codecs: [dummyCodec],
        views: [
          {
            resourceUri: "ui://v/a",
            name: "Dup",
            entry: "resources/mcp/a.html",
          },
          {
            resourceUri: "ui://v/b",
            name: "Dup",
            entry: "resources/mcp/b.html",
          },
        ],
      }),
    ).toThrow(/Duplicate viewer view name/);

    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: SimpleModel,
        codecs: [dummyCodec],
        views: [
          {
            resourceUri: "ui://v/a",
            name: "A",
            entry: "resources/mcp/a.html",
          },
          {
            resourceUri: "ui://v/a",
            name: "B",
            entry: "resources/mcp/b.html",
          },
        ],
      }),
    ).toThrow(/Duplicate viewer view resourceUri/);

    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: SimpleModel,
        codecs: [dummyCodec],
        queries: {
          " ": {
            description: "empty",
            input: z.object({}).strict(),
            execute: () => ({ content: [] }),
          },
        },
      }),
    ).toThrow(/query name must not be empty/);

    expect(() =>
      defineViewer({
        name: "v",
        version: "1.0.0",
        model: SimpleModel,
        codecs: [dummyCodec],
        operators: {
          " ": {
            description: "empty",
            input: z.object({}).strict(),
            apply: (prev) => ({ model: prev }),
          },
        },
      }),
    ).toThrow(/operator name must not be empty/);

    // Valid view-level assetRoot & description
    const valid = defineViewer({
      name: "v",
      version: "1.0.0",
      assetRoot: "resources/mcp",
      model: SimpleModel,
      codecs: [dummyCodec],
      views: [
        {
          resourceUri: "ui://v/main",
          name: "Main",
          description: "Main view",
          assetRoot: "resources/custom",
          entry: "resources/custom/view.html",
        },
      ],
    });
    expect(valid.assetRoot).toBe("resources/mcp");
    expect(valid.views?.[0]?.assetRoot).toBe("resources/custom");
  });
});
