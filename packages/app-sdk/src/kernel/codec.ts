import { parseStrictJson, type Id, type Payload } from "@ipab/kernel-client";

/** Maximum NDJSON frame size in UTF-8 bytes, including the trailing LF (`0x0a`). */
export const MAX_FRAME_BYTES = 131_072;

/** Maximum decoded binary payload size in bytes (64 KiB). */
export const MAX_PAYLOAD_BYTES = 65_536;

export type DownFrame =
  | { readonly kind: "request"; readonly id: Id; readonly payload: Payload }
  | { readonly kind: "notify"; readonly payload: Payload }
  | { readonly kind: "stop" };

export type UpFrame =
  | { readonly kind: "response"; readonly id: Id; readonly payload: Payload }
  | { readonly kind: "message"; readonly payload: Payload };

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

export function isUuidV4(value: unknown): value is Id {
  return typeof value === "string" && UUID_V4_PATTERN.test(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(
  obj: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== expected.length) {
    return false;
  }
  return expected.every((key) => Object.hasOwn(obj, key));
}

export function validatePayload(value: unknown): Payload {
  if (!isPlainRecord(value) || !hasExactKeys(value, ["data"])) {
    throw new Error("Invalid payload: expected closed object { data: string }");
  }
  const { data } = value;
  if (typeof data !== "string") {
    throw new Error("Invalid payload: data must be a string");
  }
  if (data.length > Math.ceil((MAX_PAYLOAD_BYTES * 4) / 3)) {
    throw new Error("Invalid payload: encoded data exceeds the 64 KiB limit");
  }
  if (!BASE64URL_PATTERN.test(data)) {
    throw new Error(
      "Invalid payload: data must be unpadded base64url characters",
    );
  }
  const decoded = Buffer.from(data, "base64url");
  if (decoded.toString("base64url") !== data) {
    throw new Error(
      "Invalid payload: data is not canonical unpadded base64url",
    );
  }
  return { data };
}

export function decodeDownFrame(lineBytes: Uint8Array): DownFrame {
  if (lineBytes.length === 0) {
    throw new Error("Invalid Down frame: blank line");
  }
  if (lineBytes.length > MAX_FRAME_BYTES - 1) {
    throw new Error(
      `Invalid Down frame: length ${lineBytes.length + 1} exceeds ${MAX_FRAME_BYTES} bytes`,
    );
  }
  const parsed = parseStrictJson(lineBytes, MAX_FRAME_BYTES - 1);
  if (!isPlainRecord(parsed) || typeof parsed.kind !== "string") {
    throw new Error(
      "Invalid Down frame: expected JSON object with string kind",
    );
  }

  switch (parsed.kind) {
    case "request": {
      if (!hasExactKeys(parsed, ["kind", "id", "payload"])) {
        throw new Error(
          "Invalid Down request frame: unexpected or missing fields",
        );
      }
      if (!isUuidV4(parsed.id)) {
        throw new Error(
          "Invalid Down request frame: id must be lowercase UUIDv4",
        );
      }
      return {
        kind: "request",
        id: parsed.id,
        payload: validatePayload(parsed.payload),
      };
    }
    case "notify": {
      if (!hasExactKeys(parsed, ["kind", "payload"])) {
        throw new Error(
          "Invalid Down notify frame: unexpected or missing fields",
        );
      }
      return {
        kind: "notify",
        payload: validatePayload(parsed.payload),
      };
    }
    case "stop": {
      if (!hasExactKeys(parsed, ["kind"])) {
        throw new Error("Invalid Down stop frame: unexpected fields");
      }
      return { kind: "stop" };
    }
    default:
      throw new Error(`Invalid Down frame: unsupported kind "${parsed.kind}"`);
  }
}

export function encodeUpFrame(frame: UpFrame): Buffer {
  let wireObj: Record<string, unknown>;
  if (frame.kind === "response") {
    if (!isUuidV4(frame.id)) {
      throw new Error("Invalid Up response frame: id must be lowercase UUIDv4");
    }
    wireObj = {
      kind: "response",
      id: frame.id,
      payload: validatePayload(frame.payload),
    };
  } else {
    wireObj = {
      kind: "message",
      payload: validatePayload(frame.payload),
    };
  }

  const encoded = Buffer.from(`${JSON.stringify(wireObj)}\n`, "utf8");
  if (encoded.length > MAX_FRAME_BYTES) {
    throw new Error(
      `Invalid Up frame: encoded size ${encoded.length} exceeds ${MAX_FRAME_BYTES} bytes`,
    );
  }
  return encoded;
}

/**
 * Incremental LF-delimited frame splitter that enforces the 128 KiB frame cap
 * (including LF) on arbitrary chunk boundaries without buffering unbounded input.
 */
export class NdjsonLineSplitter {
  readonly #onLine: (line: Buffer) => void;
  readonly #pending = Buffer.allocUnsafe(MAX_FRAME_BYTES - 1);
  #pendingBytes = 0;

  constructor(onLine: (line: Buffer) => void) {
    this.#onLine = onLine;
  }

  push(chunk: Uint8Array): void {
    let offset = 0;
    while (offset < chunk.length) {
      const available = MAX_FRAME_BYTES - this.#pendingBytes;
      const window = chunk.subarray(offset, offset + available);
      const lf = window.indexOf(0x0a);
      if (lf === -1 && window.length === available) {
        this.#pendingBytes = 0;
        throw new Error(
          `Down frame exceeds ${MAX_FRAME_BYTES} bytes including LF delimiter`,
        );
      }
      const segment = lf === -1 ? window : window.subarray(0, lf);
      this.#pending.set(segment, this.#pendingBytes);
      this.#pendingBytes += segment.length;
      if (lf === -1) return;
      const line = Buffer.from(this.#pending.subarray(0, this.#pendingBytes));
      this.#pendingBytes = 0;
      offset += lf + 1;
      this.#onLine(line);
    }
  }

  end(): void {
    if (this.#pendingBytes > 0) {
      this.#pendingBytes = 0;
      throw new Error("Unterminated Down frame at stdin EOF");
    }
  }
}
