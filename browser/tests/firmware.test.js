import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { inspectFirmware } from "../firmware.js";

const concat = (...arrays) => new Uint8Array(Buffer.concat(arrays.map((array) => Buffer.from(array))));
const word = (number) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, number, false);
  return bytes;
};
function record({ kind = 0x17, payload = Uint8Array.of(0x12, 0x34, 0xab, 0xcd, 0xff, 0xff),
  address = 0x10005000, marker = 0x54 } = {}) {
  const header = new Uint8Array(kind === 0x17 ? 14 : 45);
  const [selector, location] = kind === 0x17 ? [0, 6] : [32, 37];
  header[selector + 1] = 3;
  let checksum = 0;
  for (let at = 0; at + 1 < payload.length; at += 2) { checksum ^= (payload[at] << 8) | payload[at + 1]; }
  header[selector + 3] = checksum >> 8;
  header[selector + 4] = checksum & 255;
  header.set(word(payload.length), location);
  header.set(word(address), location + 4);
  const prefix = Uint8Array.of(marker, 1, kind, header.length);
  const check = (255 - [...prefix.slice(1), ...header].reduce((a, b) => a + b, 0)) & 255;
  return concat(prefix, header, [check], payload);
}
const container = (body = [], metadata = [], count = 0) => concat([0xb2], word(4 + metadata.length), word(count), metadata, body);
const inspect = (bytes, options) => inspectFirmware(new Blob([bytes]), options);

test("layouts, markers, checksums, SHA-256 and safety flags", async () => {
  for (const kind of [0x17, 0x27, 0x28]) {
    for (const marker of [0x54, 0x56, 0x5d]) {
      const raw = container(record({ kind, marker }));
      const result = await inspect(raw);
      assert.equal(result.sha256, createHash("sha256").update(raw).digest("hex"));
      assert.equal(result.record_count, 1);
      assert.equal(result.payload_bytes, 6);
      assert.equal(result.flash_records[0].payload_xor16, 0x4606);
      assert.equal(result.flash_records[0].address, 0x10005000);
      assert.equal(result.flash_records[0].memory_type, 3);
      assert.equal(result.flash_records[0].header_checksum_verified, true);
      assert.equal(result.signature_verified, false);
      assert.equal(result.firmware_compatibility_verified, false);
      assert.equal(result.state_changing_operations, false);
      assert.equal(result.usb_requests_sent, 0);
    }
  }
});

test("extended TLVs, duplicates, container types, File names", async () => {
  const metadata = [0xee, 0, 3, 97, 98, 99, 0xf4, 1, 120, 0xf4, 1, 121];
  for (const type of [0xb0, 0xb1, 0xb2]) {
    const raw = container([], metadata, 3);
    raw[0] = type;
    const result = await inspectFirmware(new File([raw], "тест.fpsx"));
    assert.equal(result.file, "тест.fpsx");
    assert.equal(result.type, type);
    assert.deepEqual(result.metadata.map((row) => row.tag), [0xee, 0xf4, 0xf4]);
    assert.equal(result.sha256, createHash("sha256").update(raw).digest("hex"));
  }
});

test("every truncated record rejected", async () => {
  const raw = container(record());
  for (let end = 10; end < raw.length; end++) { await assert.rejects(inspect(raw.slice(0, end))); }
});

test("bad metadata stays inside header", async () => {
  for (const raw of [
    [], concat([0xb2], word(3), word(0)),
    container(record(), [], 1), container(record(), [0xee, 0], 1),
    container(record(), [0xf4, 1], 1), container([], [0], 0),
    concat([0xb2], word(1000), word(0)),
  ]) await assert.rejects(inspect(raw));
});

test("corrupt header, payload and trailing bytes rejected", async () => {
  const raw = container(record());
  for (const at of [14, raw.length - 1]) {
    const bad = raw.slice();
    bad[at] ^= 1;
    await assert.rejects(inspect(bad), /checksum|XOR16/);
  }
  await assert.rejects(inspect(concat(raw, [0])));
});

