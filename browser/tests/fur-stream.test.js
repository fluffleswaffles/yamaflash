import assert from "node:assert/strict";
import test from "node:test";
import { FurFrameAssembler } from "../fur-stream.js";
import { inspectFurControl, localFurReplyByte1 } from "../fur.js";

const control = (status = 0, route = 0x20) => {
  const first = 0x80 | status;
  return Uint8Array.of(first, route, 255 - ((first + route) & 255), 0);
};
function data(payload = [1, 2, 3], route = 0x21) {
  const frame = new Uint8Array(payload.length + 8);
  new DataView(frame.buffer).setUint32(0, frame.length);
  frame.set([1, route, 0], 4);
  frame[7] = 255 - (frame.slice(0, 7).reduce((s, b) => s + b, 0) & 255);
  frame.set(payload, 8);
  return frame;
}
const join = (...frames) => Uint8Array.from(frames.flatMap((f) => [...f]));
function check(frames, expected) {
  assert.deepEqual(frames.map((f) => f.bytes), expected);
  for (const frame of frames) {
    assert.equal(frame.flash_verified, false);
    assert.equal(frame.transaction_verified, false);
    assert.equal(frame.upload_authorized, false);
    if (frame.kind === "control") { assert.deepEqual(frame.control, inspectFurControl(frame.bytes)); }
    else {
      assert.equal(localFurReplyByte1(frame.bytes), frame.route & 0xf0);
      assert.equal(frame.header_checksum_verified, true);
      assert.equal(frame.payload_checksum_verified, false);
    }
  }
}

test("every split point in a mixed control/data stream yields the same ordered frames", () => {
  const expected = [control(), data(), control(1), data([0x80, 0x80, 0, 0, 0x84]), control(127, 0)];
  const stream = join(...expected);
  for (let at = 0; at <= stream.length; at++) {
    const assembler = new FurFrameAssembler();
    const result = [...assembler.push(stream.subarray(0, at)), ...assembler.push(stream.subarray(at))];
    check(result, expected);
    assert.equal(assembler.snapshot.pendingBytes, 0);
    assert.equal(assembler.finish().state, "finished");
  }
});

test("byte-at-a-time, coalesced frames and a partial following frame", () => {
  const expected = [data(new Uint8Array(1024).fill(0x80)), control(), data([0xff])];
  const stream = join(...expected), one = new FurFrameAssembler();
  const result = [];
  for (const byte of stream) result.push(...one.push(Uint8Array.of(byte)));
  check(result, expected);
  one.finish();
  const multiple = new FurFrameAssembler();
  check(multiple.push(stream), expected);
  multiple.finish();
  const partial = new FurFrameAssembler();
  check(partial.push(join(control(), data().slice(0, 5))), [control()]);
  assert.equal(partial.snapshot.pendingBytes, 5);
  assert.equal(partial.snapshot.expectedFrameLength, 11);
  check(partial.push(data().slice(5)), [data()]);
});

test("deterministic arbitrary multiway splits and larger 16-bit lengths", () => {
  const expected = [];
  for (let i = 0; i < 100; i++) { expected.push(i % 3 ? data(new Uint8Array(i * 11 + 1).fill(i), i) : control(i % 128, i)); }
  const stream = join(...expected), assembler = new FurFrameAssembler();
  const frames = [];
  let at = 0, seed = 17;
  while (at < stream.length) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const size = 1 + (seed % 137);
    frames.push(...assembler.push(stream.subarray(at, at + size)));
    at += size;
  }
  check(frames, expected);
  assembler.finish();
});

test("length checked at byte4, full allocation only after a valid byte8 header", () => {
  const frame = data(new Uint8Array(65536));
  const assembler = new FurFrameAssembler();
  assembler.push(frame.subarray(0, 4));
  assert.equal(assembler.snapshot.expectedFrameLength, frame.length);
  assert.equal(assembler.snapshot.bufferCapacity, 8);
  assembler.push(frame.subarray(4, 7));
  assert.equal(assembler.snapshot.bufferCapacity, 8);
  assembler.push(frame.subarray(7, 8));
  assert.equal(assembler.snapshot.bufferCapacity, frame.length);
  check(assembler.push(frame.subarray(8)), [frame]);
  assert.equal(assembler.snapshot.bufferCapacity, 8);
});

test("short/oversized/near-2GiB advertised lengths fail before payload allocation", () => {
  for (const length of [0, 1, 4, 7, 8, 33, 0x7fffffff]) {
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, length);
    const assembler = new FurFrameAssembler({ maxFrameLength: 32 });
    assert.throws(() => assembler.push(header), /length/);
    assert.equal(assembler.snapshot.state, "failed");
    assert.equal(assembler.snapshot.bufferCapacity, 8);
    assert.throws(() => assembler.push(control()), /not open/);
  }
  const exact = data(new Uint8Array(24));
  check(new FurFrameAssembler({ maxFrameLength: 32 }).push(exact), [exact]);
});

