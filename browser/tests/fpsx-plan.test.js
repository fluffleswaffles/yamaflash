import assert from "node:assert/strict";
import test from "node:test";
import { FpsxRecordPlanner } from "../fpsx-plan.js";
import { prepareFurProgrammingRecord } from "../flash-record.js";

function record({ kind = 0x17, asic = 0, memory = 4, length = 2, address = 0x10005000 } = {}) {
  const size = kind === 0x17 ? 14 : kind === 0x27 ? 45 : 67;
  const selector = kind === 0x17 ? 0 : 32, location = kind === 0x17 ? 6 : 37;
  const header = new Uint8Array(size), payload = Uint8Array.from({ length }, (_, i) => i & 255);
  header.set([asic, memory], selector);
  const view = new DataView(header.buffer);
  view.setUint32(location, length); view.setUint32(location + 4, address);
  let xor = 0;
  for (let i = 0; i + 1 < length; i += 2) { xor ^= (payload[i] << 8) | payload[i + 1]; }
  view.setUint16(selector + 3, xor);
  const raw = new Uint8Array(size + 5 + length);
  raw.set([0x54, 1, kind, size]); raw.set(header, 4);
  raw[size + 4] = 255 - (raw.subarray(1, size + 4).reduce((s, b) => s + b, 0) & 255);
  raw.set(payload, size + 5);
  return raw;
}
class TrackedBlob extends Blob {
  reads = [];
  hook;
  short = false;
  slice(start, end) {
    this.reads.push([start, end]);
    const part = super.slice(start, end), read = part.arrayBuffer.bind(part);
    part.arrayBuffer = async () => {
      const buffer = await read();
      await this.hook?.(start, end);
      return this.short ? buffer.slice(0, Math.max(0, buffer.byteLength - 1)) : buffer;
    };
    return part;
  }
  async arrayBuffer() { throw new Error("whole-file read forbidden"); }
}
const options = { routeLow: 1, routeHigh: 2 };
const selection = (file, raw, offset = 0) => ({ file, offset, length: raw.length });
async function collect(plan) {
  const rows = [];
  for await (const row of plan) rows.push(row);
  return rows;
}

test("explicit selection order, duplicate records and counters grouped by ASIC/memory", async () => {
  const a = record({ asic: 2, memory: 4, length: 4 });
  const b = record({ kind: 0x27, asic: 1, memory: 1, length: 6 });
  const c = record({ kind: 0x28, asic: 2, memory: 4, length: 8 });
  const file = new TrackedBlob([a, b, c]), second = new TrackedBlob([b]);
  const selections = [selection(file, c, a.length + b.length), selection(second, b),
    selection(file, a), selection(file, a)];
  const plan = new FpsxRecordPlanner(selections, options);
  const rows = await collect(plan);
  assert.deepEqual(rows.map((r) => [r.index, r.offset, r.kind]), [
    [0, a.length + b.length, 0x28], [1, 0, 0x27], [2, 0, 0x17], [3, 0, 0x17],
  ]);
  assert.deepEqual(plan.snapshot.counters.map((r) => [r.asic, r.memory_type, r.count]), [
    [1, 1, 6n], [2, 4, 16n],
  ]);
  assert.equal(plan.snapshot.state, "completed");
  assert.equal(plan.snapshot.preparedRecords, 4);
  assert.equal(plan.snapshot.bytesRead, BigInt(c.length + b.length + 2 * a.length));
  assert.equal(plan.snapshot.bytesRead, plan.snapshot.totalBytes);
  assert.deepEqual(rows[0].frame, prepareFurProgrammingRecord(c, options).frame);
  assert.deepEqual(rows[1].frame, prepareFurProgrammingRecord(b, options).frame);
  assert.deepEqual(rows[2].frame, prepareFurProgrammingRecord(a, options).frame);
  assert.equal(file.reads[0][0], a.length + b.length);
  for (const flag of ["upload_authorized", "flash_verified", "transaction_verified", "runtime_order_verified", "replay_safe"]) {
    assert.equal(plan.snapshot[flag], false);
  }
});

test("Blob reads stay inside selected range and at most chunkSize, never reading an entire file", async () => {
  const raw = record({ length: 131074 });
  const file = new TrackedBlob([new Uint8Array(17), raw, new Uint8Array(29)]);
  const plan = new FpsxRecordPlanner([selection(file, raw, 17)], options);
  const [result] = await collect(plan);
  assert.equal(result.payload_size, 131074);
  assert.ok(file.reads.every(([start, end]) => start >= 17 && end <= 17 + raw.length && end - start <= 65536));
  assert.equal(file.reads.reduce((total, [start, end]) => total + end - start, 0), raw.length);
  const tiny = new TrackedBlob([record()]);
  await collect(new FpsxRecordPlanner([selection(tiny, record())], { ...options, chunkSize: 1 }));
  assert.ok(tiny.reads.every(([start, end]) => end - start === 1));
});