test("unsupported layouts, short header, address overflow and odd payload rejected", async () => {
  for (const [at, value] of [[0, 0], [1, 2], [2, 0x30]]) {
    const body = record();
    body[at] = value;
    await assert.rejects(inspect(container(body)));
  }
  const raw = container();
  raw[0] = 0xa2;
  await assert.rejects(inspect(raw), /supported/);
  await assert.rejects(inspect(container([0x54, 1, 0x17, 1, 0, 0xe6])), /length\/address/);
  await assert.rejects(inspect(container(record({ address: 0xfffffffe }))), /32 bits/);
  await assert.rejects(inspect(container(record({ payload: Uint8Array.of(1) }))), /odd payload/);
  const lastAddress = await inspect(container(record({ address: 0xfffffffa })));
  assert.equal(lastAddress.flash_records[0].address + 6, 2 ** 32);
});

test("payload chunk boundaries and bounded Blob reads", async () => {
  for (const size of [0, 65534, 65536, 65538, 131074]) {
    const payload = new Uint8Array(size).fill(0xab);
    const raw = container(concat(record({ payload }), record()));
    const reads = [];
    class BoundedBlob extends Blob {
      async arrayBuffer() { throw new Error("must not buffer entire input"); }
      slice(start, end) {
        reads.push(end - start);
        return super.slice(start, end);
      }
    }
    const result = await inspectFirmware(new BoundedBlob([raw]));
    assert.equal(result.record_count, 2);
    assert.equal(result.payload_bytes, size + 6);
    assert.equal(result.sha256, createHash("sha256").update(raw).digest("hex"));
    assert.ok(Math.max(...reads) <= 65536);
  }
});

test("abort before and during parsing never returns a verified report", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(inspect(container(record()), { signal: controller.signal }), { name: "AbortError" });
  const during = new AbortController();
  await assert.rejects(inspect(container(record()), {
    signal: during.signal,
    onProgress({ bytesRead }) { if (bytesRead >= 9) { during.abort(); } },
  }), { name: "AbortError" });
});

test("progress is monotonic and ends at EOF", async () => {
  const positions = [];
  const raw = container(record());
  await inspect(raw, { onProgress: ({ bytesRead }) => positions.push(bytesRead) });
  assert.equal(positions.at(-1), raw.length);
  assert.deepEqual(positions, positions.toSorted((a, b) => a - b));
  await assert.rejects(inspectFirmware(new Uint8Array()), /File or Blob/);
  await assert.rejects(inspect(raw, { onProgress: true }), /function/);
});

test("0xf3 (2-byte length) and 0xfa (subtype + 4-byte length) embedded loader metadata stream cleanly", async () => {
  const f3Payload = new Uint8Array(300).fill(0x55);
  const faPayload = new Uint8Array(70000).fill(0xaa);
  const metadata = concat(
    [0xf3, f3Payload.length >> 8, f3Payload.length & 0xff], f3Payload,
    [0xfa, 0x00], word(faPayload.length), faPayload,
    [0xf4, 4, 1, 2, 3, 4],
  );
  const raw = container(record(), metadata, 3);
  const reads = [];
  class BoundedBlob extends Blob {
    async arrayBuffer() { throw new Error("must not buffer entire input"); }
    slice(start, end) {
      reads.push(end - start);
      return super.slice(start, end);
    }
  }
  const result = await inspectFirmware(new BoundedBlob([raw]));
  assert.equal(result.record_count, 1);
  assert.deepEqual(result.metadata.map((row) => [row.tag, row.size]), [
    [0xf3, 300], [0xfa, 70000], [0xf4, 4],
  ]);
  assert.equal(result.metadata[1].subtype, 0);
  assert.equal(result.metadata[1].value_hex, null);
  assert.equal(result.sha256, createHash("sha256").update(raw).digest("hex"));
  assert.ok(Math.max(...reads) <= 65536);
});
