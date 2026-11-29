import assert from "node:assert/strict";
import test from "node:test";
import {
  serializeFlashCommand, serializeMetadataCommand, serializeAlgorithmConfiguration, prepareFurMetadataCommand,
} from "../flash-metadata.js";
import { decodeFurData } from "../fur-data.js";

const hex = (bytes) => bytes === null ? null : Buffer.from(bytes).toString("hex");
const row = (tag, value_hex) => ({ tag, value_hex });
const unhex = (text) => new Uint8Array(Buffer.from(text, "hex"));
const sum = (bytes) => bytes.reduce((s, b) => s + b, 0) & 255;

test("C8/EE map to 50/64 with exact subblocks and no alignment padding", () => {
  for (const [tag, id] of [[0xc8, 0x50], [0xee, 0x64]]) {
    const metadata = [row(0x01, "ignored"), row(tag, "013102aabb")];
    const message = serializeMetadataCommand(metadata, tag);
    assert.equal(hex(message), `${id.toString(16)}013102aabb66`);
    assert.equal(message.length, 7);
    assert.equal(sum(message.subarray(1)), 255);
  }
});

test("C4 replaces only original ASIC, preserves tails and order, combines repeated records", () => {
  const metadata = [row(0xc4, "01aabb"), row(0xc4, "ffee")];
  assert.equal(hex(serializeAlgorithmConfiguration(metadata, 0)), "6702380300aabb380200ee35");
  const asic1 = serializeAlgorithmConfiguration(metadata, 1);
  assert.equal(asic1[4], 1);
  assert.equal(asic1[9], 1);
  assert.equal(sum(asic1.subarray(1)), 255);
  assert.deepEqual(metadata, [row(0xc4, "01aabb"), row(0xc4, "ffee")]);
});

test("absent/zero-count erase or partition and absent C4 produce no command", () => {
  for (const tag of [0xc8, 0xee]) {
    assert.equal(serializeMetadataCommand([], tag), null);
    assert.equal(serializeMetadataCommand([row(tag, "00")], tag), null);
    const omitted = prepareFurMetadataCommand([], { tag });
    assert.equal(omitted.omitted, true);
    assert.equal(omitted.message, null);
    assert.equal(omitted.frame, null);
  }
  assert.equal(serializeAlgorithmConfiguration([], 0), null);
  assert.equal(prepareFurMetadataCommand([], { tag: 0xc4, targetAsic: 0 }).omitted, true);
  assert.throws(() => serializeAlgorithmConfiguration([], undefined), /ASIC/);
  assert.throws(() => serializeMetadataCommand([], 0xc4), /only C8/);
});

test("duplicate C8/EE, missing counts, truncated/extra subblocks and invalid canonical hex fail", () => {
  for (const tag of [0xc8, 0xee]) {
    assert.throws(() => serializeMetadataCommand([row(tag, "00"), row(tag, "00")], tag), /duplicate/);
    for (const value of ["", "01", "0131", "013102aa", "003100", "0131003100", "0", "zz", "01 31 00"]) {
      assert.throws(() => serializeMetadataCommand([row(tag, value)], tag), value);
    }
  }
  assert.throws(() => serializeMetadataCommand([row(0xc8, "00".repeat(65537))], 0xc8), /oversized/);
  assert.throws(() => serializeMetadataCommand([{ tag: 0xc8, value_hex: "00", size: 2 }], 0xc8), /size/);
  assert.throws(() => serializeMetadataCommand([{ tag: 0xc8, value_hex: "00", size: true }], 0xc8), /size/);
  assert.throws(() => serializeMetadataCommand([{ tag: true, value_hex: "00" }], 0xc8), TypeError);
  assert.throws(() => serializeMetadataCommand({}, 0xc8), TypeError);
});

test("C4 size, count and target ASIC bounds are enforced without coercion", () => {
  for (const value of ["", "00", "00".repeat(256), "0x1234", "00a"]) {
    assert.throws(() => serializeAlgorithmConfiguration([row(0xc4, value)], 0));
  }
  for (const target of [-1, 256, true, undefined, "0", 1.5]) {
    assert.throws(() => serializeAlgorithmConfiguration([row(0xc4, "00aa")], target));
  }
  assert.throws(() => serializeAlgorithmConfiguration(Array.from({ length: 256 }, () => row(0xc4, "00aa")), 0), /count/);
  const maximum = serializeAlgorithmConfiguration([row(0xc4, "00" + "aa".repeat(254))], 255);
  assert.equal(maximum[3], 255);
  assert.equal(maximum[4], 255);
  assert.equal(maximum.length, 260);
});

