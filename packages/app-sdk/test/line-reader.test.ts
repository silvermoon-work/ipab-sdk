import { describe, expect, it } from "vitest";
import {
  AppProtocolError,
  MAX_FRAME_BYTES,
  parseDownFrame,
} from "@ipab/app-protocol";
import { NdjsonLineReader } from "../src/kernel/line-reader.js";

const encoder = new TextEncoder();

describe("NdjsonLineReader", { tags: ["unit"] }, () => {
  it("preserves trailing LF and splits lines across arbitrary chunk boundaries", () => {
    const lines: Uint8Array[] = [];
    const reader = new NdjsonLineReader((line) => {
      lines.push(new Uint8Array(line));
    });

    const payload = encoder.encode(
      '{"kind":"stop"}\n{"kind":"notify","payload":{"data":""}}\n',
    );
    for (let i = 0; i < payload.byteLength; i += 5) {
      reader.push(payload.subarray(i, i + 5));
    }
    reader.end();

    expect(lines).toHaveLength(2);
    expect(lines[0]!.at(-1)).toBe(0x0a);
    expect(lines[1]!.at(-1)).toBe(0x0a);
    expect(parseDownFrame(lines[0]!)).toEqual({ kind: "stop" });
    expect(parseDownFrame(lines[1]!)).toEqual({
      kind: "notify",
      payload: { data: "" },
    });
  });

  it("handles multiple complete lines in a single chunk", () => {
    const lines: Uint8Array[] = [];
    const reader = new NdjsonLineReader((line) => {
      lines.push(new Uint8Array(line));
    });

    reader.push(encoder.encode('{"kind":"stop"}\n{"kind":"stop"}\n'));
    reader.end();

    expect(lines).toHaveLength(2);
    expect(parseDownFrame(lines[0]!)).toEqual({ kind: "stop" });
    expect(parseDownFrame(lines[1]!)).toEqual({ kind: "stop" });
  });

  it("accepts a line of exactly MAX_FRAME_BYTES including LF across chunks", () => {
    const lines: Uint8Array[] = [];
    const reader = new NdjsonLineReader((line) => {
      lines.push(new Uint8Array(line));
    });

    const body = new Uint8Array(MAX_FRAME_BYTES - 1).fill(0x20);
    reader.push(body.subarray(0, 1024));
    reader.push(body.subarray(1024));
    reader.push(new Uint8Array([0x0a]));
    reader.end();

    expect(lines).toHaveLength(1);
    expect(lines[0]!.byteLength).toBe(MAX_FRAME_BYTES);
    expect(lines[0]!.at(-1)).toBe(0x0a);
  });

  it("rejects immediately with FRAME_TOO_LARGE when buffered bytes reach MAX_FRAME_BYTES without LF", () => {
    const reader = new NdjsonLineReader(() => {});
    const oversizedNoLf = new Uint8Array(MAX_FRAME_BYTES).fill(0x41);

    let caught: unknown;
    try {
      reader.push(oversizedNoLf);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppProtocolError);
    expect((caught as AppProtocolError).code).toBe("FRAME_TOO_LARGE");
  });

  it("rejects with FRAME_TOO_LARGE when LF-terminated line exceeds MAX_FRAME_BYTES", () => {
    const reader = new NdjsonLineReader(() => {});
    const oversizedWithLf = new Uint8Array(MAX_FRAME_BYTES + 1).fill(0x41);
    oversizedWithLf[MAX_FRAME_BYTES] = 0x0a;

    let caught: unknown;
    try {
      reader.push(oversizedWithLf);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppProtocolError);
    expect((caught as AppProtocolError).code).toBe("FRAME_TOO_LARGE");
  });

  it("rejects trailing unterminated bytes on end() with INVALID_LINE", () => {
    const reader = new NdjsonLineReader(() => {});
    reader.push(encoder.encode('{"kind":"stop"}'));

    let caught: unknown;
    try {
      reader.end();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppProtocolError);
    expect((caught as AppProtocolError).code).toBe("INVALID_LINE");
  });

  it("preserves CRLF so parseDownFrame rejects it with INVALID_LINE", () => {
    const lines: Uint8Array[] = [];
    const reader = new NdjsonLineReader((line) => {
      lines.push(new Uint8Array(line));
    });
    reader.push(encoder.encode('{"kind":"stop"}\r\n'));
    reader.end();

    expect(lines).toHaveLength(1);
    let caught: unknown;
    try {
      parseDownFrame(lines[0]!);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppProtocolError);
    expect((caught as AppProtocolError).code).toBe("INVALID_LINE");
  });
});
