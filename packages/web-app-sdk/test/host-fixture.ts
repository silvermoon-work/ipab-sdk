import { runInNewContext } from "node:vm";
import { expect, vi } from "vitest";
import { hostPage } from "../src/host.js";

export function loadHost(secret = "secret", page = hostPage(secret)) {
  const handlers = new Map<string, (event?: unknown) => unknown>();
  const frameWindow = { postMessage: vi.fn() };
  const port = {
    postMessage: vi.fn(),
    close: vi.fn(),
    start: vi.fn(),
    onmessage: undefined as
      undefined | ((event: { data: unknown }) => Promise<void>),
  };
  const channel = { port1: port, port2: {} };
  const calls: { path: string; data: Record<string, unknown> }[] = [];
  let polling!: () => void;
  const pollEntered = new Promise<void>((resolve) => {
    polling = resolve;
  });
  const anchors: {
    href: string;
    download?: string;
    style: { display?: string };
    click: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
  }[] = [];
  const append = vi.fn();
  expect(page).toContain(
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
  );
  const script = page.match(/<script[^>]*>([\s\S]*)<\/script>/)![1]!;
  runInNewContext(script, {
    document: {
      querySelector: () => ({ contentWindow: frameWindow }),
      createElement(tag: string) {
        expect(tag).toBe("a");
        const anchor = { href: "", style: {}, click: vi.fn(), remove: vi.fn() };
        anchors.push(anchor);
        return anchor;
      },
      body: { append },
    },
    window: {
      addEventListener: (
        name: string,
        handler: (event?: unknown) => unknown,
      ) => {
        handlers.set(name, handler);
      },
    },
    MessageChannel: function () {
      return channel;
    },
    async fetch(
      path: string,
      options: { headers: Record<string, string>; body: string },
    ) {
      expect(options.headers["X-IPAB-Web"]).toBe(secret);
      calls.push({
        path,
        data: JSON.parse(options.body) as Record<string, unknown>,
      });
      if (path === "/poll") {
        polling();
        return new Promise(() => {});
      }
      return {
        ok: true,
        json: () =>
          Promise.resolve(
            path === "/session"
              ? { session: "tab" }
              : { type: "result", id: "r1", value: "hello" },
          ),
      };
    },
  });
  const connect = handlers.get("message")!;
  const connectFrame = async () => {
    void connect({ source: frameWindow, origin: "null", data: "ipab:connect" });
    await pollEntered;
  };
  const send = (data: unknown) => port.onmessage!({ data });
  return {
    anchors,
    append,
    calls,
    channel,
    connect,
    connectFrame,
    frameWindow,
    handlers,
    port,
    send,
  };
}
