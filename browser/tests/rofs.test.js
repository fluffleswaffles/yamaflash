import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { extractCookerImage, inspectCooker, repackCookerImage } from "../fwcooker.js";
import { buildRofs, deleteRofsPath, listRofs, openRofs, putRofsFile } from "../rofs.js";

function fixture({ extension = false, checksum = 0 } = {}) {
  const bytes = new Uint8Array(152);
  const data = new DataView(bytes.buffer), base = extension ? 0x400000 : 0;
  const u16 = (offset, value) => data.setUint16(offset, value, true);
  const u32 = (offset, value) => data.setUint32(offset, value, true);
  bytes.set([82, 79, 70, extension ? 120 : 83, 48]);
  u16(6, 0x200);
  u32(8, base + 48);
  u32(12, 20);
  u32(16, base + 68);
  u32(20, 80);
  u32(36, bytes.length);
  u32(40, checksum);
  u32(44, 1024);
  u16(48, 12);
  bytes[50] = 0xff;
  bytes[51] = 12;
  u32(52, base + 68);
  u32(56, 78);
  u16(62, 2);
  u16(66, 10);
  for (const [at, name, address] of [[68, "a.txt", base + 148], [108, "b.tx", extension ? base - 4 : 0xffffffff]]) {
    u16(at, 40);
    bytes[at + 18] = 30;
    bytes[at + 19] = 1;
    bytes[at + 28] = 0xff;
    bytes[at + 29] = name.length;
    u32(at + 20, 3);
    u32(at + 24, address);
    for (let i = 0; i < name.length; i++) { u16(at + 30 + i * 2, name.charCodeAt(i)); }
  }
  bytes.set([97, 98, 99, 0xff], 148);
  return bytes;
}

function fpsx(image) {
  const bytes = new Uint8Array(512).fill(0xff);
  bytes.set(image);
  const header = Uint8Array.of(0x54, 1, 0x17, 14, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 16, 0, 0);
  let xor = 0;
  for (let i = 0; i < bytes.length; i += 2) { xor ^= (bytes[i] << 8) | bytes[i + 1]; }
  new DataView(header.buffer).setUint16(7, xor);
  header[18] = 255 - (header.subarray(1).reduce((sum, byte) => sum + byte, 0) & 255);
  return new Blob([Uint8Array.of(0xb2, 0, 0, 0, 4, 0, 0, 0, 0), header, bytes]);
}

test("edits and rebuilds the ROFS inside a checked FPSX", async () => {
  const source = fpsx(fixture());
  const tree = await openRofs(await extractCookerImage(source, 0));
  assert.deepEqual(listRofs(tree).map(({ path, kind }) => [path, kind]), [["/a.txt", "file"], ["/b.tx", "hidden"]]);
  deleteRofsPath(tree, "B.TX");
  await putRofsFile(tree, "/A.txt", new Blob(["replacement"]));
  await putRofsFile(tree, "\\data\\nested\\new.txt", new Blob(["new"]));
  const output = await repackCookerImage(source, 0, buildRofs(tree));
  assert.equal(output.size, source.size);
  const rebuilt = await openRofs(await extractCookerImage(output, 0));
  assert.deepEqual(listRofs(rebuilt).map(({ path }) => path), ["/data", "/data/nested", "/data/nested/new.txt", "/a.txt"]);
  assert.equal(await rebuilt.root.children.get("a.txt").data.text(), "replacement");
  assert.equal(await rebuilt.root.children.get("data").children.get("nested").children.get("new.txt").data.text(), "new");
  deleteRofsPath(rebuilt, "/data");
  assert.deepEqual(listRofs(await openRofs(buildRofs(rebuilt))).map(({ path }) => path), ["/a.txt"]);
});

test("ROFx keeps existing external references and writes sorted word offsets", async () => {
  const tree = await openRofs(new Blob([fixture({ extension: true })]));
  await putRofsFile(tree, "/A-early", new Blob(["extra"]));
  const result = buildRofs(tree);
  const rebuilt = await openRofs(result);
  assert.equal(rebuilt.adjustment, 0x400000);
  assert.equal(rebuilt.root.children.get("b.tx").address, 0x3ffffc);
  assert.equal(rebuilt.root.children.get("b.tx").kind, "reference");
  const data = new DataView(await result.arrayBuffer());
  assert.deepEqual([64, 66, 68].map((offset) => data.getUint16(offset, true)), [0, 11, 21]);
});

