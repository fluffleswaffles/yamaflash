import { sha256 } from "@noble/hashes/sha2.js";
import { prepareRapuLoader } from "./rapu-loader.js";

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
const le16 = (value) => Uint8Array.of(value & 0xff, (value >> 8) & 0xff);
const digest = (bytes) => hex(sha256(bytes));

export class BootLoaderError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "BootLoaderError";
    this.code = code;
  }
}

export const RAPU_B0_SHA256 = "e9ffedca1b8b59af5b58ba545555b6963503f4bccaeb52c1c61bee86924fdeb2";
export const RAPU_ALG_SHA256 = "c3e72a413035f2774fd64204ff021ff2653d881711c660728207aac01d83c47d";

function setupFromTemplate(row) {
  const setup = row.setup;
  return {
    direction: setup.direction, requestType: "vendor", recipient: "device",
    request: setup.request & 0x7f, value: setup.value, index: setup.index, length: setup.length,
  };
}

const EXTENDED_TAGS = new Set([0xe1, 0xe4, 0xe5, 0xea, 0xee]);

function parseAlgRecords(alg) {
  if (alg.length < 9 || ![0xb0, 0xb1, 0xb2].includes(alg[0])) return null;
  const view = new DataView(alg.buffer, alg.byteOffset, alg.byteLength);
  const bodyOffset = 5 + view.getUint32(1, false);
  const count = view.getUint32(5, false);
  if (bodyOffset < 9 || bodyOffset > alg.length) throw new BootLoaderError("invalid algorithm loader header", "ALG_FORMAT");
  let pos = 9;
  for (let i = 0; i < count; i++) {
    if (pos >= bodyOffset) throw new BootLoaderError("truncated algorithm loader metadata", "ALG_FORMAT");
    const tag = alg[pos++];
    const ext = EXTENDED_TAGS.has(tag);
    if (pos + (ext ? 2 : 1) > bodyOffset) throw new BootLoaderError("truncated algorithm loader metadata", "ALG_FORMAT");
    const length = ext ? (alg[pos] << 8) | alg[pos + 1] : alg[pos];
    pos += (ext ? 2 : 1) + length;
    if (pos > bodyOffset) throw new BootLoaderError("algorithm loader metadata exceeds header", "ALG_FORMAT");
  }
  if (pos !== bodyOffset) throw new BootLoaderError("algorithm loader metadata count mismatch", "ALG_FORMAT");
  const records = [];
  while (pos < alg.length) {
    const offset = pos;
    if (pos + 4 > alg.length) throw new BootLoaderError("truncated algorithm loader record", "ALG_FORMAT");
    const marker = alg[pos], subblocks = alg[pos + 1], kind = alg[pos + 2], headerSize = alg[pos + 3];
    if (![0x54, 0x56, 0x5d].includes(marker) || subblocks !== 1 || ![0x17, 0x27, 0x28].includes(kind)) {
      throw new BootLoaderError(`unsupported algorithm loader record at 0x${offset.toString(16)}`, "ALG_FORMAT");
    }
    const dataOffset = pos + 4 + headerSize + 1;
    if (dataOffset > alg.length) throw new BootLoaderError("truncated algorithm loader record header", "ALG_FORMAT");
    let sum = 0;
    for (let i = pos + 1; i < dataOffset; i++) sum += alg[i];
    if ((sum & 255) !== 255) throw new BootLoaderError("algorithm loader record header checksum mismatch", "ALG_FORMAT");
    const headerStart = pos + 4;
    const [selector, location] = kind === 0x17 ? [0, 6] : [32, 37];
    if (headerSize < location + 8) throw new BootLoaderError("short algorithm loader record header", "ALG_FORMAT");
    const size = view.getUint32(headerStart + location, false);
    if ((size & 1) || dataOffset + size > alg.length) throw new BootLoaderError("invalid algorithm loader record payload", "ALG_FORMAT");
    let xor = 0;
    for (let i = 0; i < size; i += 2) xor ^= (alg[dataOffset + i] << 8) | alg[dataOffset + i + 1];
    const stored = (alg[headerStart + selector + 3] << 8) | alg[headerStart + selector + 4];
    if (xor !== stored) throw new BootLoaderError("algorithm loader record payload checksum mismatch", "ALG_FORMAT");
    const identifierHex = kind === 0x17 ? null : hex(alg.subarray(headerStart, headerStart + 20));
    records.push({ offset, dataOffset, size, kind, identifierHex });
    pos = dataOffset + size;
  }
  return records;
}

function algStageSteps(alg, rootHex) {
  const records = parseAlgRecords(alg);
  if (!records) return null;
  const certs = records.filter((rec) => rec.kind === 0x27);
  const matchingCerts = certs.filter((rec) => rec.identifierHex.startsWith(rootHex));
  if (certs.length && !matchingCerts.length) {
    throw new BootLoaderError(`algorithm loader has no certificate for root ${rootHex}`, "ROOT");
  }
  const steps = [];
  for (const rec of records) {
    if (rec.kind === 0x27 && !rec.identifierHex.startsWith(rootHex)) continue;
    const headerLen = rec.dataOffset - rec.offset;
    steps.push({
      type: "write",
      setup: { direction: 0x40, requestType: "vendor", recipient: "device", request: 0x60, value: 0, index: 0, length: headerLen },
      data: alg.slice(rec.offset, rec.dataOffset),
      offset: rec.offset,
    });
    for (let off = 0; off < rec.size; off += 0x1000) {
      const end = Math.min(off + 0x1000, rec.size);
      const length = end - off;
      const more = end < rec.size;
      steps.push({
        type: "write",
        setup: { direction: 0x40, requestType: "vendor", recipient: "device", request: 0x60, value: more ? 1 : 0, index: 0, length },
        data: alg.slice(rec.dataOffset + off, rec.dataOffset + end),
        offset: rec.dataOffset + off,
      });
    }
  }
  return steps;
}

