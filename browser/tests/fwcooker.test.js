import assert from "node:assert/strict";
import { test } from "node:test";
import { eraseEndForRecord, extractCookerImage, inspectCooker, repackCookerImage } from "../fwcooker.js";

const bytes = async (file) => new Uint8Array(await file.arrayBuffer());
const rofs = (size = 32, tail = 0x12) => {
  const payload = new Uint8Array(size).fill(tail);
  payload.set([0x52, 0x4f, 0x46, 0x53]);
  return payload;
};
function record(payload, { address = 0x1000, marker = 0x54, kind = 0x17 } = {}) {
  const prefix = Uint8Array.of(marker, 1, kind, kind === 0x17 ? 14 : 45);
  const header = new Uint8Array(prefix[3]);
  const view = new DataView(header.buffer);
  const location = kind === 0x17 ? 6 : 37;
  let checksum = 0;
  for (let i = 0; i < payload.length; i += 2) { checksum ^= (payload[i] << 8) | payload[i + 1]; }
  view.setUint16(kind === 0x17 ? 3 : 35, checksum);
  view.setUint32(location, payload.length);
  view.setUint32(location + 4, address);
  const sum = [...prefix.subarray(1), ...header].reduce((total, byte) => total + byte, 0);
  return new Blob([prefix, header, Uint8Array.of(255 - (sum & 255)), payload]);
}
const container = (...records) => new Blob([Uint8Array.of(0xb2, 0, 0, 0, 7, 0, 0, 0, 1, 0xf4, 1, 0x61), ...records]);

test("finds and extracts an image after padding, using only code payloads", async () => {
  const image = rofs(33);
  image[3] = 0x78;
  const file = container(
    record(Uint8Array.of(0xab, 0xcd), { marker: 0x5d, kind: 0x27 }),
    record(new Uint8Array(2)),
    record(Uint8Array.of(0, ...image.subarray(0, 1)), { address: 0x1002 }),
    record(image.subarray(1), { address: 0x1004 }),
  );
  const report = await inspectCooker(file);
  assert.equal(report.firmware_type, "ROFX");
  assert.equal(report.groups.length, 1);
  assert.equal(report.groups[0].image_offset, 3);
  assert.equal(report.groups[0].image_size, image.length);
  assert.equal(report.groups[0].certificate_records.length, 1);
  assert.deepEqual(await bytes(await extractCookerImage(file, 0)), image);
});

test("repack restores padding, fixes block checksums and leaves other bytes alone", async () => {
  const file = container(
    record(Uint8Array.of(0xab, 0xcd), { marker: 0x5d, kind: 0x27 }),
    record(new Uint8Array(2)),
    record(Uint8Array.of(0, ...rofs(65539)), { address: 0x1002 }),
    record(rofs(32, 0x91), { address: 0x20000 }),
  );
  const before = await inspectCooker(file);
  const image = rofs(35, 0x34);
  const output = await repackCookerImage(file, 0, new Blob([image]));
  const after = await inspectCooker(output);
  assert.equal(output.size, file.size);
  assert.equal(after.signature_verified, false);
  assert.deepEqual(after.flash_records.map(({ address, size }) => [address, size]),
    before.flash_records.map(({ address, size }) => [address, size]));
  const [, first, , other] = before.flash_records;
  assert.deepEqual(await bytes(output.slice(0, first.offset)), await bytes(file.slice(0, first.offset)));
  assert.deepEqual(await bytes(output.slice(other.offset)), await bytes(file.slice(other.offset)));
  assert.deepEqual(await bytes(output.slice(first.data_offset, first.data_offset + first.size)), new Uint8Array(2));
  const extracted = await bytes(await extractCookerImage(output, 0));
  assert.deepEqual(extracted.subarray(0, image.length), image);
  assert.ok(extracted.subarray(image.length).every((byte) => byte === 0xff));

  const fullImage = rofs(65539, 0x56);
  const fullOutput = await repackCookerImage(file, 0, new Blob([fullImage]));
  assert.deepEqual(await bytes(await extractCookerImage(fullOutput, 0)), fullImage);
});

