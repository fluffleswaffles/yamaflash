import assert from "node:assert/strict";
import test from "node:test";
import { serializeFlashProgrammingRecord, serializeFurData, prepareFurProgrammingRecord } from "../flash-record.js";
import { decodeFurData } from "../fur-data.js";
import { FurFrameAssembler } from "../fur-stream.js";

const hex = (value) => Buffer.from(value).toString("hex");
const sum = (bytes) => bytes.reduce((s, b) => s + b, 0) & 255;
function record({ kind = 0x17, marker = 0x54, size = kind === 0x17 ? 14 : 45,
  payload = Uint8Array.of(0x12, 0x34), address = 0x10005000 } = {}) {
  const header = new Uint8Array(size).fill(0xa6);
  const location = kind === 0x17 ? 6 : 37, checkAt = kind === 0x17 ? 3 : 35;
  const view = new DataView(header.buffer);
  view.setUint32(location, payload.length);
  view.setUint32(location + 4, address);
  let xor = 0;
  for (let i = 0; i + 1 < payload.length; i += 2) { xor ^= (payload[i] << 8) | payload[i + 1]; }
  view.setUint16(checkAt, xor);
  const raw = new Uint8Array(5 + size + payload.length);
  raw.set([marker, 1, kind, size]); raw.set(header, 4);
  raw[4 + size] = 255 - sum(raw.subarray(1, 4 + size));
  raw.set(payload, 5 + size);
  return raw;
}

test("all record kinds, markers and four padding residues preserve the original checked header", () => {
  for (const kind of [0x17, 0x27, 0x28]) for (const marker of [0x54, 0x56, 0x5d]) {
    const base = kind === 0x17 ? 14 : 45;
    for (let size = base; size < base + 4; size++) {
      const source = record({ kind, marker, size });
      const message = serializeFlashProgrammingRecord(source);
      const end = size + 5, aligned = Math.ceil(end / 4) * 4;
      assert.deepEqual(message.slice(0, end), source.slice(0, end));
      assert.equal(sum(message.subarray(1, end)), 255);
      assert.deepEqual(message.slice(end, aligned), new Uint8Array(aligned - end));
      assert.deepEqual(message.slice(aligned), source.slice(end));
      const prepared = prepareFurProgrammingRecord(source, { routeLow: 2, routeHigh: 3 });
      assert.equal(prepared.padding_bytes, aligned - end);
      assert.equal(prepared.payload_xor16, 0x1234);
      assert.equal(prepared.address, 0x10005000);
    }
  }
});

test("known FUR routing vector and all nibble pairs round trip", () => {
  assert.equal(hex(serializeFurData(Uint8Array.of(0x54, 1), { routeLow: 2, routeHigh: 3 })),
    "0000000a013200c25401");
  const message = serializeFlashProgrammingRecord(record());
  for (let low = 0; low < 16; low++) for (let high = 0; high < 16; high++) {
    const raw = serializeFurData(message, { routeLow: low, routeHigh: high });
    const decoded = decodeFurData(raw);
    assert.equal(decoded.route_low, low);
    assert.equal(decoded.route_high, high);
    assert.equal(decoded.reserved, 0);
    assert.deepEqual(decoded.message, message);
  }
});

test("complete serialized programming frame survives byte-fragmented assembly; never permits writing", () => {
  const prepared = prepareFurProgrammingRecord(record({ kind: 0x28, size: 67 }), { routeLow: 1, routeHigh: 2 });
  const assembler = new FurFrameAssembler(), frames = [];
  for (const byte of prepared.frame) frames.push(...assembler.push(Uint8Array.of(byte)));
  assembler.finish();
  assert.equal(frames.length, 1);
  assert.deepEqual(decodeFurData(frames[0].bytes).message, prepared.message);
  assert.equal(prepared.offline_only, true);
  assert.equal(prepared.usb_requests_sent, 0);
  for (const flag of ["upload_authorized", "signature_verified", "firmware_compatibility_verified",
    "transaction_verified", "flash_verified", "replay_safe"]) assert.equal(prepared[flag], false);
});

