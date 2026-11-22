import { FurError, inspectFurControl } from "./fur.js";

const MAX_POLICY_LIMIT = 16 * 1024 * 1024;
const positiveLimit = (value, minimum) => Number.isSafeInteger(value) && value >= minimum && value <= MAX_POLICY_LIMIT;

export class FurFrameAssembler {
  #state = "open";
  #buffer = new Uint8Array(8);
  #used = 0;
  #target = 1;
  #kind = null;
  #length = null;
  #headerChecked = false;
  #maxFrameLength;
  #maxChunkLength;

  constructor({ maxFrameLength = 1024 * 1024, maxChunkLength = 64 * 1024 } = {}) {
    if (!positiveLimit(maxFrameLength, 9) || !positiveLimit(maxChunkLength, 1)) throw new TypeError("FUR limits must be safe integers within local policy bounds (16 MiB)");
    this.#maxFrameLength = maxFrameLength;
    this.#maxChunkLength = maxChunkLength;
  }

  get snapshot() {
    return {
      state: this.#state, pendingBytes: this.#used, bufferCapacity: this.#buffer.length,
      expectedFrameLength: this.#length, maxFrameLength: this.#maxFrameLength,
      maxChunkLength: this.#maxChunkLength,
      wire_epoch_verified: false, transaction_verified: false,
      flash_verified: false, upload_authorized: false, retry_allowed: false,
    };
  }

  #resetFrame() {
    this.#buffer = new Uint8Array(8);
    this.#used = 0;
    this.#target = 1;
    this.#kind = null;
    this.#length = null;
    this.#headerChecked = false;
  }

  #requireOpen() {
    if (this.#state !== "open") throw new FurError("FUR assembler is not open; no reuse/resync");
  }

  invalidate() {
    this.#state = "failed";
    this.#resetFrame();
    return this.snapshot;
  }

  push(chunk) {
    this.#requireOpen();
    if (!(chunk instanceof Uint8Array)) throw new TypeError("USB chunk must be Uint8Array");
    if (chunk.length > this.#maxChunkLength) {
      this.invalidate();
      throw new FurError("USB chunk exceeds local FUR chunk limit");
    }

    const input = Uint8Array.from(chunk), frames = [];
    let offset = 0;
    try {
      while (offset < input.length) {
        const count = Math.min(this.#target - this.#used, input.length - offset);
        this.#buffer.set(input.subarray(offset, offset + count), this.#used);
        this.#used += count;
        offset += count;
        if (this.#used < this.#target) continue;
        if (this.#target === 1) {
          this.#kind = this.#buffer[0] & 128 ? "control" : "data";
          if (this.#kind === "control") this.#length = 4;
          this.#target = 4;
        } else if (this.#kind === "control") {
          const bytes = this.#buffer.slice(0, 4);
          frames.push({
            kind: "control", bytes, control: inspectFurControl(bytes),
            transaction_verified: false, flash_verified: false, upload_authorized: false,
          });
          this.#resetFrame();
        } else if (this.#target === 4) {
          this.#length = new DataView(this.#buffer.buffer).getUint32(0);
          if (this.#length < 9 || this.#length > this.#maxFrameLength) throw new FurError("FUR data length exceeds local bounds or has no payload");
          this.#target = 8;
        } else if (!this.#headerChecked) {
          if (this.#buffer[4] !== 1 || this.#buffer[6] !== 0) throw new FurError("unconfirmed FUR protocol/reserved byte");
          if ((this.#buffer.reduce((sum, byte) => sum + byte, 0) & 255) !== 255) throw new FurError("FUR header checksum mismatch");

          const buffer = new Uint8Array(this.#length);
          buffer.set(this.#buffer);
          this.#buffer = buffer;
          this.#target = this.#length;
          this.#headerChecked = true;
        } else {
          frames.push({
            kind: "data", bytes: this.#buffer, length: this.#length,
            protocol: 1, route: this.#buffer[5], header_checksum_verified: true,
            payload_checksum_verified: false, authenticated: false,
            transaction_verified: false, flash_verified: false, upload_authorized: false,
          });
          this.#resetFrame();
        }
      }
      return frames;
    } catch (error) {
      this.invalidate();
      throw error;
    }
  }

  finish() {
    if (this.#state === "finished") return this.snapshot;
    this.#requireOpen();
    if (this.#used) {
      this.invalidate();
      throw new FurError("truncated FUR frame at end of input");
    }
    this.#state = "finished";
    return this.snapshot;
  }
}
