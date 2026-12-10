import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeBlockCount, encodeRecordLength, encodeReadRecord, encodeReadPp, encodeWritePp,
  encodeWritePm, encodeReadMode, encodeSetMode, parseModeReply, encodeMcuSw, encodeApeSw,
  parseMcuSw, encodeImei, parseImei, encodeProductCode, parseProductCode, parsePhoneName,
  parseBlockCount, parseRecordLength, parseRecordData,
  parsePp, parsePpWrite, parsePmWrite, dumpPm, dumpPp, restorePm, restorePp,
  planRecordReads, PM_CHUNK,
} from "../isi.js";
import { serializePm, serializePp, parsePm, parsePp as parsePpText, backupFiles, mergeManifest } from "../backup.js";

const hex = (value) => Buffer.from(value).toString("hex");
const unhex = (value) => Uint8Array.from(Buffer.from(value, "hex"));
const reply = (data) => {
  const raw = new Uint8Array(24 + data.length);
  raw.set([0x1b, 0x10, 0, 0x1b, 0, 6, 0, 0, 0, 0, 0], 0);
  raw.set(data, 24);
  return raw;
};

test("PM count and length frames match the BEST arrays", () => {
  assert.equal(hex(encodeBlockCount(120)), "1b0010230006000d000e0078");
  assert.equal(hex(encodeRecordLength(120, 7)), "1b001023000a000d000c007800070000");
  const short = encodeReadRecord(120, 7, 0, 0x400, { transactionId: 9 });
  const long = encodeReadRecord(120, 7, 0x800, 0x400, { long: true, transactionId: 9 });
  assert.equal(hex(short), "1b0010230012000d09040078000700000000000000000400");
  assert.equal(hex(long), "1b0010230012000d09040078000700000000080000000400");
  assert.equal(short[8], 9);
  assert.equal(long[8], 9);
});

test("PP read and write frames match the BEST arrays", () => {
  assert.equal(hex(encodeReadPp(31, 5)), "1b00101b000e001205020001470801011f000000");
  assert.equal(hex(encodeWritePp(31, 42, 6)), "1b00101b000e001206040001470801011f2a0000");
});

test("PM write declares the payload and appends it after the fixed header", () => {
  const frame = encodeWritePm(120, 7, unhex("01020304"), 8);
  assert.equal(frame.length, 24);
  assert.equal(frame[8], 8);
  assert.equal(frame[10], 0);
  assert.equal(frame[11], 120);
  assert.equal(frame[12], 0);
  assert.equal(frame[13], 7);
  assert.equal(hex(frame.subarray(18, 20)), "0004");
  assert.equal(hex(frame.subarray(4, 6)), "0012");
  assert.equal(hex(frame.subarray(20)), "01020304");
});

test("reply parsers follow the BEST status rules including 12-byte absent replies", () => {
  const count = new Uint8Array(16);
  count[10] = 0;
  count[14] = 0;
  count[15] = 3;
  assert.equal(parseBlockCount(count).count, 3);
  count[10] = 4;
  assert.equal(parseBlockCount(count).count, 0);
  const shortCountErr = unhex("1b10002300060d0000000400");
  assert.deepEqual(parseBlockCount(shortCountErr), { count: 0, status: 4, rawHex: "1b10002300060d0000000400" });
  assert.throws(() => parseBlockCount(unhex("1b10002300060d0000000000")), { code: "ISI_REPLY" });
  const length = new Uint8Array(20);
  length[16] = 0;
  length[17] = 0;
  length[18] = 1;
  length[19] = 0x44;
  assert.equal(parseRecordLength(length).length, 0x144);
  length[10] = 7;
  assert.equal(parseRecordLength(length).length, 0);
  const shortLenErr = unhex("1b10002300060d2a20000400");
  assert.deepEqual(parseRecordLength(shortLenErr), { length: 0, status: 4, rawHex: "1b10002300060d2a20000400" });
  assert.throws(() => parseRecordLength(unhex("1b10002300060d2a20000000")), { code: "ISI_REPLY" });
  assert.equal(hex(parseRecordData(reply(unhex("aabbcc")), 3).data), "aabbcc");
  assert.throws(() => parseRecordData(reply(unhex("aabb")), 3), { code: "ISI_REPLY" });
  const pp = new Uint8Array(18);
  pp[10] = 0;
  pp[17] = 33;
  assert.equal(parsePp(pp).value, 33);
  pp[10] = 2;
  assert.equal(parsePp(pp).rejected, true);
  const shortPpAbsent = unhex("1b10001b0006120005030200");
  assert.deepEqual(parsePp(shortPpAbsent), { rejected: true, value: null, status: 2, rawHex: "1b10001b0006120005030200" });
  assert.throws(() => parsePp(unhex("1b10001b0006120005030000")), { code: "ISI_REPLY" });
  const ppWrite = new Uint8Array(11);
  ppWrite[10] = 0;
  assert.equal(parsePpWrite(ppWrite).ok, true);
  const pmWrite = new Uint8Array(11);
  pmWrite[10] = 0x13;
  assert.equal(parsePmWrite(pmWrite).ok, false);
  pmWrite[10] = 0;
  assert.equal(parsePmWrite(pmWrite).ok, true);
});