test("truncations, trailing bytes, unknown/multiple subblocks, bad header checksum and XOR16 fail", () => {
  const source = record({ payload: Uint8Array.of(0x12, 0x34, 0xab, 0xcd) });
  for (let size = 0; size < source.length; size++) { assert.throws(() => serializeFlashProgrammingRecord(source.slice(0, size))); }
  assert.throws(() => serializeFlashProgrammingRecord(Uint8Array.from([...source, 0])));
  assert.throws(() => serializeFlashProgrammingRecord(serializeFlashProgrammingRecord(source)), /length mismatch/);
  for (const [at, value] of [[0, 0x55], [1, 0], [1, 2], [2, 0x19], [3, 13]]) {
    const bad = source.slice(); bad[at] = value;
    assert.throws(() => serializeFlashProgrammingRecord(bad));
  }
  const headerBad = source.slice(); headerBad[4] ^= 1;
  assert.throws(() => serializeFlashProgrammingRecord(headerBad), /header checksum/);
  const payloadBad = source.slice(); payloadBad[payloadBad.length - 1] ^= 1;
  assert.throws(() => serializeFlashProgrammingRecord(payloadBad), /XOR16/);
  assert.throws(() => serializeFlashProgrammingRecord(record({ payload: Uint8Array.of(1) })), /odd payload/);
  assert.throws(() => serializeFlashProgrammingRecord([]), TypeError);
});

test("declared payload lengths and conservative address bounds are checked", () => {
  const bad = record();
  new DataView(bad.buffer).setUint32(10, 0xffffffff);
  bad[18] = 255 - sum(bad.subarray(1, 18));
  assert.throws(() => serializeFlashProgrammingRecord(bad), /length mismatch/);
  assert.throws(() => serializeFlashProgrammingRecord(record({ address: 0xffffffff })), /address range/);
  assert.doesNotThrow(() => serializeFlashProgrammingRecord(record({ address: 0xfffffffe })));
  const empty = prepareFurProgrammingRecord(record({ payload: new Uint8Array() }), { routeLow: 0, routeHigh: 0 });
  assert.equal(empty.payload_size, 0);
  assert.equal(empty.payload_xor16, 0);
});

test("limits include padding and envelope; boundary values are inclusive", () => {
  const source = record(), message = serializeFlashProgrammingRecord(source);
  assert.equal(source.length, 21); assert.equal(message.length, 22);
  assert.throws(() => serializeFlashProgrammingRecord(source, { maxMessageLength: 20 }), /limit/);
  assert.throws(() => serializeFlashProgrammingRecord(source, { maxMessageLength: 21 }), /aligned/);
  assert.equal(serializeFlashProgrammingRecord(source, { maxMessageLength: 22 }).length, 22);
  assert.throws(() => prepareFurProgrammingRecord(source, { routeLow: 0, routeHigh: 0, maxFrameLength: 29 }), /aligned/);
  assert.equal(prepareFurProgrammingRecord(source, { routeLow: 0, routeHigh: 0, maxFrameLength: 30 }).frame.length, 30);
  assert.throws(() => serializeFurData(message, { routeLow: 0, routeHigh: 0, maxFrameLength: 29 }), /bounds/);
  for (const limit of [0, -1, true, 1.5, Infinity, 16 * 1024 * 1024 + 1]) {
    assert.throws(() => serializeFlashProgrammingRecord(source, { maxMessageLength: limit }), TypeError);
    assert.throws(() => serializeFurData(message, { routeLow: 0, routeHigh: 0, maxFrameLength: limit }), TypeError);
  }
});

test("routing is explicit, no boolean/fraction/string nibbles, only protocol0/1", () => {
  for (const bad of [undefined, null, -1, 16, true, 1.5, "1"]) {
    assert.throws(() => serializeFurData(Uint8Array.of(1), { routeLow: bad, routeHigh: 0 }));
    assert.throws(() => serializeFurData(Uint8Array.of(1), { routeLow: 0, routeHigh: bad }));
  }
  for (const protocol of [-1, 2, true, "1"]) {
    assert.throws(() => serializeFurData(Uint8Array.of(1), { routeLow: 0, routeHigh: 0, protocol }));
  }
  assert.equal(decodeFurData(serializeFurData(Uint8Array.of(1), { routeLow: 0, routeHigh: 0, protocol: 0 })).protocol, 0);
  assert.throws(() => serializeFurData(new Uint8Array(), { routeLow: 0, routeHigh: 0 }), /empty/);
});

test("subarray offsets, input immutability and message/frame ownership", () => {
  const source = record(), original = source.slice(), backing = new Uint8Array(source.length + 7);
  backing.set(source, 7);
  const result = prepareFurProgrammingRecord(backing.subarray(7), { routeLow: 0, routeHigh: 0 });
  assert.deepEqual(source, original);
  assert.deepEqual(backing.subarray(7), original);
  const before = result.frame.slice();
  source.fill(0); backing.fill(0); result.message.fill(0);
  assert.deepEqual(result.frame, before);
});
