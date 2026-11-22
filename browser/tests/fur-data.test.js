import assert from "node:assert/strict";
import test from "node:test";
import { decodeFurData, decodeStatusMessage, decodeFurStatus, assessStatus } from "../fur-data.js";
import { FurFrameAssembler } from "../fur-stream.js";

const unhex = (text) => new Uint8Array(Buffer.from(text, "hex"));
const hex = (bytes) => Buffer.from(bytes).toString("hex");
function message(blocks = []) {
  const body = [blocks.length, ...blocks.flatMap((block) => [...block])];
  return Uint8Array.of(0xc2, ...body, 255 - (body.reduce((s, b) => s + b, 0) & 255));
}
function counters(entries = [], prefix = [0xab, 0xcd]) {
  const block = new Uint8Array(4 + entries.length * 9);
  block.set([0x5a, block.length - 2, ...prefix]);
  const view = new DataView(block.buffer);
  for (const [i, [kind, count]] of entries.entries()) {
    block[4 + i * 9] = kind;
    view.setBigUint64(5 + i * 9, count);
  }
  return block;
}
function frame(payload, protocol = 1, route = 0x21, reserved = 0) {
  const bytes = new Uint8Array(8 + payload.length);
  new DataView(bytes.buffer).setUint32(0, bytes.length);
  bytes.set([protocol, route, reserved], 4);
  bytes[7] = 255 - (bytes.slice(0, 7).reduce((s, b) => s + b, 0) & 255);
  bytes.set(payload, 8);
  return bytes;
}
const error = unhex("160f0107081020304011223344aabbccdd");
const nand = unhex("150f01abcd000000020000000300000004");

test("FUR data exposes routing and copies payload without claiming payload integrity", () => {
  const raw = frame(message([error])), result = decodeFurData(raw);
  assert.equal(result.protocol, 1);
  assert.equal(result.route_low, 1);
  assert.equal(result.route_high, 2);
  assert.equal(result.raw_route, 0x21);
  assert.equal(result.reserved, 0);
  assert.deepEqual(result.message, message([error]));
  assert.equal(result.header_checksum_verified, true);
  assert.equal(result.payload_checksum_verified, false);
  raw.fill(0);
  assert.deepEqual(result.message, message([error]));
});

test("fixed STATUS vector: NAND words and offending/expected/detected contents", () => {
  const raw = message([nand, error]);
  assert.equal(hex(raw), "c202150f01abcd000000020000000300000004160f0107081020304011223344aabbccddca");
  const decoded = decodeStatusMessage(raw), n = decoded.nand_status[0], e = decoded.programming_errors[0];
  assert.deepEqual([n.asic, n.opaque_selector_hex, n.bad_blocks, n.additional_bad_blocks, n.correctable_ecc_failures],
    [1, "abcd", 2, 3, 4]);
  assert.deepEqual([e.asic, e.error_type, e.error_specifier, e.offending_address, e.expected_content, e.detected_content],
    [1, 7, 8, 0x10203040, 0x11223344, 0xaabbccdd]);
  assert.equal(assessStatus(decoded, new Map()).known_failure, true);
  assert.equal(decoded.flash_verified, false);
});

test("uint64 counters remain exact BigInt, including values beyond JS safe integer", () => {
  const entries = [[0, 0n], [1, 0x1122334455667788n], [4, (1n << 64n) - 1n], [254, (1n << 53n) + 1n]];
  const decoded = decodeStatusMessage(message([counters(entries)]));
  assert.equal(decoded.counter_prefix_hex, "abcd");
  assert.deepEqual(decoded.counters.map((r) => [r.memory_type, r.count]), entries);
  assert.deepEqual(decoded.counters.map((r) => r.memory_name), ["NOR", "NAND", "MMC", "UNKNOWN"]);
  const assessed = assessStatus(decoded, new Map(entries));
  assert.equal(assessed.reported_counters_match, true);
  assert.equal(assessed.flash_verified, false);
  const mismatch = assessStatus(decoded, new Map([[0, 1n], [5, 7n]]));
  assert.equal(mismatch.known_failure, true);
  assert.deepEqual(mismatch.missing_memory_types, [5]);
  assert.equal(mismatch.counter_comparisons[1].matches, null);
});

