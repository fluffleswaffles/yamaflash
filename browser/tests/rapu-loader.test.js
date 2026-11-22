import test from "node:test";
import assert from "node:assert/strict";
import { inspectRapuLoader, prepareRapuLoader, planRapuFirstStage } from "../rapu-loader.js";

const root = new Uint8Array(16).fill(0xa5);
function fixture({ delta = 0, duplicate = false, shortSource = false, overlap = false } = {}) {
  const records = [];
  for (const [i, tag] of [0xe2, 0xe3, 0xe9].entries()) {
    const descriptor = new Uint8Array(24);
    const destination = overlap ? 0xc0 : 0xc0 + i * 4;
    descriptor.set([destination >> 8, destination & 255, 0, 4], 20);
    records.push(Uint8Array.of(tag, descriptor.length, ...descriptor));
    const replacementTag = { 226: 228, 227: 229, 233: 234 }[tag];
    const prefix = tag === 0xe9 ? 32 : 20;
    const value = new Uint8Array(prefix + (shortSource ? 3 : 4));
    value.set(root);
    value.fill(i + 1, prefix);
    const record = Uint8Array.of(replacementTag, value.length >> 8, value.length & 255, ...value);
    records.push(record);
    if (duplicate) { records.push(record); }
  }
  const headerSize = 4 + records.reduce((size, record) => size + record.length, 0);
  const data = new Uint8Array(5 + headerSize + 0x100);
  data[0] = 0xb0;
  const view = new DataView(data.buffer);
  view.setUint32(1, headerSize);
  view.setUint32(5, records.length + delta);
  let offset = 9;
  for (const record of records) { data.set(record, offset); offset += record.length; }
  data[offset + 0x14] = 0x4b;
  data.set([0x42, 0x4f], offset + 0x94);
  return data;
}

test("root-specific replacements and markers are offline and leave the source unchanged", () => {
  const data = fixture(), original = data.slice();
  const report = inspectRapuLoader(data);
  assert.equal(report.countMatches, true);
  assert.deepEqual(report.commonReplacementRoots, ["a5".repeat(16)]);
  const prepared = prepareRapuLoader(data, root);
  assert.deepEqual([...prepared.body.slice(0xc0, 0xcc)], [1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
  assert.deepEqual([...prepared.body.slice(0x34, 0x38)], [0x55, 0x4c, 0x4f, 0]);
  assert.equal(new TextDecoder().decode(prepared.body.slice(0x94, 0x9f)), "BOOT_MEDIA1");
  assert.equal(prepared.patches.length, 3);
  assert.equal(prepared.offlineOnly, true);
  assert.equal(prepared.flashVerified, false);
  assert.equal(prepared.loaderSelectionVerified, false);
  assert.deepEqual(data, original);
});

test("declared count discrepancy is reported without parsing the body as metadata", () => {
  const data = fixture({ delta: 1 }), report = inspectRapuLoader(data);
  assert.equal(report.declaredRecordCount, 7);
  assert.equal(report.parsedRecordCount, 6);
  assert.equal(report.countMatches, false);
  assert.equal(prepareRapuLoader(data, root).metadataCountMatches, false);
  assert.throws(() => inspectRapuLoader(fixture({ delta: -1 })), /count/);
});

test("missing/duplicate roots, truncated descriptors, bounds and overlaps fail closed", () => {
  assert.throws(() => prepareRapuLoader(fixture(), new Uint8Array(16).fill(0xff)), /replacement/);
  assert.throws(() => prepareRapuLoader(fixture({ duplicate: true }), root), /ambiguous/);
  assert.throws(() => prepareRapuLoader(fixture({ shortSource: true }), root), /source/);
  assert.throws(() => prepareRapuLoader(fixture({ overlap: true }), root), /overlapping/);
  const data = fixture();
  data[10] = 23;
  assert.throws(() => prepareRapuLoader(data, root));
  const outside = fixture();
  outside.set([0xff, 0xff], 31);
  assert.throws(() => prepareRapuLoader(outside, root), /destination/);
  assert.throws(() => prepareRapuLoader(fixture(), new Uint8Array(20)), /sixteen/);
});

test("matching descriptor roots preserve body bytes", () => {
  const data = fixture(), report = inspectRapuLoader(data);
  for (const record of report.records.filter((r) => [0xe2, 0xe3, 0xe9].includes(r.tag))) { data.set(root, record.dataOffset); }
  const prepared = prepareRapuLoader(data, root, { patchMarkers: false });
  assert.equal(prepared.patches.length, 0);
  assert.deepEqual(prepared.body, data.slice(report.bodyOffset));
});

test("nonzero byte offsets and malformed FG boundaries", () => {
  const data = fixture(), backing = new Uint8Array(data.length + 7);
  backing.set(data, 7);
  assert.equal(inspectRapuLoader(backing.subarray(7)).bodySize, 256);
  for (let length = 0; length < inspectRapuLoader(data).bodyOffset; length++) { assert.throws(() => inspectRapuLoader(data.slice(0, length))); }
  assert.throws(() => inspectRapuLoader(new Uint8Array(9)), /B0/);
  assert.throws(() => inspectRapuLoader([]), /Uint8Array/);
  const bad = fixture();
  new DataView(bad.buffer).setUint32(1, 3);
  assert.throws(() => inspectRapuLoader(bad), /boundary/);
});

test("marker bounds, alternate ULO location and missing root descriptors", () => {
  const data = fixture(), { bodyOffset } = inspectRapuLoader(data);
  data[bodyOffset + 0x14] = 0;
  assert.deepEqual([...prepareRapuLoader(data, root).body.slice(0x14, 0x18)], [0x55, 0x4c, 0x4f, 0]);
  for (const r of inspectRapuLoader(data).records.filter((r) => [0xe2, 0xe3, 0xe9].includes(r.tag))) { data[r.dataOffset + 21] -= 0xc0; }
  assert.throws(() => prepareRapuLoader(data.slice(0, bodyOffset + 20), root), /ULO/);
  assert.throws(() => prepareRapuLoader(data.slice(0, bodyOffset + 0x96), root), /BOOT_MEDIA1/);
  const empty = Uint8Array.of(0xb0, 0, 0, 0, 4, 0, 0, 0, 0);
  assert.throws(() => prepareRapuLoader(empty, root), /no root descriptors/);
  assert.throws(() => prepareRapuLoader(data, root, { patchMarkers: "yes" }), /boolean/);
});

test("OUT57 matches recovered 15168-byte plan", () => {
  const body = new Uint8Array(15168).fill(0x42), plan = planRapuFirstStage(body);
  assert.deepEqual(plan.packets.map((p) => p.payload.length), [4096, 4096, 4096, 2880]);
  assert.deepEqual(plan.packets.map((p) => p.setup.value), [1, 1, 1, 0]);
  assert.deepEqual(plan.packets.map((p) => p.offset), [0, 4096, 8192, 12288]);
  assert.ok(plan.packets.every((p) => p.setup.request === 0x57 && p.setup.index === 0));
  body.fill(0);
  assert.equal(plan.packets[0].payload[0], 0x42);
  plan.packets[0].payload.fill(0);
  assert.equal(plan.packets[1].payload[0], 0x42);
  assert.deepEqual(planRapuFirstStage(new Uint8Array(8192)).packets.map((p) => p.setup.value), [1, 1]);
  assert.equal(plan.exactMultipleTerminationVerified, false);
  assert.throws(() => planRapuFirstStage(new Uint8Array()), /empty/);
});
