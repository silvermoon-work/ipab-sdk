import { encodeSchema, type BundleType } from "@ipab/bundle/data";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createViewerSession,
  defineViewer,
  readViewerFile,
  type ViewerBundleLoader,
  type ViewerBundleReader,
  type ViewerDefinition,
} from "../src/index.js";
import { createViewerMcpServer } from "../src/mcp-apps.js";

interface DocModel {
  title: string;
  body: string;
}

const VALID_BUNDLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

const DOC_TYPE: BundleType = {
  contentType: "application/json",
};
const DOC_TYPE_CID = (await encodeSchema(DOC_TYPE)).cid.toString();

function createMemoryBundle(cid: string, model: DocModel): ViewerBundleReader {
  const payload = new TextEncoder().encode(JSON.stringify(model));
  return {
    cid,
    typeCid: DOC_TYPE_CID,
    type: DOC_TYPE,
    manifest: {
      title: model.title,
      description: "",
      entry: "doc.json",
      type: DOC_TYPE_CID,
    },
    files: ["doc.json"],
    readFile: (path: string) => {
      if (path !== "doc.json") {
        return Promise.reject(new Error(`Missing: ${path}`));
      }
      return Promise.resolve(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload);
            controller.close();
          },
        }),
      );
    },
  };
}

function createMemoryLoader(
  bundles: Record<string, ViewerBundleReader>,
): ViewerBundleLoader {
  return {
    open(cid: string) {
      const b = bundles[cid];
      if (!b) return Promise.reject(new Error(`Not found: ${cid}`));
      return Promise.resolve(b);
    },
  };
}

function makeDefinition(options?: {
  withViewState?: boolean;
  withViews?: boolean;
}): ViewerDefinition<DocModel> {
  const withViewState = options?.withViewState ?? true;
  const withViews = options?.withViews ?? true;
  return defineViewer({
    name: "doc-viewer",
    version: "1.0.0",
    model: z.object({ title: z.string(), body: z.string() }),
    codecs: [
      {
        type: DOC_TYPE,
        async load(bundle, ctx) {
          const stream = await bundle.readFile("doc.json");
          const raw = await readViewerFile(stream, 65_536, ctx.signal);
          return JSON.parse(new TextDecoder().decode(raw)) as DocModel;
        },
      },
    ],
    queries: {
      get_summary: {
        description: "Return document summary",
        input: z.object({ uppercase: z.boolean().optional() }),
        execute(model, input: { uppercase?: boolean }) {
          const title = input.uppercase
            ? model.title.toUpperCase()
            : model.title;
          return {
            content: [{ type: "text", text: title }],
            structuredContent: { title, length: model.body.length },
          };
        },
      },
      failing_query: {
        description: "Always throws",
        input: z.object({}),
        execute() {
          throw new Error("query exploded");
        },
      },
    },
    ...(withViews
      ? {
          views: [
            {
              resourceUri: "ui://doc-viewer/main" as const,
              name: "Main View",
              entry: "resources/mcp/view.html",
            },
          ],
        }
      : {}),
    ...(withViewState
      ? {
          viewState: {
            schema: z.object({ page: z.number().int().min(1) }),
            initial: { page: 1 },
          },
        }
      : {}),
  });
}