test("unknown blocks, extensions and NAND sentinel are preserved, not treated as success", () => {
  const sentinel = nand.slice();
  sentinel.fill(255, 5, 9);
  const extended = Uint8Array.from([...error, 0xaa, 0xbb]); extended[1] += 2;
  const decoded = decodeStatusMessage(message([sentinel, extended, unhex("7e02abcd")]));
  assert.equal(decoded.nand_status[0].host_skips_display, true);
  assert.equal(decoded.programming_errors[0].extension_hex, "aabb");
  assert.deepEqual(decoded.unknown_subblocks_hex, ["7e02abcd"]);
  assert.equal(assessStatus(decoded, new Map()).has_unknown_subblocks, true);
  const empty = assessStatus(decodeStatusMessage(message()), new Map([[4, 1n]]));
  assert.equal(empty.reported_counters_match, null);
  assert.deepEqual(empty.missing_memory_types, [4]);
  const matchingWithError = assessStatus(decodeStatusMessage(message([error, counters([[4, 10n]])])), new Map([[4, 10n]]));
  assert.equal(matchingWithError.reported_counters_match, true);
  assert.equal(matchingWithError.known_failure, true);
});

test("STATUS subblock headers, values, duplicate counters and memory kinds fail closed", () => {
  for (const block of [unhex("150100"), unhex("160100"), unhex("5a0100"), unhex("5a03000000")]) {
    assert.throws(() => decodeStatusMessage(message([block])));
  }
  assert.throws(() => decodeStatusMessage(message([counters(), counters()])), /duplicate counter subblock/);
  assert.throws(() => decodeStatusMessage(message([counters([[4, 0n], [4, 1n]])])), /duplicate memory/);
  for (const body of [[1], [1, 0x7e], [1, 0x7e, 2, 0], [0, 0x7e, 0]]) {
    const raw = Uint8Array.of(0xc2, ...body, 255 - (body.reduce((s, b) => s + b, 0) & 255));
    assert.throws(() => decodeStatusMessage(raw), /subblock|exhaust/);
  }
});

test("every STATUS truncation, single-bit corruption and trailing byte fails", () => {
  const valid = message([counters([[4, 123n]])]);
  for (let size = 0; size < valid.length; size++) { assert.throws(() => decodeStatusMessage(valid.slice(0, size))); }
  for (let bit = 0; bit < valid.length * 8; bit++) {
    const bad = valid.slice(); bad[bit >> 3] ^= 1 << (bit & 7);
    assert.throws(() => decodeStatusMessage(bad));
  }
  assert.throws(() => decodeStatusMessage(Uint8Array.from([...valid, 0])));
  assert.throws(() => decodeStatusMessage([]), TypeError);
});

test("FUR bounds, checksum, discriminator and supported protocols", () => {
  const valid = frame(message());
  for (let size = 0; size < valid.length; size++) { assert.throws(() => decodeFurData(valid.slice(0, size))); }
  for (const at of [0, 3, 4, 5, 6, 7]) {
    const bad = valid.slice(); bad[at] ^= 1;
    assert.throws(() => decodeFurData(bad));
  }
  assert.throws(() => decodeFurData(frame(message(), 2)), /protocol/);
  assert.throws(() => decodeFurData(valid, { maxFrameLength: 10 }));
  assert.throws(() => decodeFurData(valid, { maxFrameLength: Infinity }), TypeError);
  assert.throws(() => decodeFurData([]), TypeError);
  assert.equal(decodeFurData(frame(new Uint8Array(), 0)).message.length, 0);
});

test("nested STATUS requires protocol1/reserved0 and never dispatches unknown messages", () => {
  const raw = frame(message([error]));
  const decoded = decodeFurStatus(raw);
  assert.equal(decoded.status.programming_errors.length, 1);
  assert.equal(decoded.upload_authorized, false);
  assert.equal(decodeFurData(frame(message(), 0, 0x21, 7)).reserved, 7);
  assert.throws(() => decodeFurStatus(frame(message(), 0)), /envelope profile/);
  assert.throws(() => decodeFurStatus(frame(message(), 1, 0x21, 7)), /envelope profile/);
  assert.throws(() => decodeFurStatus(frame(unhex("c300ff"))), /STATUS/);
  assert.throws(() => decodeFurStatus(frame(new Uint8Array())), /STATUS/);
  const assembler = new FurFrameAssembler();
  const result = [...assembler.push(raw.slice(0, 5)), ...assembler.push(raw.slice(5))];
  assert.equal(decodeFurStatus(result[0].bytes).status.programming_errors[0].error_type, 7);
});

test("subarray byte offsets and explicit expected-counter validation", () => {
  const raw = frame(message([counters([[4, (1n << 64n) - 1n]])]));
  const backing = new Uint8Array(raw.length + 7); backing.set(raw, 7);
  const decoded = decodeFurStatus(backing.subarray(7)).status;
  assert.equal(decoded.counters[0].count, (1n << 64n) - 1n);
  for (const map of [new Map([[-1, 0n]]), new Map([[256, 0n]]), new Map([[true, 0n]]),
    new Map([[4, -1n]]), new Map([[4, 1n << 64n]]), new Map([[4, 1]])]) {
    assert.throws(() => assessStatus(decoded, map));
  }
  assert.throws(() => assessStatus(decoded, {}), TypeError);
});
