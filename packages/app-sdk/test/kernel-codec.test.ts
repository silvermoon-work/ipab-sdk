import { describe, expect, it } from "vitest";
import {
  MAX_FRAME_BYTES,
  MAX_PAYLOAD_BYTES,
  NdjsonLineSplitter,
  decodeDownFrame,
  encodeUpFrame,
  isUuidV4,
  validatePayload,
} from "../src/kernel/codec.js";

const VALID_ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VALID_ID_B = "bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb";

function encodeBase64Url(input: Buffer | Uint8Array | string): string {
  const buf =
    typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  return buf.toString("base64url");
}

describe("ABI §5.2 NDJSON codec and validation", { tags: ["unit"] }, () => {
  describe("isUuidV4", () => {
    it("accepts lowercase UUIDv4 and rejects uppercase or wrong versions/variants", () => {
      expect(isUuidV4(VALID_ID_A)).toBe(true);
      expect(isUuidV4(VALID_ID_B)).toBe(true);
      expect(isUuidV4(VALID_ID_A.toUpperCase())).toBe(false);
      expect(isUuidV4("11111111-1111-1111-8111-111111111111")).toBe(false); // v1
      expect(isUuidV4("11111111-1111-4111-c111-111111111111")).toBe(false); // wrong variant
      expect(isUuidV4("not-a-uuid")).toBe(false);
      expect(isUuidV4(123)).toBe(false);
    });
  });

  describe("validatePayload", () => {
    it("accepts empty binary data and exactly 64 KiB binary data", () => {
      expect(validatePayload({ data: "" })).toEqual({ data: "" });

      const maxBytes = Buffer.alloc(MAX_PAYLOAD_BYTES, 0xab);
      const encoded = maxBytes.toString("base64url");
      expect(validatePayload({ data: encoded })).toEqual({ data: encoded });
    });

    it("rejects payloads exceeding 64 KiB decoded bytes by 1 byte", () => {
      const overBytes = Buffer.alloc(MAX_PAYLOAD_BYTES + 1, 0xcd);
      const encoded = overBytes.toString("base64url");
      expect(() => validatePayload({ data: encoded })).toThrow(/65536|64 KiB/i);
    });

    it("rejects noncanonical base64url, padding, standard base64 chars, and extra keys", () => {
      // Padding '='
      expect(() => validatePayload({ data: "YQ==" })).toThrow();
      // Standard base64 '+' or '/'
      expect(() => validatePayload({ data: "ab+c" })).toThrow();
      expect(() => validatePayload({ data: "ab/c" })).toThrow();
      // Non-canonical trailing bits: 1 byte 0x00 is "AA", "AB" has non-zero unused low bits
      expect(() => validatePayload({ data: "AB" })).toThrow();
      // Invalid length (mod 4 === 1)
      expect(() => validatePayload({ data: "A" })).toThrow();
      // Extra keys or missing data
      expect(() => validatePayload({ data: "", extra: 1 })).toThrow();
      expect(() => validatePayload({})).toThrow();
      expect(() => validatePayload(null)).toThrow();
      expect(() => validatePayload([])).toThrow();
      expect(() => validatePayload({ data: 42 })).toThrow();
    });
  });

  describe("decodeDownFrame", () => {
    it("decodes valid request, notify, and stop frames including Unicode and whitespace-padded 128 KiB lines", () => {
      const reqLine = Buffer.from(
        JSON.stringify({
          kind: "request",
          id: VALID_ID_A,
          payload: { data: encodeBase64Url("hello 世界 🌍") },
        }),
        "utf8",
      );
      expect(decodeDownFrame(reqLine)).toEqual({
        kind: "request",
        id: VALID_ID_A,
        payload: { data: encodeBase64Url("hello 世界 🌍") },
      });

      const notifyLine = Buffer.from(
        JSON.stringify({
          kind: "notify",
          payload: { data: "" },
        }),
        "utf8",
      );
      expect(decodeDownFrame(notifyLine)).toEqual({
        kind: "notify",
        payload: { data: "" },
      });

      const stopLine = Buffer.from(JSON.stringify({ kind: "stop" }), "utf8");
      expect(decodeDownFrame(stopLine)).toEqual({ kind: "stop" });

      // Valid whitespace-padded 128 KiB line INCLUDING LF -> 131,071 bytes before LF
      const baseStop = '{"kind":"stop"}';
      const padLen = MAX_FRAME_BYTES - 1 - baseStop.length;
      const paddedLine = Buffer.from(" ".repeat(padLen) + baseStop, "utf8");
      expect(paddedLine.length + 1).toBe(MAX_FRAME_BYTES);
      expect(decodeDownFrame(paddedLine)).toEqual({ kind: "stop" });
    });

    it("rejects 1 byte over 128 KiB, blank lines, invalid UTF-8, BOM, duplicate keys, unknown keys, wrong direction, and bad IDs", () => {
      const baseStop = '{"kind":"stop"}';
      const overPadLen = MAX_FRAME_BYTES - baseStop.length;
      const overLine = Buffer.from(" ".repeat(overPadLen) + baseStop, "utf8");
      expect(overLine.length + 1).toBe(MAX_FRAME_BYTES + 1);
      expect(() => decodeDownFrame(overLine)).toThrow();

      // Blank / whitespace-only
      expect(() => decodeDownFrame(Buffer.alloc(0))).toThrow();
      expect(() => decodeDownFrame(Buffer.from("   ", "utf8"))).toThrow();

      // Invalid UTF-8
      expect(() =>
        decodeDownFrame(Buffer.from([0x7b, 0xff, 0xfe, 0x7d])),
      ).toThrow();

      // UTF-8 BOM
      expect(() =>
        decodeDownFrame(
          Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]),
            Buffer.from('{"kind":"stop"}', "utf8"),
          ]),
        ),
      ).toThrow();

      // Duplicate keys
      expect(() =>
        decodeDownFrame(Buffer.from('{"kind":"stop","kind":"stop"}', "utf8")),
      ).toThrow();
      expect(() =>
        decodeDownFrame(
          Buffer.from(
            '{"kind":"notify","payload":{"data":"","d\\u0061ta":""}}',
          ),
        ),
      ).toThrow();

      // Unknown keys
      expect(() =>
        decodeDownFrame(Buffer.from('{"kind":"stop","extra":true}', "utf8")),
      ).toThrow();
      expect(() =>
        decodeDownFrame(
          Buffer.from(
            JSON.stringify({
              kind: "notify",
              payload: { data: "" },
              extra: 1,
            }),
            "utf8",
          ),
        ),
      ).toThrow();

      // Wrong direction (Up frames on Down channel)
      expect(() =>
        decodeDownFrame(
          Buffer.from(
            JSON.stringify({
              kind: "response",
              id: VALID_ID_A,
              payload: { data: "" },
            }),
            "utf8",
          ),
        ),
      ).toThrow();
      expect(() =>
        decodeDownFrame(
          Buffer.from(
            JSON.stringify({
              kind: "message",
              payload: { data: "" },
            }),
            "utf8",
          ),
        ),
      ).toThrow();

      // Bad ID
      expect(() =>
        decodeDownFrame(
          Buffer.from(
            JSON.stringify({
              kind: "request",
              id: VALID_ID_A.toUpperCase(),
              payload: { data: "" },
            }),
            "utf8",
          ),
        ),
      ).toThrow();
    });
  });

  describe("encodeUpFrame", () => {
    it("encodes response and message frames with trailing LF within 128 KiB", () => {
      const respBuf = encodeUpFrame({
        kind: "response",
        id: VALID_ID_A,
        payload: { data: encodeBase64Url("ok") },
      });
      expect(respBuf.at(-1)).toBe(0x0a);
      expect(JSON.parse(respBuf.toString("utf8"))).toEqual({
        kind: "response",
        id: VALID_ID_A,
        payload: { data: encodeBase64Url("ok") },
      });

      const msgBuf = encodeUpFrame({
        kind: "message",
        payload: { data: "" },
      });
      expect(msgBuf.at(-1)).toBe(0x0a);
      expect(JSON.parse(msgBuf.toString("utf8"))).toEqual({
        kind: "message",
        payload: { data: "" },
      });
    });

    it("rejects invalid IDs, noncanonical data, and oversized payloads before emitting", () => {
      expect(() =>
        encodeUpFrame({
          kind: "response",
          id: "bad-id",
          payload: { data: "" },
        }),
      ).toThrow();

      expect(() =>
        encodeUpFrame({
          kind: "message",
          payload: { data: "YQ==" },
        }),
      ).toThrow();

      const over = Buffer.alloc(MAX_PAYLOAD_BYTES + 1, 1).toString("base64url");
      expect(() =>
        encodeUpFrame({
          kind: "message",
          payload: { data: over },
        }),
      ).toThrow();
    });
  });

  describe("NdjsonLineSplitter", () => {
    it("only scans the remaining byte budget of an oversized typed-array chunk", () => {
      const splitter = new NdjsonLineSplitter(() => {});
      splitter.push(Buffer.alloc(MAX_FRAME_BYTES - 2));
      const chunk = new Uint8Array(MAX_FRAME_BYTES * 2);
      chunk[chunk.length - 1] = 0x0a;
      expect(() => {
        splitter.push(chunk);
      }).toThrow(/exceeds/i);
    });

    it("handles split multi-byte UTF-8 chunks and multiple lines in a single chunk", () => {
      const lines: Buffer[] = [];
      const splitter = new NdjsonLineSplitter((line) => lines.push(line));

      const full = Buffer.from(
        '{"kind":"notify","payload":{"data":""}}\n{"kind":"stop"}\n',
        "utf8",
      );
      // Feed 1 byte at a time
      for (let i = 0; i < full.length; i++) {
        splitter.push(full.subarray(i, i + 1));
      }
      splitter.end();

      expect(lines.map((l) => decodeDownFrame(l))).toEqual([
        { kind: "notify", payload: { data: "" } },
        { kind: "stop" },
      ]);

      // Multi-byte UTF-8 split across chunks
      const utf8Lines: Buffer[] = [];
      const utf8Splitter = new NdjsonLineSplitter((line) =>
        utf8Lines.push(line),
      );
      const emojiBuf = Buffer.from("🚀\n", "utf8");
      utf8Splitter.push(emojiBuf.subarray(0, 2));
      utf8Splitter.push(emojiBuf.subarray(2));
      utf8Splitter.end();
      expect(utf8Lines).toHaveLength(1);
      expect(utf8Lines[0]?.toString("utf8")).toBe("🚀");
    });

    it("fails immediately when unfinished line leaves no room for LF, and fails on unterminated EOF", () => {
      const splitter = new NdjsonLineSplitter(() => {});
      // 131,071 bytes without LF still leaves 1 byte for LF -> ok so far
      splitter.push(Buffer.alloc(MAX_FRAME_BYTES - 1, 0x20));
      // 1 more non-LF byte -> 131,072 bytes with no LF -> immediate failure!
      expect(() => {
        splitter.push(Buffer.from("x", "utf8"));
      }).toThrow();

      // Exact 131,071 bytes + LF -> valid!
      const exactLines: Buffer[] = [];
      const exactSplitter = new NdjsonLineSplitter((l) => exactLines.push(l));
      exactSplitter.push(Buffer.alloc(MAX_FRAME_BYTES - 1, 0x20));
      exactSplitter.push(Buffer.from("\n", "utf8"));
      exactSplitter.end();
      expect(exactLines).toHaveLength(1);
      expect(exactLines[0]?.length).toBe(MAX_FRAME_BYTES - 1);

      // Unterminated trailing input on EOF
      const eofSplitter = new NdjsonLineSplitter(() => {});
      eofSplitter.push(Buffer.from('{"kind":"stop"}', "utf8"));
      expect(() => {
        eofSplitter.end();
      }).toThrow(/unterminated|truncated/i);

      // Single chunk containing LF that exceeds 128 KiB including LF
      const singleOver = new NdjsonLineSplitter(() => {});
      expect(() => {
        singleOver.push(
          Buffer.concat([
            Buffer.alloc(MAX_FRAME_BYTES, 0x20),
            Buffer.from("\n", "utf8"),
          ]),
        );
      }).toThrow(/exceeds/i);
    });
  });
});