describe("createViewerMcpServer", () => {
  it("exposes strictly read-only tools, citations, viewState, and UI resources without write tools", async () => {
    const def = makeDefinition();
    const session = await createViewerSession({
      viewer: def,
      loader: createMemoryLoader({
        [VALID_BUNDLE_CID]: createMemoryBundle(VALID_BUNDLE_CID, {
          title: "Architecture",
          body: "Kernel ABI 1.0",
        }),
      }),
      bundleCid: VALID_BUNDLE_CID,
    });

    const server = createViewerMcpServer(def, session, {
      readAppAsset: (entry) =>
        Promise.resolve(
          new TextEncoder().encode(
            entry === "resources/mcp/view.html"
              ? "<!doctype html><html><body>Viewer UI</body></html>"
              : "",
          ),
        ),
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "test-client", version: "1.0.0" },
      { capabilities: {} },
    );
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const listed = await client.listTools();
    const toolNames = listed.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      "failing_query",
      "get_summary",
      "get_view_state",
      "session_state",
      "set_citations",
      "set_view_state",
    ]);

    // Verify no legacy write tools exist
    for (const forbidden of [
      "save",
      "load_bundle",
      "restore_draft",
      "discard_draft",
      "close",
      "session_suspend",
    ]) {
      expect(toolNames).not.toContain(forbidden);
    }

    // Call query tool
    const summaryRes = await client.callTool({
      name: "get_summary",
      arguments: { uppercase: true },
    });
    expect(summaryRes.isError).toBeFalsy();
    expect(summaryRes.structuredContent).toEqual({
      title: "ARCHITECTURE",
      length: 14,
    });

    // Call failing query tool -> returns MCP error result
    const failRes = await client.callTool({
      name: "failing_query",
      arguments: {},
    });
    expect(failRes.isError).toBe(true);

    // Call session_state
    const stateRes = await client.callTool({
      name: "session_state",
      arguments: {},
    });
    expect(stateRes.isError).toBeFalsy();
    expect(
      (stateRes.structuredContent as { meta: { readOnly: boolean } }).meta
        .readOnly,
    ).toBe(true);

    // Call set_citations
    const citRes = await client.callTool({
      name: "set_citations",
      arguments: {
        citations: [{ locator: "p:1", ref: 1, label: "Paragraph 1" }],
        panelOpen: true,
      },
    });
    expect(citRes.isError).toBeFalsy();
    expect(
      (citRes.structuredContent as { citations: { seq: number } }).citations
        .seq,
    ).toBe(1);

    // Call get_view_state & set_view_state
    const vsBefore = await client.callTool({
      name: "get_view_state",
      arguments: {},
    });
    expect(vsBefore.structuredContent).toEqual({
      viewState: { page: 1 },
      viewStateSeq: 0,
      revision: 0,
      bundleCid: VALID_BUNDLE_CID,
    });

    const vsAfter = await client.callTool({
      name: "set_view_state",
      arguments: { state: { page: 5 } },
    });
    expect(vsAfter.isError).toBeFalsy();
    expect(
      (
        vsAfter.structuredContent as {
          viewState: { page: number };
          viewStateSeq: number;
        }
      ).viewState,
    ).toEqual({ page: 5 });

    // set_citations with full region + panel-only + clear + invalid inputs
    const fullCit = await client.callTool({
      name: "set_citations",
      arguments: {
        citations: [
          {
            locator: "p2",
            ref: 2,
            label: "Fig 1",
            kind: "figure",
            excerpt: "Figure excerpt",
            region: { x: 1, y: 2, width: 10, height: 20, unit: "px" },
          },
        ],
        picking: true,
        focus: 1,
        scroll: true,
      },
    });
    expect(fullCit.isError).toBeFalsy();

    const panelOnly = await client.callTool({
      name: "set_citations",
      arguments: { panelOpen: false },
    });
    expect(panelOnly.isError).toBeFalsy();

    const clearCit = await client.callTool({
      name: "set_citations",
      arguments: { citations: [] },
    });
    expect(clearCit.isError).toBeFalsy();

    const badCit = await client.callTool({
      name: "set_citations",
      arguments: { panelOpen: "nope" },
    });
    expect(badCit.isError).toBe(true);

    const badVs = await client.callTool({
      name: "set_view_state",
      arguments: { state: { page: "bad" } },
    });
    expect(badVs.isError).toBe(true);

    const badQuery = await client.callTool({
      name: "find_section",
      arguments: { prefix: 123 },
    });
    expect(badQuery.isError).toBe(true);

    // Read ui:// resource
    const resources = await client.listResources();
    expect(resources.resources.map((r) => r.uri)).toContain(
      "ui://doc-viewer/main",
    );
    const html = await client.readResource({ uri: "ui://doc-viewer/main" });
    expect(html.contents[0]).toMatchObject({
      uri: "ui://doc-viewer/main",
      text: "<!doctype html><html><body>Viewer UI</body></html>",
    });

    await client.close();
    await server.close();
    await session.close();
  });

  it("omits viewState tools when definition does not declare viewState", async () => {
    const def = makeDefinition({ withViewState: false, withViews: false });
    const session = await createViewerSession({
      viewer: def,
      loader: createMemoryLoader({
        [VALID_BUNDLE_CID]: createMemoryBundle(VALID_BUNDLE_CID, {
          title: "Minimal",
          body: "Body",
        }),
      }),
      bundleCid: VALID_BUNDLE_CID,
    });

    const server = createViewerMcpServer(def, session);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "test-client", version: "1.0.0" },
      { capabilities: {} },
    );
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const listed = await client.listTools();
    const toolNames = listed.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      "failing_query",
      "get_summary",
      "session_state",
      "set_citations",
    ]);

    await client.close();
    await server.close();
    await session.close();
  });
});
