import assert from "node:assert/strict";
import test from "node:test";
import { parseRapuRomIdentity } from "../rapu-identity.js";

const value = (size, byte) => new Uint8Array(size).fill(byte);
function envelope(records) {
  const out = [0, records.length];
  for (const [tag, bytes] of records) {
    const length = bytes.length + 1;
    out.push(tag, length & 255, length >> 8, ...bytes);
  }
  out[0] = Math.min(out.length, 255);
  return Uint8Array.from(out);
}
const complete = (asicSize = 16) => envelope([ [1, Uint8Array.from({ length: asicSize }, (_, i) => i)], [2, value(4, 0x11)], [2, value(4, 0x22)], [0x12, value(20, 0x33)], [0x13, Uint8Array.of(1, 0)], [0x14, value(16, 0x44)], [0x15, value(8, 0x55)], ]);

test("BEST identity tags decode", () => {
  const result = parseRapuRomIdentity(complete());
  assert.equal(result.identity.asicId, "000102030405060708090a0b0c0d0e0f");
  assert.equal(result.identity.asicSelectionId, "08090a0b0c0d0e0f");
  assert.deepEqual(result.identity.chipIds, ["11".repeat(4), "22".repeat(4)]);
  assert.equal(result.identity.publicId, "33".repeat(20));
  assert.equal(result.identity.asicMode, "0100");
  assert.equal(result.identity.rootIdentifier, "44".repeat(16));
  assert.equal(result.identity.romId, "55".repeat(8));
  assert.equal(result.identityComplete, true);
  assert.equal(result.nonzeroRootIdentifier, true);
  assert.equal(result.trailingHex, "");
  for (const name of ["framingVerified", "hardwareVerified", "romResponseVerified",
    "loaderSelectionVerified", "firmwareCompatibilityVerified", "flashVerified"]) {
    assert.equal(result[name], false);
  }
});

test("20-byte ASIC selection key uses bytes 12..19, not the full ASIC ID", () => {
  assert.equal(parseRapuRomIdentity(complete(20)).identity.asicSelectionId, "0c0d0e0f10111213");
});

test("one-byte ASIC mode decodes without padding", () => {
  const result = parseRapuRomIdentity(envelope([[0x13, Uint8Array.of(1)]]));
  assert.equal(result.identity.asicMode, "01");
});

test("unknown records, empty unknown values, and a 16-bit little-endian length", () => {
  const raw = envelope([[0x99, value(256, 0x7a)]]);
  assert.deepEqual([...raw.slice(2, 5)], [0x99, 1, 1]);
  const result = parseRapuRomIdentity(raw);
  assert.equal(result.records[0].size, 256);
  assert.equal(result.records[0].known, false);
  assert.equal(result.records[0].valueHex, "7a".repeat(256));
  assert.equal(result.identityComplete, false);
  assert.equal(parseRapuRomIdentity(envelope([[0x99, new Uint8Array()]])).records[0].size, 0);
});

test("all truncations fail", () => {
  const raw = complete();
  for (let length = 0; length < raw.length; length++) { assert.throws(() => parseRapuRomIdentity(raw.slice(0, length)), `length ${length}`); }
  const zero = complete(); zero.set([0, 0], 3);
  assert.throws(() => parseRapuRomIdentity(zero), /record length/);
  const overflow = complete(); overflow.set([255, 255], 3);
  assert.throws(() => parseRapuRomIdentity(overflow), /received bytes/);
  const count = complete(); count[1]++;
  assert.throws(() => parseRapuRomIdentity(count), /iteration limit/);
  const limit = complete(); limit[0] = 3;
  assert.throws(() => parseRapuRomIdentity(limit), /iteration limit/);
});

test("ambiguous identities and unsupported known lengths are not accepted", () => {
  for (const [tag, size] of [[1, 8], [2, 3], [0x12, 19], [0x13, 0], [0x13, 3], [0x14, 20], [0x15, 7]]) { assert.throws(() => parseRapuRomIdentity(envelope([[tag, value(size, 1)]])), /length/, `tag ${tag}, size ${size}`); }
  assert.throws(() => parseRapuRomIdentity(envelope([[0x14, value(16, 1)], [0x14, value(16, 1)]])), /duplicate/);
  const zeroRoot = parseRapuRomIdentity(envelope([[0x14, value(16, 0)]]));
  assert.equal(zeroRoot.nonzeroRootIdentifier, false);
  assert.equal(zeroRoot.identityComplete, false);
});

test("tail and byteOffset are preserved; the iteration limit is not asserted to be total length", () => {
  const raw = complete(), backing = new Uint8Array(raw.length + 10);
  backing.set(raw, 7);
  backing.set([0xde, 0xad, 0xbe], raw.length + 7);
  const result = parseRapuRomIdentity(backing.subarray(7));
  assert.equal(result.bytesConsumed, raw.length);
  assert.equal(result.trailingHex, "deadbe");
  assert.equal(result.framingVerified, false);
  const headerOnlyCount = complete(); headerOnlyCount[1] = 1;
  assert.ok(parseRapuRomIdentity(headerOnlyCount).trailingHex.length > 0);
  assert.throws(() => parseRapuRomIdentity([]), /Uint8Array/);
  assert.throws(() => parseRapuRomIdentity(new Uint8Array(769)), /size/);
  assert.throws(() => parseRapuRomIdentity(Uint8Array.of(2, 0)), /empty/);
});
