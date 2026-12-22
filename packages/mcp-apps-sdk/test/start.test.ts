import type * as AppSdkModule from "@ipab/app-sdk";
import type { KernelApp } from "@ipab/app-sdk";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

const runKernelAppMock = vi.hoisted(() =>
  vi.fn<(app: KernelApp) => Promise<void>>(() => Promise.resolve()),
);

vi.mock("@ipab/app-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof AppSdkModule>();
  return {
    ...actual,
    runKernelApp: runKernelAppMock,
  };
});

import { defineMcpApp, startMcpApp } from "../src/index.js";

describe(
  "TC-03: startMcpApp Kernel runner convenience wrapper",
  { tags: ["unit"] },
  () => {
    it("delegates createMcpKernelApp(options) to runKernelApp", async () => {
      runKernelAppMock.mockClear();

      const mcpApp = defineMcpApp({
        serverInfo: { name: "starter", version: "0.2.0" },
        views: [],
        tools: [
          {
            name: "ping",
            description: "Ping",
            inputSchema: z.object({}),
            handler: () => ({ content: [{ type: "text", text: "pong" }] }),
          },
        ],
      });

      await startMcpApp({ mcpApp, requestTimeoutMs: 5000 });

      expect(runKernelAppMock).toHaveBeenCalledTimes(1);
      const passedApp = runKernelAppMock.mock.calls[0]?.[0];
      expect(typeof passedApp?.request).toBe("function");
      expect(typeof passedApp?.notify).toBe("function");
      expect(typeof passedApp?.stop).toBe("function");
    });
  },
);
