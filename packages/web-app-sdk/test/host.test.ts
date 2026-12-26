import { describe, expect, it } from "vitest";
import { loadHost } from "./host-fixture.js";
import {
  invalidDownloadPaths,
  validDownloadPaths,
} from "./resource-path-fixtures.js";

describe("framework host", { tags: ["mock"] }, () => {
  it("executes the bridge without loading author code in the host", async () => {
    const {
      calls,
      channel,
      connect,
      connectFrame,
      frameWindow,
      handlers,
      port,
      send,
    } = loadHost();
    await connect({ source: {}, origin: "null", data: "ipab:connect" });
    await connect({
      source: frameWindow,
      origin: "https://evil",
      data: "ipab:connect",
    });
    expect(calls).toEqual([]);
    await connectFrame();
    expect(frameWindow.postMessage).toHaveBeenCalledWith("ipab:port", "*", [
      channel.port2,
    ]);
    await send({
      type: "call",
      id: "r1",
      method: "greet",
      input: "name",
      session: "forged",
    });
    expect(calls.at(-1)).toEqual({
      path: "/call",
      data: {
        type: "call",
        id: "r1",
        method: "greet",
        input: "name",
        session: "tab",
      },
    });
    expect(port.postMessage).toHaveBeenCalledWith({
      type: "result",
      id: "r1",
      value: "hello",
    });
    await send({ type: "cancel", id: "r1" });
    expect(calls.at(-1)?.path).toBe("/cancel");
    await send({ type: "close" });
    expect(calls.at(-1)?.path).toBe("/disconnect");
    expect(port.close).toHaveBeenCalledOnce();
    handlers.get("pagehide")!();
    expect(port.close).toHaveBeenCalledOnce();
  });

  it("blocks invalid direct port downloads and leaves the connection usable", async () => {
    const { anchors, append, calls, connectFrame, port, send } = loadHost();
    await connectFrame();
    const callsBefore = calls.length;
    for (const path of [...invalidDownloadPaths, null, 123, {}]) {
      await send({ type: "download", path });
      expect(anchors, JSON.stringify(path)).toHaveLength(0);
    }
    expect(append).not.toHaveBeenCalled();
    expect(port.close).not.toHaveBeenCalled();

    for (const path of validDownloadPaths) {
      await send({ type: "download", path });
      const anchor = anchors.at(-1)!;
      expect(anchor.href).toBe(path);
      expect(anchor.download).toBe("");
      expect(append).toHaveBeenLastCalledWith(anchor);
      expect(anchor.click).toHaveBeenCalledOnce();
      expect(anchor.remove).toHaveBeenCalledOnce();
    }
    expect(anchors).toHaveLength(validDownloadPaths.length);
    expect(calls).toHaveLength(callsBefore);
    expect(port.postMessage).not.toHaveBeenCalled();
  });
});
