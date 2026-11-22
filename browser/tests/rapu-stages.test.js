import assert from "node:assert/strict";
import test from "node:test";
import { encodeRapu2cBlock, prepareRapuLaterStages } from "../rapu-stages.js";

test("2C command51 checksums cover only the 64 data bytes and copy their input", () => {
  for (const [data, checksum] of [[new Uint8Array(64), 0xff], [new Uint8Array(64).fill(255), 0x3f], [Uint8Array.from({ length: 64 }, (_, i) => i), 0x1f],]) {
    const encoded = encodeRapu2cBlock(data);
    assert.equal(encoded.length, 66);
    assert.equal(encoded[0], 0x51);
    assert.equal(encoded[65], checksum);
    assert.deepEqual(encoded.slice(1, 65), data);
    const before = encoded.slice(); data.fill(0x91);
    assert.deepEqual(encoded, before);
  }
});

test("2C partial blocks are rejected, not padded or silently truncated", () => {
  for (const length of [0, 1, 63, 65, 128]) {
    assert.throws(() => encodeRapu2cBlock(new Uint8Array(length)), { code: "BLOCK_SIZE" });
  }
  assert.throws(() => encodeRapu2cBlock([]), TypeError);
  const backing = new Uint8Array(70).fill(1);
  assert.equal(encodeRapu2cBlock(backing.subarray(3, 67))[65], 0xbf);
});

test("full-file sizes and hashes are required, not asserted flags or prefix sizes", () => {
  for (const size of [0, 11884, 32351, 32353]) { assert.throws(() => prepareRapuLaterStages(new Uint8Array(size), new Uint8Array(46892)), { code: "REFERENCE_SIZE" }); }
  assert.throws(() => prepareRapuLaterStages(new Uint8Array(32352), new Uint8Array(46892)), { code: "REFERENCE_HASH" });
  assert.throws(() => prepareRapuLaterStages({ verified: true }, []), TypeError);
});