test("selection descriptors are snapshotted, progress/counter snapshots and frames do not alias", async () => {
  const a = record({ length: 4 }), b = record({ memory: 1, length: 6 });
  const file = new TrackedBlob([a, b]), selections = [selection(file, a), selection(file, b, a.length)];
  const progress = [], plan = new FpsxRecordPlanner(selections, { ...options, onProgress: (p) => progress.push(p) });
  selections[0].offset = a.length; selections.pop();
  const iterator = plan.records(), first = (await iterator.next()).value;
  plan.snapshot.counters[0].count = 999n;
  first.frame.fill(0); first.message.fill(0);
  const second = (await iterator.next()).value;
  assert.deepEqual(second.frame, prepareFurProgrammingRecord(b, options).frame);
  assert.equal((await iterator.next()).done, true);
  assert.deepEqual(plan.snapshot.counters.map((r) => r.count), [6n, 4n]);
  assert.ok(progress.every((p, i) => !i || p.bytesRead >= progress[i - 1].bytesRead));
  assert.equal(progress.at(-1).bytesRead, BigInt(a.length + b.length));
  assert.equal(progress[0].counters.length, 0);
});

test("bad checksum, declared length, odd payload or address overflow fail before payload read", async () => {
  const variants = [];
  const badChecksum = record(); badChecksum[4] ^= 1; variants.push(badChecksum);
  const badLength = record(); new DataView(badLength.buffer).setUint32(10, 0xffffffff); variants.push(badLength);
  variants.push(record({ length: 1 }));
  variants.push(record({ address: 0xffffffff }));
  for (const raw of variants) {
    const file = new TrackedBlob([raw]), plan = new FpsxRecordPlanner([selection(file, raw)], options);
    await assert.rejects(collect(plan));
    assert.equal(plan.snapshot.state, "failed");
    assert.equal(plan.snapshot.preparedRecords, 0);
    assert.deepEqual(plan.snapshot.counters, []);
    assert.ok(file.reads.every(([, end]) => end <= 19));
  }
});

test("XOR16 failure stops before subsequent selection", async () => {
  const good = record({ length: 4 }), bad = record({ length: 6 }); bad[bad.length - 1] ^= 1;
  const third = new TrackedBlob([good]), file = new TrackedBlob([good, bad]);
  const plan = new FpsxRecordPlanner([selection(file, good), selection(file, bad, good.length), selection(third, good)], options);
  const iterator = plan.records();
  assert.equal((await iterator.next()).value.payload_size, 4);
  await assert.rejects(iterator.next(), /XOR16/);
  assert.equal(plan.snapshot.state, "failed");
  assert.equal(plan.snapshot.preparedRecords, 1);
  assert.equal(plan.snapshot.counters[0].count, 4n);
  assert.deepEqual(third.reads, []);
  await assert.rejects(plan.records().next(), /single-use/);
});

test("frame cap includes padding", async () => {
  const raw = record(), file = new TrackedBlob([raw]);
  for (const bad of [{ offset: -1, length: raw.length }, { offset: 0, length: raw.length + 1 },
    { offset: 0.5, length: 5 }, { offset: 0, length: 4 }, { offset: Number.MAX_SAFE_INTEGER, length: 5 }]) {
    assert.throws(() => new FpsxRecordPlanner([{ file, ...bad }], options));
  }
  assert.deepEqual(file.reads, []);
  const small = new FpsxRecordPlanner([selection(file, raw)], { ...options, maxFrameLength: 29 });
  await assert.rejects(collect(small), /aligned/);
  assert.ok(file.reads.every(([, end]) => end <= 19));
  await collect(new FpsxRecordPlanner([selection(file, raw)], { ...options, maxFrameLength: 30 }));
  for (const chunkSize of [0, -1, true, 1.5, 65537]) {
    assert.throws(() => new FpsxRecordPlanner([], { ...options, chunkSize }), TypeError);
  }
  assert.throws(() => new FpsxRecordPlanner([], {}), /routing/);
  assert.throws(() => new FpsxRecordPlanner([{ file: {}, offset: 0, length: 5 }], options), TypeError);
});

test("pre-aborted and in-flight cancellation never yield the pending record or read the next", async () => {
  const raw = record({ length: 100 }), file = new TrackedBlob([raw]), controller = new AbortController();
  controller.abort();
  const before = new FpsxRecordPlanner([selection(file, raw)], { ...options, signal: controller.signal });
  await assert.rejects(collect(before), { name: "AbortError" });
  assert.equal(before.snapshot.state, "aborted");
  assert.deepEqual(file.reads, []);
  const second = new TrackedBlob([raw]), inflight = new AbortController();
  file.hook = () => inflight.abort();
  const plan = new FpsxRecordPlanner([selection(file, raw), selection(second, raw)], { ...options, signal: inflight.signal });
  await assert.rejects(collect(plan), { name: "AbortError" });
  assert.equal(plan.snapshot.state, "aborted");
  assert.equal(plan.snapshot.preparedRecords, 0);
  assert.equal(file.reads.length, 1);
  assert.deepEqual(second.reads, []);
});