test("phone name is latin1 text after the fixed USB header", () => {
  const raw = new Uint8Array(32);
  raw.set([0x1b, 0x10, 0, 0x1b, 0, 6, 0, 1, 0, 0, 0], 0);
  raw.set(Buffer.from("Nokia E6-00\0"), 16);
  assert.equal(parsePhoneName(raw).name, "Nokia E6-00");
  const noNul = new Uint8Array(27);
  noNul.set([0x1b, 0x10, 0, 0x1b, 0, 21, 0, 1, 0, 0, 0], 0);
  noNul.set(Buffer.from("Nokia E6-00"), 16);
  assert.equal(parsePhoneName(noNul).name, "Nokia E6-00");
  assert.throws(() => parsePhoneName(new Uint8Array(8)), { code: "ISI_REPLY" });
});

test("record reads use a short request for exactly 0x400 and a zero tail for multiples", () => {
  assert.deepEqual(planRecordReads(PM_CHUNK), [{ offset: 0, length: 0x400, long: false }]);
  assert.deepEqual(planRecordReads(0x800), [
    { offset: 0, length: 0x400, long: true },
    { offset: 0x400, length: 0x400, long: true },
    { offset: 0x800, length: 0, long: false },
  ]);
  assert.deepEqual(planRecordReads(0x401), [
    { offset: 0, length: 0x400, long: true },
    { offset: 0x400, length: 1, long: false },
  ]);
});

test("PM dump and text round trip", async () => {
  const session = {
    phoneName: "Nokia E6-00",
    async getBlockCount(field) { return { count: field === 120 ? 2 : 0, status: 0 }; },
    async getRecordLength(field, record) { return { length: 4, status: 0 }; },
    async readRecord(field, record) { return unhex(`78${record.toString(16).padStart(2, "0")}0004`); },
    async recover() { return true; },
  };
  const dump = await dumpPm(session, { start: 120, stop: 120 });
  assert.equal(dump.records, 2);
  const text = serializePm(dump);
  assert.equal(text, "[120]\n0=78000004\n1=78010004\n");
  const parsed = parsePm(text);
  assert.equal(hex(parsed.get(120).get(1)), "78010004");
  const files = await backupFiles(dump);
  assert.equal(files[0].name.endsWith("_pm.pm"), true);
  assert.equal(files[0].meta.records, 2);
});

test("PP dump records absent items and writes the BEST text shape", async () => {
  const session = {
    phoneName: "Nokia E6-00",
    async readPp(item) {
      return item === 3
        ? { rejected: true, value: null, status: 2 }
        : { rejected: false, value: item * 2, status: 0 };
    },
    async recover() { return true; },
  };
  const dump = await dumpPp(session, { first: 1, last: 4 });
  assert.equal(dump.items.length, 3);
  assert.deepEqual(dump.absent, [3]);
  assert.equal(dump.errors.length, 0);
  assert.equal(dump.complete, true);
  const text = serializePp(dump);
  assert.match(text, /^\[Product Profile Nokia E6-00\]\nSETS 1\nELEMENTS 3\n\nSET 1\n1 2\n2 4\n4 8\n$/);
  assert.equal(parsePpText(text).get(4), 8);
  const rejected = parsePpText("[Product Profile x]\nSETS 1\nELEMENTS 2\n\nSET 1\n1 2\n2 4\n");
  assert.equal(rejected.get(2), 4);
  assert.equal(parsePpText("1=2\n2=ERROR\n3=4\n").get(2), null);
});

test("PM and PP restore default to a dry run and stop on rejected writes", async () => {
  const writes = [];
  const session = {
    async writePm(field, record, data) {
      writes.push(["pm", field, record, Array.from(data)]);
      return { ok: field !== 2, status: field === 2 ? 0x13 : 0 };
    },
    async getRecordLength() { return { length: 2, status: 0 }; },
    async readRecord() { return unhex("0102"); },
    async writePp(item, value) {
      writes.push(["pp", item, value]);
      return { ok: item !== 3, status: item === 3 ? 1 : 0 };
    },
    async readPp(item) { return { status: 0, value: item === 1 ? 10 : 40, rejected: false }; },
    async recover() { return true; },
  };
  const pm = new Map([[1, new Map([[0, unhex("0102")], [1, null]])], [2, new Map([[0, unhex("03")]])]]);
  const dry = await restorePm(session, pm);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.written, 2);
  assert.equal(dry.skipped, 1);
  assert.equal(writes.length, 0);
  const real = await restorePm(session, pm, { dryRun: false });
  assert.equal(real.written, 1);
  assert.equal(real.failed, 1);
  assert.equal(writes.length, 2);

  const pp = new Map([[1, 10], [3, 30], [4, 40]]);
  const ppDry = await restorePp(session, pp);
  assert.equal(ppDry.written, 3);
  assert.equal(writes.length, 2);
  const ppReal = await restorePp(session, pp, { dryRun: false });
  assert.equal(ppReal.written, 1);
  assert.equal(ppReal.failed, 1);
});