test("preserves identical hidden entries and Nokia's unpadded last-entry sizes", async () => {
  const source = fixture();
  source.copyWithin(68, 108, 148);
  const tree = await openRofs(new Blob([source]));
  assert.deepEqual(listRofs(tree).map(({ path }) => path), ["/b.tx"]);
  await putRofsFile(tree, "/data/note", new Blob(["test"]));
  const result = buildRofs(tree);
  const data = new DataView(await result.arrayBuffer());
  const rootSize = data.getUint16(48, true), child = data.getUint32(60 + 24, true);
  assert.equal(rootSize, 50);
  assert.equal(data.getUint16(60, true), 40);
  assert.equal(data.getUint16(48 + rootSize + 2, true), 2);
  assert.equal(data.getUint32(52 + 4, true), 78);
  assert.equal(data.getUint32(60 + 20, true), data.getUint16(child, true));
  assert.equal((await openRofs(result)).root.children.get("b.tx").copies, 2);
});

test("entries carry each file's first 16 bytes as its UIDs, short files padded with 0xff", async () => {
  const tree = await openRofs(new Blob([fixture()]));
  const rsc = Uint8Array.of(0x6b, 0x4a, 0x1f, 0x10, 0x21, 0x80, 0x1f, 0x10, 0x95, 0, 0, 0xe1, 1, 2, 3, 4, 5, 6);
  await putRofsFile(tree, "/a.txt", new Blob([rsc]));
  await putRofsFile(tree, "/v", new Blob(["4\n"]));
  const rebuilt = await openRofs(buildRofs(tree));
  assert.deepEqual(rebuilt.root.children.get("a.txt").raw.subarray(2, 18), rsc.subarray(0, 16));
  assert.deepEqual(rebuilt.root.children.get("v").raw.subarray(2, 18), Uint8Array.of(0x34, 0x0a, ...Array(14).fill(0xff)));
});

test("rejects broken images, invalid paths and builds outside capacity", async () => {
  const bad = fixture();
  bad[52] = 0xff;
  await assert.rejects(openRofs(new Blob([bad])), /file table address/);
  const tree = await openRofs(new Blob([fixture()]));
  await assert.rejects(putRofsFile(tree, "/../escape", new Blob()), /invalid image path/);
  await assert.rejects(putRofsFile(tree, "/a.txt/child", new Blob()), /parent path/);
  await putRofsFile(tree, "large.bin", new Blob([new Uint8Array(1024)]));
  assert.throws(() => buildRofs(tree), /available space/);
  const checksummed = await openRofs(new Blob([fixture({ checksum: 1 })]));
  assert.throws(() => buildRofs(checksummed), /nonzero ROFS checksum/);
});

const firmwareDir = process.env.ROFS_FIRMWARE_DIR;
test("edits local Nokia ROFS firmware fixtures", { skip: !firmwareDir }, async (t) => {
  const files = (await readdir(firmwareDir, { recursive: true, withFileTypes: true }))
    .filter((file) => file.isFile() && /rofs\d*\.fpsx$/i.test(file.name));
  assert.ok(files.length, "expected ROFS FPSX files in ROFS_FIRMWARE_DIR");
  for (const file of files) {
    await t.test(join(file.parentPath, file.name), async () => {
      const source = new Blob([await readFile(join(file.parentPath, file.name))]);
      const report = await inspectCooker(source), group = report.groups.find(({ repack_error }) => !repack_error);
      assert.ok(group, "expected a standalone repackable group");
      const tree = await openRofs(await extractCookerImage(source, group.index));
      const before = listRofs(tree), removed = before.find(({ kind }) => kind === "file");
      if (removed) { deleteRofsPath(tree, removed.path); }
      const name = "yamaflash-test.txt", payload = "offline test";
      await putRofsFile(tree, name, new Blob([payload]));
      const output = await repackCookerImage(source, group.index, buildRofs(tree, { limit: group.image_size }));
      const rebuilt = await openRofs(await extractCookerImage(output, group.index));
      const expected = before.filter(({ path }) => path !== removed?.path).map(({ path, kind }) => `${path}:${kind}`);
      assert.deepEqual(listRofs(rebuilt).map(({ path, kind }) => `${path}:${kind}`).sort(), [...expected, `/${name}:file`].sort());
      assert.equal(await rebuilt.root.children.get(name).data.text(), payload);
    });
  }
});