test("generic FLASH message validates every block, count and maximum intrinsic size", () => {
  assert.equal(hex(serializeFlashCommand(0x52)), "5200ff");
  for (const block of [new Uint8Array(), Uint8Array.of(0x31), Uint8Array.of(0x31, 2, 0)]) {
    assert.throws(() => serializeFlashCommand(0x50, [block]));
  }
  assert.throws(() => serializeFlashCommand(0x50, [[0x31, 0]]), TypeError);
  for (const id of [-1, 256, true, 1.5]) assert.throws(() => serializeFlashCommand(id));
  assert.throws(() => serializeFlashCommand(0x50, new Array(256).fill(Uint8Array.of(1, 0))), /count/);
  const block = new Uint8Array(257).fill(0xab); block.set([0x7e, 255]);
  const maximum = serializeFlashCommand(0x50, new Array(255).fill(block));
  assert.equal(maximum.length, 65538);
  assert.equal(sum(maximum.subarray(1)), 255);
  block.fill(0);
  assert.equal(maximum[2], 0x7e);
});

test("unknown subblock IDs, zero-size values and subarray byte offsets are preserved", () => {
  const source = Uint8Array.of(99, 0xfe, 0, 99);
  assert.equal(hex(serializeFlashCommand(0x50, [source.subarray(1, 3)])), "5001fe0000");
  assert.equal(hex(serializeMetadataCommand([row(0xc8, "02fe007e01aa")], 0xc8)), "5002fe007e01aad6");
});

test("FUR wrapping is explicit, bounded and independent from message", () => {
  for (const tag of [0xc8, 0xee, 0xc4]) {
    const metadata = [row(tag, tag === 0xc4 ? "00aa" : "013102aabb")];
    const options = { tag, routeLow: 1, routeHigh: 2, ...(tag === 0xc4 ? { targetAsic: 3 } : {}) };
    const prepared = prepareFurMetadataCommand(metadata, options);
    const decoded = decodeFurData(prepared.frame);
    assert.deepEqual(decoded.message, prepared.message);
    assert.equal(decoded.raw_route, 0x21);
    assert.equal(prepared.omitted, false);
    assert.equal(prepared.usb_requests_sent, 0);
    for (const flag of ["upload_authorized", "erase_ranges_verified", "partition_layout_verified", "firmware_compatibility_verified", "signature_verified", "transaction_verified", "flash_verified", "replay_safe"]){ assert.equal(prepared[flag], false); }
    const originalFrame = prepared.frame.slice();
    prepared.message.fill(0);
    assert.deepEqual(prepared.frame, originalFrame);
    assert.throws(() => prepareFurMetadataCommand(metadata, { ...options, maxFrameLength: originalFrame.length - 1 }), /bounds/);
    assert.equal(prepareFurMetadataCommand(metadata, { ...options, maxFrameLength: originalFrame.length }).frame.length, originalFrame.length);
  }
  assert.throws(() => prepareFurMetadataCommand([row(0xc8, "013100")], { tag: 0xc8 }), /routing/);
  assert.throws(() => prepareFurMetadataCommand([], { tag: 0xc8, targetAsic: 0 }), /only to C4/);
});

test("the MCU erase frame is canonicalised to the vendor frame from the working run", () => {
  const value = "021223000300000400000007ffff000c0000008bffff00dc0000116fffff2e1000003e5fffff192f00030000000003000000000000000a0000000000000002000000640018000000000200000001000000000000000000";
  const command = prepareFurMetadataCommand(
    [{ tag: 0xc8, size: value.length / 2, value_hex: value }],
    { tag: 0xc8, routeLow: 0, routeHigh: 1 },
  );
  assert.equal(hex(command.frame),
    "000000610110008d50021223000300000400000007ffff000c0000008bffff00dc00000bc7ffff2e1000003e5fffff192f00030000000003000000000000000a0000000000000002000000640018000000000002000000010000000000000000c9");
});

test("an erase value with any other geometry is left untouched", () => {
  const value = "01120b0003000cc80000107bffff";
  const command = prepareFurMetadataCommand(
    [{ tag: 0xc8, size: value.length / 2, value_hex: value }],
    { tag: 0xc8, routeLow: 0, routeHigh: 1 },
  );
  assert.match(hex(command.frame), /^00000018011000d65001120b0003000cc80000107bffff81$/);
});
