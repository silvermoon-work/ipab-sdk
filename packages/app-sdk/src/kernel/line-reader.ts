import { AppProtocolError, MAX_FRAME_BYTES } from "@ipab/app-protocol";

const LF = 0x0a;

/**
 * Incremental LF-delimited byte stream splitter for Kernel ABI 1.0.0 NDJSON.
 *
 * Preserves the trailing LF byte (`0x0a`) on emitted lines so they can be
 * passed directly to `@ipab/app-protocol`'s `parseDownFrame(line: Uint8Array)`.
 * Enforces `MAX_FRAME_BYTES` (including the trailing LF) before buffering.
 */
export class NdjsonLineReader {
  readonly #onLine: (line: Uint8Array) => void;
  #chunks: Uint8Array[] = [];
  #bufferedBytes = 0;

  constructor(onLine: (line: Uint8Array) => void) {
    this.#onLine = onLine;
  }

  push(chunk: Uint8Array): void {
    let offset = 0;
    while (offset < chunk.byteLength) {
      const lfIndex = chunk.indexOf(LF, offset);
      if (lfIndex === -1) {
        const remainder = chunk.subarray(offset);
        if (this.#bufferedBytes + remainder.byteLength >= MAX_FRAME_BYTES) {
          this.#reset();
          throw new AppProtocolError("FRAME_TOO_LARGE");
        }
        this.#chunks.push(remainder);
        this.#bufferedBytes += remainder.byteLength;
        return;
      }

      const tail = chunk.subarray(offset, lfIndex + 1);
      const lineLength = this.#bufferedBytes + tail.byteLength;
      if (lineLength > MAX_FRAME_BYTES) {
        this.#reset();
        throw new AppProtocolError("FRAME_TOO_LARGE");
      }

      let line: Uint8Array;
      if (this.#chunks.length === 0) {
        line = tail;
      } else {
        line = new Uint8Array(lineLength);
        let pos = 0;
        for (const prev of this.#chunks) {
          line.set(prev, pos);
          pos += prev.byteLength;
        }
        line.set(tail, pos);
      }

      this.#reset();
      this.#onLine(line);
      offset = lfIndex + 1;
    }
  }

  end(): void {
    if (this.#bufferedBytes > 0) {
      this.#reset();
      throw new AppProtocolError("INVALID_LINE");
    }
  }

  #reset(): void {
    this.#chunks = [];
    this.#bufferedBytes = 0;
  }
}
