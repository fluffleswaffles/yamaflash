import { FurError } from "./fur.js";

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const sum = (bytes) => bytes.reduce((s, b) => s + b, 0) & 255;
const memoryNames = ["NOR", "NAND", "HDD", "MuxOneNAND", "MMC", "SDRAM"];
const fail = (message) => { throw new FurError(message); };
function bytes(data) {
  if (!(data instanceof Uint8Array)) throw new TypeError("data must be Uint8Array");
}
const view = (data) => new DataView(data.buffer, data.byteOffset, data.byteLength);

export function decodeFurData(frame, { maxFrameLength = 1024 * 1024 } = {}) {
  bytes(frame);
  if (!Number.isSafeInteger(maxFrameLength) || maxFrameLength < 8 || maxFrameLength > 16 * 1024 * 1024) throw new TypeError("invalid local FUR frame limit");
  if (frame.length < 8 || frame.length > maxFrameLength || (frame[0] & 128)) fail("not a bounded complete FUR data header");
  if (view(frame).getUint32(0) !== frame.length) fail("FUR total length mismatch");
  if (sum(frame.subarray(0, 8)) !== 255) fail("FUR header checksum mismatch");
  if (![0, 1].includes(frame[4])) fail("unknown FUR protocol");
  return {
    protocol: frame[4], route_low: frame[5] & 15, route_high: frame[5] >> 4,
    raw_route: frame[5], reserved: frame[6], message: Uint8Array.from(frame.subarray(8)),
    header_checksum_verified: true, payload_checksum_verified: false,
    authenticated: false, transaction_verified: false, flash_verified: false,
  };
}

function subblocks(value) {
  if (!value.length) fail("metadata subblock count is missing");
  const blocks = [];
  let offset = 1;
  for (let i = 0; i < value[0]; i++) {
    if (offset + 2 > value.length) fail("truncated metadata subblock header");
    const end = offset + 2 + value[offset + 1];
    if (end > value.length) fail("truncated metadata subblock value");
    blocks.push(value.subarray(offset, end));
    offset = end;
  }
  if (offset !== value.length) fail("metadata count does not exhaust its value");
  return blocks;
}

export function decodeStatusMessage(message) {
  bytes(message);
  if (message.length < 3 || message[0] !== 0xc2) fail("expected STATUS response c2");
  if (message.length > 3 + 255 * 257) fail("STATUS exceeds subblock grammar bounds");
  if (sum(message.subarray(1)) !== 255) fail("FLASH header checksum mismatch");
  const blocks = subblocks(message.subarray(1, -1));
  const nand = [], errors = [], counters = [], unknown = [];
  let counterPrefix = null;
  for (const block of blocks) {
    const [tag, size] = block;
    if (tag === 0x15 || tag === 0x16) {
      if (size < 15) fail("truncated NAND/programming-error subblock");
      const v = view(block), words = [v.getUint32(5), v.getUint32(9), v.getUint32(13)];
      const common = { asic: block[2], raw_hex: hex(block), extension_hex: hex(block.subarray(17)) };
      if (tag === 0x15) {
        nand.push({
          ...common, opaque_selector_hex: hex(block.subarray(3, 5)), bad_blocks: words[0],
          additional_bad_blocks: words[1], correctable_ecc_failures: words[2],
          host_skips_display: words[0] === 0xffffffff,
        });
      } else {
        errors.push({
          ...common, error_type: block[3], error_specifier: block[4],
          offending_address: words[0], expected_content: words[1], detected_content: words[2],
        });
      }
    } else if (tag === 0x5a) {
      if (counterPrefix !== null) fail("duplicate counter subblock");
      if (size < 2 || (size - 2) % 9) fail("invalid programming-counter length");
      counterPrefix = hex(block.subarray(2, 4));
      const seen = new Set(), v = view(block);
      for (let at = 4; at < block.length; at += 9) {
        const kind = block[at];
        if (seen.has(kind)) fail("duplicate memory-type counter");
        seen.add(kind);
        counters.push({
          memory_type: kind, memory_name: memoryNames[kind] ?? "UNKNOWN", count: v.getBigUint64(at + 1),
        });
      }
    } else unknown.push(hex(block));
  }
  return {
    message_id: 0xc2, nand_status: nand, programming_errors: errors,
    counter_prefix_hex: counterPrefix, counters, unknown_subblocks_hex: unknown,
    strict_framing_verified: true, transaction_verified: false, flash_verified: false, replay_safe: false,
  };
}

export function decodeFurStatus(frame, options) {
  const envelope = decodeFurData(frame, options);
  if (envelope.protocol !== 1 || envelope.reserved !== 0) fail("unsupported FUR STATUS envelope profile");
  return {
    envelope, status: decodeStatusMessage(envelope.message),
    authenticated: false, transaction_verified: false, flash_verified: false, upload_authorized: false,
  };
}

export function assessStatus(decoded, expectedCounters) {
  if (!(expectedCounters instanceof Map)) throw new TypeError("expected counters must be Map<byte, bigint>");
  for (const [kind, count] of expectedCounters) {
    if (!Number.isInteger(kind) || kind < 0 || kind > 255) fail("memory type must be a byte");
    if (typeof count !== "bigint" || count < 0n || count >= (1n << 64n)) fail("expected counter must be uint64 BigInt");
  }
  const comparisons = decoded.counters.map((row) => {
    const expected = expectedCounters.get(row.memory_type) ?? null;
    return { ...row, expected, matches: expected === null ? null : expected === row.count };
  });
  const reported = new Set(decoded.counters.map((row) => row.memory_type));
  const missing = [...expectedCounters.keys()].filter((kind) => !reported.has(kind)).sort((a, b) => a - b);
  return {
    counter_comparisons: comparisons, missing_memory_types: missing,
    known_failure: Boolean(decoded.programming_errors.length) || comparisons.some((row) => row.matches === false),
    reported_counters_match: comparisons.length ? comparisons.every((row) => row.matches === true) : null,
    has_unknown_subblocks: Boolean(decoded.unknown_subblocks_hex.length),
    transaction_verified: false, flash_verified: false, replay_safe: false,
  };
}