test("manifest append is idempotent", async () => {
  const manifest = mergeManifest({ dumps: [{ kind: "pm", sha256: "aa" }] }, [{ kind: "pm", sha256: "aa" }, { kind: "pp", sha256: "bb" }]);
  assert.equal(manifest.dumps.length, 2);
  assert.equal(manifest.version, 1);
  const dump = {
    kind: "rpl", certs: { NPC: unhex("0102") }, phone: "Nokia E6-00",
  };
  const files = await backupFiles(dump);
  assert.equal(files.length, 2);
  assert.equal(files[1].name, "NPC.bin");
  assert.equal(files[0].meta.certs.NPC.size, 2);
});

test("service mode and phone info frames match BEST Boots.pas vectors", () => {
  assert.equal(hex(encodeReadMode(1)), "1b0010150006000701020000");
  assert.equal(hex(encodeSetMode("normal", 1)), "1b0010150006000701010100");
  assert.equal(hex(encodeSetMode("test", 1)), "1b0010150006000701010400");
  assert.equal(hex(encodeSetMode("local", 1)), "1b0010150006000701010500");
  assert.throws(() => encodeSetMode("invalid"), TypeError);

  assert.deepEqual(parseModeReply(unhex("1b1000150006073c01650101")), {
    kind: "read", modeCode: 1, mode: "normal", rawHex: "1b1000150006073c01650101",
  });
  assert.deepEqual(parseModeReply(unhex("1b1000150006073c01650505")), {
    kind: "read", modeCode: 5, mode: "local", rawHex: "1b1000150006073c01650505",
  });
  assert.deepEqual(parseModeReply(unhex("1b1000150006073c01650404")), {
    kind: "read", modeCode: 4, mode: "test", rawHex: "1b1000150006073c01650404",
  });
  assert.deepEqual(parseModeReply(unhex("1b1000150006073c01640000")), {
    kind: "set", ok: true, status: 0, rawHex: "1b1000150006073c01640000",
  });

  assert.equal(hex(encodeMcuSw(0)), "1b00101b000a00050007000100000000");
  assert.equal(hex(encodeApeSw(0)), "1b00101b000a00060007000000000002");
  assert.equal(hex(encodeImei(0)), "1b00101b00080006000041000000");
  assert.equal(hex(encodeProductCode(0)), "1b00101b00060003000b0002");

  const swText = new TextEncoder().encode("V 111.140.0058\n17-07-12\nRM-609\n(c) Nokia\0\0");
  const swReply = new Uint8Array(16 + swText.length);
  swReply.set([0x1b, 0x10, 0x00, 0x1b, 0x00, 10 + swText.length, 0x05, 0x00, 0x01, 0x08, 0x00, 0x01, 0x01, 0x2c, 0x00, 0x28]);
  swReply.set(swText, 16);
  assert.equal(parseMcuSw(swReply).version, "V 111.140.0058 17-07-12 RM-609 (c) Nokia");

  const imeiText = new TextEncoder().encode("351234567890123\0");
  const imeiReply = new Uint8Array(16 + imeiText.length);
  imeiReply.set([0x1b, 0x10, 0x00, 0x1b, 0x00, 10 + imeiText.length, 0x06, 0x00, 0x02, 0x01, 0x00, 0x01, 0x41, 0x14, 0x00, 0x10]);
  imeiReply.set(imeiText, 16);
  assert.equal(parseImei(imeiReply).imei, "351234567890123");

  const pcText = new TextEncoder().encode("059F1G2\0");
  const pcReply = new Uint8Array(16 + pcText.length);
  pcReply.set([0x1b, 0x10, 0x00, 0x1b, 0x00, 10 + pcText.length, 0x03, 0x00, 0x03, 0x0c, 0x00, 0x01, 0x02, 0x0c, 0x00, 0x08]);
  pcReply.set(pcText, 16);
  assert.equal(parseProductCode(pcReply).productCode, "059F1G2");

  const errReply = new Uint8Array(12);
  errReply.set([0x1b, 0x10, 0x00, 0x1b, 0x00, 6, 0x05, 0x00, 0x01, 0x08, 0x01, 0x00]);
  assert.equal(parseMcuSw(errReply).version, null);
  assert.equal(parseImei(errReply).imei, null);
  assert.equal(parseProductCode(errReply).productCode, null);
});