test("bad header checksum, protocol or reserved byte permanently fail without resync", () => {
  for (const index of [4, 6, 7]) {
    const bad = data(); bad[index] ^= 1;
    const assembler = new FurFrameAssembler();
    assert.throws(() => assembler.push(join(bad, control(), data())));
    assert.equal(assembler.snapshot.state, "failed");
    assert.equal(assembler.snapshot.pendingBytes, 0);
    assert.throws(() => assembler.push(control()), /not open/);
  }
  for (const [index, value] of [[4, 2], [6, 1]]) {
    const bad = data(); bad[index] = value;
    bad[7] = 255 - (bad.slice(0, 7).reduce((s, b) => s + b, 0) & 255);
    assert.throws(() => new FurFrameAssembler().push(bad), /protocol\/reserved/);
  }
});

test("every corrupted control bit is rejected, never scanned past to a later frame", () => {
  const good = control();
  for (let bit = 0; bit < 32; bit++) {
    const bad = good.slice(); bad[bit >> 3] ^= 1 << (bit & 7);
    const assembler = new FurFrameAssembler();
    assert.throws(() => assembler.push(join(bad, good)));
    assert.equal(assembler.snapshot.state, "failed");
  }
  const zeroChecksum = Uint8Array.of(0x80, 0x7f, 0, 0);
  check(new FurFrameAssembler().push(zeroChecksum), [zeroChecksum]);
});

test("finish rejects every partial frame", () => {
  for (const frame of [control(), data(new Uint8Array(40))]) {
    for (let size = 1; size < frame.length; size++) {
      const assembler = new FurFrameAssembler();
      assert.deepEqual(assembler.push(frame.subarray(0, size)), []);
      assert.deepEqual(assembler.push(new Uint8Array()), []);
      assert.equal(assembler.snapshot.pendingBytes, size);
      assert.throws(() => assembler.finish(), /truncated/);
      assert.equal(assembler.snapshot.state, "failed");
      assert.throws(() => assembler.finish(), /not open/);
    }
  }
  const empty = new FurFrameAssembler();
  assert.deepEqual(empty.push(new Uint8Array()), []);
  assert.equal(empty.finish().state, "finished");
  assert.equal(empty.finish().state, "finished");
  assert.throws(() => empty.push(control()), /not open/);
});

test("input mutation, subarrays, output mutation and later pushes do not alias", () => {
  const original = data(), backing = new Uint8Array(original.length + 9);
  backing.set(original, 7);
  const assembler = new FurFrameAssembler();
  assembler.push(backing.subarray(7, 12));
  backing.fill(0);
  const [first] = assembler.push(original.subarray(5));
  assert.deepEqual(first.bytes, original);
  const second = assembler.push(join(control(), data()));
  first.bytes.fill(0);
  second[0].bytes.fill(0);
  assert.deepEqual(second[1].bytes, data());
  check(assembler.push(join(control(), data())), [control(), data()]);
});

test("chunk/type limits, invalid constructor limits and external invalidation", () => {
  for (const maxFrameLength of [0, 8, -1, true, 1.5, 16 * 1024 * 1024 + 1, Infinity]) {
    assert.throws(() => new FurFrameAssembler({ maxFrameLength }), TypeError);
  }
  for (const maxChunkLength of [0, -1, true, 1.5, Infinity]) {
    assert.throws(() => new FurFrameAssembler({ maxChunkLength }), TypeError);
  }
  const limited = new FurFrameAssembler({ maxChunkLength: 3 });
  assert.throws(() => limited.push(control()), /chunk limit/);
  assert.equal(limited.snapshot.state, "failed");
  const assembler = new FurFrameAssembler();
  assert.throws(() => assembler.push([]), TypeError);
  assert.equal(assembler.snapshot.state, "open");
  assembler.push(data().slice(0, 8));
  assert.equal(assembler.invalidate().state, "failed");
  assert.equal(assembler.snapshot.pendingBytes, 0);
  assert.throws(() => assembler.push(data()), /not open/);
  for (const flag of ["wire_epoch_verified", "transaction_verified", "flash_verified", "upload_authorized", "retry_allowed"]) { assert.equal(assembler.snapshot[flag], false); }
});

test("a failing push exposes none of its locally parsed frames", () => {
  const assembler = new FurFrameAssembler();
  const prior = assembler.push(control());
  const bad = control(); bad[3] = 1;
  assert.throws(() => assembler.push(join(control(1), data(), bad)));
  assert.deepEqual(prior[0].bytes, control());
  assert.equal(assembler.snapshot.state, "failed");
});

test("data header checksum does not authenticate or validate payload contents", () => {
  const frame = data([1, 2, 3]), changed = frame.slice();
  changed[8] ^= 1;
  const [result] = new FurFrameAssembler().push(changed);
  assert.equal(result.header_checksum_verified, true);
  assert.equal(result.payload_checksum_verified, false);
  assert.equal(result.authenticated, false);
  assert.deepEqual(result.bytes, changed);
  assert.notDeepEqual(result.bytes, frame);
});