function firstStageSteps(b0, root) {
  let prepared;
  try {
    prepared = prepareRapuLoader(b0, root, { patchMarkers: true });
  } catch (error) {
    if (/root/i.test(error.message)) throw new BootLoaderError(error.message, "ROOT");
    throw error;
  }
  const steps = [];
  for (let offset = 0; offset < prepared.body.length; offset += 0x1000) {
    const data = prepared.body.slice(offset, offset + 0x1000);
    steps.push({
      type: "write",
      setup: { requestType: "vendor", recipient: "device", request: 0x57, value: offset + data.length < prepared.body.length ? 1 : 0, index: 0 },
      data, offset,
    });
  }
  return { steps, body: prepared.body, patches: prepared.patches, markerPatches: prepared.markerPatches };
}

export function buildBootLoader({ b0, alg, root, template, verifyHashes = true } = {}) {
  if (!(b0 instanceof Uint8Array) || !(alg instanceof Uint8Array)) throw new TypeError("B0 and algorithm loaders must be Uint8Array");
  if (!(root instanceof Uint8Array) || root.length !== 16) throw new TypeError("root identifier must contain sixteen bytes");
  if (!template || !Array.isArray(template.steps)) throw new TypeError("boot loader template is missing");
  if (verifyHashes) {
    if (digest(b0) !== template.b0Sha256) throw new BootLoaderError("B0 loader SHA-256 does not match the pinned set", "B0_HASH");
    if (digest(alg) !== template.algSha256) throw new BootLoaderError("algorithm loader SHA-256 does not match the pinned set", "ALG_HASH");
  }
  const rootHex = hex(root);
  const dynamicAlg = algStageSteps(alg, rootHex);
  if (!dynamicAlg && template.root && template.root !== rootHex) {
    throw new BootLoaderError(`this template was captured for root ${template.root}, not ${rootHex}`, "ROOT");
  }
  const first = firstStageSteps(b0, root);
  const steps = [...first.steps];
  let emittedAlg = false;
  for (const row of template.steps) {
    if (row.type === "first-stage") continue;
    if (row.type === "read") {
      steps.push({ type: "read", setup: setupFromTemplate(row), length: row.setup.length });
      continue;
    }
    if (row.type === "alg" && dynamicAlg) {
      if (!emittedAlg) {
        steps.push(...dynamicAlg);
        emittedAlg = true;
      }
      continue;
    }
    if (!["alg", "literal"].includes(row.type)) throw new BootLoaderError("unknown boot template step", "TEMPLATE");
    const data = row.type === "alg"
      ? alg.subarray(row.offset, row.offset + row.setup.length)
      : unhex(row.data);
    if (data.length !== row.setup.length) throw new BootLoaderError("boot template step has the wrong length", "TEMPLATE");
    steps.push({ type: "write", setup: setupFromTemplate(row), data: data.slice(), offset: row.offset });
  }
  return {
    steps, firstStage: { bytes: first.body.length, blocks: first.steps.length,
      patches: first.patches.length, markerPatches: first.markerPatches.length },
    rootHex, offlineOnly: true, hardwareVerified: false, flashVerified: false,
    writeBytes: steps.filter((step) => step.type === "write").reduce((total, step) => total + step.data.length, 0),
  };
}

export function encodeControlFrame(setup, data = new Uint8Array()) {
  const direction = setup.direction ?? (setup.request & 0x80 ? 0xc0 : 0x40);
  const request = setup.request & 0x7f;
  const length = setup.length ?? data.length;
  return Uint8Array.of(direction, request, setup.value & 0xff, (setup.value >> 8) & 0xff,
    setup.index & 0xff, (setup.index >> 8) & 0xff, ...le16(length), ...data);
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => {
    clearTimeout(timer);
    reject(signal.reason ?? new DOMException("cancelled", "AbortError"));
  }, { once: true });
});

export async function executeBootLoader(io, steps, {
  signal, timeoutMs = 3000, onProgress = () => {},
} = {}) {
  if (!io || typeof io.controlWrite !== "function" || typeof io.controlRead !== "function") throw new TypeError("control io is required");
  const replies = [];
  for (const [index, step] of steps.entries()) {
    signal?.throwIfAborted();
    if (step.type === "write") {
      await io.controlWrite(step.setup, step.data, { signal, timeoutMs });
      await sleep(20, signal);
    } else {
      await sleep(index < 10 ? 200 : 40, signal);
      const reply = await io.controlRead(step.setup, step.length, {
        signal, timeoutMs: 6000, retries: 2, retryDelayMs: 250,
      });
      replies.push({ index, length: reply.length, rawHex: hex(reply) });
    }
    onProgress({ index, total: steps.length, type: step.type, offset: step.offset });
  }
  return { steps: steps.length, replies, hardwareVerified: false, flashVerified: false };
}
