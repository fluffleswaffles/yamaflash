import { FurError } from "./fur.js";
import { prepareFurProgrammingRecord } from "./flash-record.js";

const fail = (message) => { throw new FurError(message); };
const memoryNames = ["NOR", "NAND", "HDD", "MuxOneNAND", "MMC", "SDRAM"];

export class FpsxRecordPlanner {
  #selections;
  #routeLow;
  #routeHigh;
  #maxFrameLength;
  #chunkSize;
  #signal;
  #onProgress;
  #state = "idle";
  #bytesRead = 0n;
  #totalBytes = 0n;
  #prepared = 0;
  #counters = new Map();

  constructor(selections, {
    routeLow, routeHigh, maxFrameLength = 1024 * 1024, chunkSize = 64 * 1024,
    signal, onProgress,
  } = {}) {
    if (!Array.isArray(selections)) throw new TypeError("selections must be an array of explicit Blob ranges");
    for (const route of [routeLow, routeHigh]) {
      if (!Number.isInteger(route) || route < 0 || route > 15) fail("explicit routing nibbles are required");
    }
    if (!Number.isSafeInteger(maxFrameLength) || maxFrameLength < 9 || maxFrameLength > 16 * 1024 * 1024) throw new TypeError("invalid local frame limit");
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 64 * 1024) throw new TypeError("chunkSize must be between 1 and 65536");
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError("signal must be AbortSignal");
    if (onProgress !== undefined && typeof onProgress !== "function") throw new TypeError("onProgress must be a function");
    this.#selections = selections.map((selection) => {
      if (!selection || !(selection.file instanceof Blob)) throw new TypeError("selection file must be Blob");
      const { file, offset, length } = selection;
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 5 || offset > file.size || length > file.size - offset || length > maxFrameLength - 8) fail("selection is outside Blob or local record bounds");
      this.#totalBytes += BigInt(length);
      return Object.freeze({ file, offset, length });
    });
    this.#routeLow = routeLow;
    this.#routeHigh = routeHigh;
    this.#maxFrameLength = maxFrameLength;
    this.#chunkSize = chunkSize;
    this.#signal = signal;
    this.#onProgress = onProgress;
  }

  get snapshot() {
    return {
      state: this.#state, selectedRecords: this.#selections.length, preparedRecords: this.#prepared,
      bytesRead: this.#bytesRead, totalBytes: this.#totalBytes,

      counters: [...this.#counters.values()].map((row) => ({ ...row }))
        .sort((a, b) => a.asic - b.asic || a.memory_type - b.memory_type),
      counter_basis: "successfully prepared explicit selections, including duplicates",
      offline_only: true, usb_requests_sent: 0, runtime_order_verified: false,
      firmware_compatibility_verified: false, transaction_verified: false,
      flash_verified: false, upload_authorized: false, replay_safe: false,
    };
  }

  #checkAbort() { this.#signal?.throwIfAborted(); }
  #progress() {
    this.#onProgress?.(this.snapshot);
    this.#checkAbort();
  }

  async #read(file, offset, length) {
    this.#checkAbort();
    const result = new Uint8Array(length);
    for (let done = 0; done < length;) {
      this.#checkAbort();
      const size = Math.min(this.#chunkSize, length - done);
      const part = new Uint8Array(await file.slice(offset + done, offset + done + size).arrayBuffer());
      this.#bytesRead += BigInt(part.length);
      this.#checkAbort();
      if (part.length !== size) fail("short Blob read in selected record");
      result.set(part, done);
      done += size;
      this.#progress();
    }
    return result;
  }

  async #prepare(selection, index) {
    const { file, offset, length } = selection;
    const prefix = await this.#read(file, offset, 4);
    const [marker, count, kind, size] = prefix;
    if (![0x54, 0x56, 0x5d].includes(marker) || count !== 1 || ![0x17, 0x27, 0x28].includes(kind)) fail("unsupported selected programming record");
    const location = kind === 0x17 ? 6 : 37, selector = kind === 0x17 ? 0 : 32;
    const payloadStart = size + 5;
    if (size < location + 8 || payloadStart > length) fail("selected range has no complete record header");
    const headerAndCheck = await this.#read(file, offset + 4, size + 1);
    const view = new DataView(headerAndCheck.buffer);
    const payloadLength = view.getUint32(location), address = view.getUint32(location + 4);
    if (payloadLength !== length - payloadStart) fail("selection length does not match declared record payload");
    let sum = count + kind + size;
    for (const byte of headerAndCheck) sum += byte;
    if ((sum & 255) !== 255) fail("selected record header checksum mismatch");
    if (payloadLength & 1) fail("odd payload length: XOR16 padding rule is unconfirmed");
    if (address + payloadLength > 2 ** 32) fail("selected record address range exceeds 32 bits");
    const padding = (4 - (payloadStart % 4)) % 4;
    if (length + padding + 8 > this.#maxFrameLength) fail("aligned selected record exceeds frame limit");

    const raw = new Uint8Array(length);
    raw.set(prefix);
    raw.set(headerAndCheck, 4);
    raw.set(await this.#read(file, offset + payloadStart, payloadLength), payloadStart);
    this.#checkAbort();
    const prepared = prepareFurProgrammingRecord(raw, {
      routeLow: this.#routeLow, routeHigh: this.#routeHigh, maxFrameLength: this.#maxFrameLength,
    });
    this.#checkAbort();
    const asic = headerAndCheck[selector], memoryType = headerAndCheck[selector + 1];
    const key = asic * 256 + memoryType;
    const row = this.#counters.get(key) ?? {
      asic, memory_type: memoryType, memory_name: memoryNames[memoryType] ?? "UNKNOWN", count: 0n,
    };
    this.#counters.set(key, { ...row, count: row.count + BigInt(payloadLength) });
    this.#prepared++;
    this.#progress();
    return { index, offset, length, asic, memory_type: memoryType, ...prepared };
  }

  async *records() {
    if (this.#state !== "idle") fail("FPSX planner is single-use once iteration starts");
    this.#state = "running";
    try {
      this.#checkAbort();
      for (const [index, selection] of this.#selections.entries()) {
        this.#checkAbort();
        yield await this.#prepare(selection, index);
        this.#checkAbort();
      }
      this.#state = "completed";
    } catch (error) {
      this.#state = this.#signal?.aborted ? "aborted" : "failed";
      throw error;
    } finally {
      if (this.#state === "running") this.#state = "stopped";
    }
  }

  [Symbol.asyncIterator]() { return this.records(); }
}