test("cancellation at progress boundary and between records stops further reads", async () => {
  const raw = record({ length: 100 }), file = new TrackedBlob([raw]), controller = new AbortController();
  const plan = new FpsxRecordPlanner([selection(file, raw)], {
    ...options, chunkSize: 8, signal: controller.signal,
    onProgress: (p) => { if (p.bytesRead >= 19n) { controller.abort(); } },
  });
  await assert.rejects(collect(plan), { name: "AbortError" });
  assert.equal(plan.snapshot.state, "aborted");
  assert.ok(file.reads.every(([, end]) => end <= 19));
  const next = new TrackedBlob([raw]), between = new AbortController();
  const stopped = new FpsxRecordPlanner([selection(next, raw), selection(next, raw)], { ...options, signal: between.signal });
  const iterator = stopped.records();
  await iterator.next();
  const reads = next.reads.length;
  between.abort();
  await assert.rejects(iterator.next(), { name: "AbortError" });
  assert.equal(next.reads.length, reads);
  assert.equal(stopped.snapshot.preparedRecords, 1);
});

test("short Blob reads and callback failures fail without committing a partial record", async () => {
  const raw = record(), short = new TrackedBlob([raw]); short.short = true;
  const failed = new FpsxRecordPlanner([selection(short, raw)], options);
  await assert.rejects(collect(failed), /short Blob/);
  assert.equal(failed.snapshot.state, "failed");
  assert.equal(failed.snapshot.preparedRecords, 0);
  const file = new TrackedBlob([raw]), callback = new FpsxRecordPlanner([selection(file, raw)], {
    ...options, onProgress: () => { throw new Error("callback failure"); },
  });
  await assert.rejects(collect(callback), /callback failure/);
  assert.equal(callback.snapshot.state, "failed");
  assert.equal(file.reads.length, 1);
});

test("abort during pending payload read discards its late bytes without claiming native cancellation", async () => {
  const raw = record({ length: 100 }), file = new TrackedBlob([raw]), controller = new AbortController();
  let release, entered;
  const pending = new Promise((resolve) => { release = resolve; });
  const readingPayload = new Promise((resolve) => { entered = resolve; });
  file.hook = async (start) => {
    if (start >= 19) { entered(); await pending; }
  };
  const plan = new FpsxRecordPlanner([selection(file, raw)], { ...options, chunkSize: 16, signal: controller.signal });
  const next = plan.records().next();
  await readingPayload;
  controller.abort();
  assert.equal(plan.snapshot.preparedRecords, 0);
  assert.deepEqual(plan.snapshot.counters, []);
  const reads = file.reads.length;
  assert.equal(plan.snapshot.state, "running");
  release();
  await assert.rejects(next, { name: "AbortError" });
  assert.equal(plan.snapshot.state, "aborted");
  assert.equal(file.reads.length, reads);
  assert.equal(plan.snapshot.bytesRead, 35n);
});

test("lazy early return is stopped, competing iterators cannot replace active owner", async () => {
  const raw = record(), file = new TrackedBlob([raw]);
  const plan = new FpsxRecordPlanner([selection(file, raw), selection(file, raw)], options);
  const iterator = plan.records();
  assert.equal(plan.snapshot.state, "idle");
  assert.deepEqual(file.reads, []);
  await iterator.next();
  await assert.rejects(plan.records().next(), /single-use/);
  assert.equal(plan.snapshot.state, "running");
  const reads = file.reads.length;
  await iterator.return();
  assert.equal(plan.snapshot.state, "stopped");
  assert.equal(file.reads.length, reads);
  await assert.rejects(plan.records().next(), /single-use/);
});

test("empty selection and zero-length payload complete without invented work or counters", async () => {
  const empty = new FpsxRecordPlanner([], options);
  assert.deepEqual(await collect(empty), []);
  assert.equal(empty.snapshot.state, "completed");
  assert.equal(empty.snapshot.bytesRead, 0n);
  assert.deepEqual(empty.snapshot.counters, []);
  const raw = record({ length: 0, asic: 7, memory: 250 }), file = new TrackedBlob([raw]);
  const plan = new FpsxRecordPlanner([selection(file, raw)], options);
  const [prepared] = await collect(plan);
  assert.equal(prepared.payload_size, 0);
  assert.deepEqual(plan.snapshot.counters, [{ asic: 7, memory_type: 250, memory_name: "UNKNOWN", count: 0n }]);
  assert.equal(plan.snapshot.bytesRead, BigInt(raw.length));
});