test("detects UDA from the FAT boot fields and CORE from block kind", async () => {
  const fat = new Uint8Array(512);
  fat[0] = 0xeb;
  fat[0x0c] = 2;
  fat[0x10] = 2;
  fat[0x12] = 2;
  assert.equal((await inspectCooker(container(record(fat)))).firmware_type, "UDA");
  const core = container(record(Uint8Array.of(1, 2), { marker: 0x5d, kind: 0x28 }), record(rofs()));
  assert.equal((await inspectCooker(core)).firmware_type, "CORE");
  await assert.rejects(repackCookerImage(core, 0, new Blob([rofs()])), /standalone/);
});

test("rejects unknown groups, overlaps, wrong image types and oversized replacements", async () => {
  const file = container(record(rofs()));
  await assert.rejects(extractCookerImage(file), /explicit group index/);
  await assert.rejects(extractCookerImage(file, 1), /no recognized image/);
  await assert.rejects(repackCookerImage(file, 0, new Blob([new Uint8Array(32)])), /type does not match/);
  await assert.rejects(repackCookerImage(file, 0, new Blob([rofs(34)])), /existing image space/);
  const overlap = container(record(rofs()), record(rofs(), { address: 0x1010 }));
  await assert.rejects(repackCookerImage(overlap, 0, new Blob([rofs()])), /contiguous/);
  const otherGroup = container(record(rofs()), record(rofs(), { address: 0xffe }));
  await assert.rejects(repackCookerImage(otherGroup, 0, new Blob([rofs()])), /overlaps/);
});

test("grows a repacked image into new 0x17 records up to maxEnd and parses C8 erase end", async () => {
  const c8 = Uint8Array.of(
    0x01, 0x12, 0x0b, 0x00, 0x03, 0x00,
    0x0c, 0xc8, 0x00, 0x00,
    0x10, 0x7b, 0xff, 0xff,
  );
  const meta = [{ tag: 0xc8, size: c8.length, value_hex: Array.from(c8, (b) => b.toString(16).padStart(2, "0")).join("") }];
  assert.equal(eraseEndForRecord(meta, { asic: 0, memory_type: 3, partition: 0, address: 0x0cc80400 }), 0x107c0000);
  assert.equal(eraseEndForRecord(meta, { asic: 0, memory_type: 3, partition: 1, address: 0x0cc80400 }), 0x107c0000);
  assert.equal(eraseEndForRecord(meta, { asic: 0, memory_type: 3, partition: 0, address: 0x107c0000 }), null);

  // Two contiguous records where the last one is shorter (like stock Nokia ROFS2)
  const file = container(
    record(Uint8Array.of(0xab, 0xcd), { marker: 0x5d, kind: 0x27, address: 0x1000 }),
    record(Uint8Array.of(0, 0, ...rofs(62)), { address: 0x1000 }),
    record(new Uint8Array(16).fill(0x22), { address: 0x1040 }),
  );
  const bigger = rofs(150, 0x77);
  const out = await repackCookerImage(file, 0, new Blob([bigger]), { maxEnd: 0x1200 });
  const after = await inspectCooker(out);
  assert.equal(after.groups[0].code_records.length, 3);
  assert.deepEqual(after.groups[0].code_records.map(({ address, size }) => [address, size]), [
    [0x1000, 64], [0x1040, 64], [0x1080, 64],
  ]);
  const extracted = await bytes(await extractCookerImage(out, 0));
  assert.deepEqual(extracted.subarray(0, bigger.length), bigger);
  assert.ok(extracted.subarray(bigger.length).every((b) => b === 0xff));

  // Rejects growth beyond maxEnd or overlapping a following code group
  await assert.rejects(repackCookerImage(file, 0, new Blob([rofs(600)]), { maxEnd: 0x1200 }), /exceeds existing image space/);
  const blocked = container(
    record(rofs(64), { address: 0x1000 }),
    record(rofs(32), { address: 0x1080 }),
  );
  await assert.rejects(repackCookerImage(blocked, 0, new Blob([rofs(140)]), { maxEnd: 0x2000 }), /overlaps/);
});
