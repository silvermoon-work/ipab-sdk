import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { encodeSchema, type BundleType } from "@ipab/bundle/data";
import { KernelApiError, type KernelClient } from "@ipab/app-sdk";
import {
  createKernelOpenStorage,
  createNamespaceSubmitHandler,
} from "../src/index.js";

const BASE_CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const NEXT_CID = "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";
const HEAD_1 = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const HEAD_2 = "bafyreigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

const NOTE_TYPE: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["text"],
    properties: { text: { type: "string" } },
  },
};

function createMemoryKernelClient() {
  const commit = vi.fn<KernelClient["content"]["commit"]>();
  const inspect = vi.fn<KernelClient["content"]["inspect"]>();
  const list = vi.fn<KernelClient["content"]["list"]>();
  const downloadFile = vi.fn<KernelClient["downloadFile"]>();

  const client = {
    content: {
      commit,
      inspect,
      list,
    },
    downloadFile,
  } as unknown as KernelClient;

  return { client, commit, inspect, list, downloadFile };
}

describe("createKernelOpenStorage & createNamespaceSubmitHandler", () => {
  it("delegates openBundle to createKernelBundleLoader over KernelClient", async () => {
    const { client, inspect, list, downloadFile } = createMemoryKernelClient();
    const schema = await encodeSchema(NOTE_TYPE);
    const typeCid = schema.cid.toString();
    const manifestYaml = [
      `title: Note`,
      `description: Test note`,
      `type: type.yaml`,
      `entry: data.json`,
      ``,
    ].join("\n");
    const typeYaml = JSON.stringify(NOTE_TYPE);

    inspect.mockResolvedValue({
      node: { kind: "bundle", cid: BASE_CID, tid: typeCid },
    } as unknown as Awaited<ReturnType<KernelClient["content"]["inspect"]>>);
    list.mockResolvedValue({
      entries: [
        { name: ".bundle.yaml", kind: "file", size: manifestYaml.length },
        { name: "type.yaml", kind: "file", size: typeYaml.length },
        { name: "data.json", kind: "file", size: 13 },
      ],
      next: null,
    } as unknown as Awaited<ReturnType<KernelClient["content"]["list"]>>);
    downloadFile.mockImplementation((req) => {
      const target = req.target as { root: string; path: string };
      if (target.path === "/type.yaml") {
        const bytes = new TextEncoder().encode(typeYaml);
        return Promise.resolve({
          contentLength: bytes.byteLength,
          stream: Readable.from([bytes]),
        } as unknown as Awaited<ReturnType<KernelClient["downloadFile"]>>);
      }
      if (target.path === "/.bundle.yaml") {
        const bytes = new TextEncoder().encode(manifestYaml);
        return Promise.resolve({
          contentLength: bytes.byteLength,
          stream: Readable.from([bytes]),
        } as unknown as Awaited<ReturnType<KernelClient["downloadFile"]>>);
      }
      const bytes = new TextEncoder().encode(JSON.stringify({ text: "v1" }));
      return Promise.resolve({
        contentLength: bytes.byteLength,
        stream: Readable.from([bytes]),
      } as unknown as Awaited<ReturnType<KernelClient["downloadFile"]>>);
    });

    const storage = createKernelOpenStorage(client);
    const opened = await storage.openBundle(BASE_CID);
    expect(opened.cid).toBe(BASE_CID);
    expect(opened.typeCid).toBe(typeCid);
    expect(opened.manifest.type).toBe("type.yaml");
    expect(inspect).toHaveBeenCalled();
  });

  it("submits to namespace with CAS, tracks headCid, and returns structured conflict on 409", async () => {
    const { client, commit } = createMemoryKernelClient();
    commit
      .mockResolvedValueOnce({
        headCid: HEAD_2,
        cursor: "1",
        previousHead: HEAD_1,
      })
      .mockRejectedValueOnce(
        new KernelApiError({
          httpStatus: 409,
          code: "content.headConflict",
          message: "Head mismatch",
          detail: null,
        }),
      )
      .mockRejectedValueOnce(
        new KernelApiError({
          httpStatus: 500,
          code: "storage.full",
          message: "Server failure",
          detail: null,
        }),
      );

    const submit = createNamespaceSubmitHandler({
      client,
      path: "notes/a",
      expectedHead: HEAD_1,
    });

    const ok = await submit({
      bundleCid: NEXT_CID,
      baseCid: BASE_CID,
    });
    expect(ok).toEqual({
      status: "submitted",
      bundleCid: NEXT_CID,
      headCid: HEAD_2,
      path: "notes/a",
    });
    expect(commit).toHaveBeenNthCalledWith(
      1,
      {
        expectedHead: HEAD_1,
        changes: [
          {
            kind: "bind",
            path: "notes/a",
            cid: NEXT_CID,
            expect: { kind: "equal", cid: BASE_CID },
          },
        ],
      },
      undefined,
    );

    const conflict = await submit({
      bundleCid: BASE_CID,
      baseCid: NEXT_CID,
    });
    expect(conflict.status).toBe("conflict");
    if (conflict.status === "conflict") {
      expect(conflict.headCid).toBe(HEAD_2);
      expect(conflict.path).toBe("notes/a");
      expect(conflict.baseCid).toBe(NEXT_CID);
      expect(conflict.bundleCid).toBe(BASE_CID);
    }

    await expect(
      submit({ bundleCid: NEXT_CID, baseCid: BASE_CID }),
    ).rejects.toThrow("Server failure");
  });

  it("supports createNew: true for initial absent bind then switches to equal", async () => {
    const { client, commit } = createMemoryKernelClient();
    commit
      .mockResolvedValueOnce({
        headCid: HEAD_1,
        cursor: "1",
        previousHead: HEAD_1,
      })
      .mockResolvedValueOnce({
        headCid: HEAD_2,
        cursor: "2",
        previousHead: HEAD_1,
      });

    const submit = createNamespaceSubmitHandler({
      client,
      path: "notes/new",
      expectedHead: null,
      createNew: true,
    });

    const first = await submit({ baseCid: BASE_CID, bundleCid: NEXT_CID });
    expect(first.status).toBe("submitted");
    expect(commit).toHaveBeenNthCalledWith(
      1,
      {
        expectedHead: null,
        changes: [
          {
            kind: "bind",
            path: "notes/new",
            cid: NEXT_CID,
            expect: { kind: "absent" },
          },
        ],
      },
      undefined,
    );

    const ac = new AbortController();
    const second = await submit({
      baseCid: NEXT_CID,
      bundleCid: BASE_CID,
      signal: ac.signal,
    });
    expect(second.status).toBe("submitted");
    expect(commit).toHaveBeenNthCalledWith(
      2,
      {
        expectedHead: HEAD_1,
        changes: [
          {
            kind: "bind",
            path: "notes/new",
            cid: BASE_CID,
            expect: { kind: "equal", cid: NEXT_CID },
          },
        ],
      },
      { signal: ac.signal },
    );
  });

  it("rejects empty submit path", () => {
    const { client } = createMemoryKernelClient();
    expect(() =>
      createNamespaceSubmitHandler({ client, path: "   ", expectedHead: null }),
    ).toThrow(/empty/i);
  });
});
