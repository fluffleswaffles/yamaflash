import assert from "node:assert/strict";
import test from "node:test";
import {
  asicIdsFromMetadata, directFlash, watchRestart, programSelections,
  rebootFromDeadMode, restartMediaSession, runMediaFlash, switchBootedToNormal,
} from "../flash-engine.js";
import { inspectFirmware } from "../firmware.js";

const hex = (value) => Buffer.from(value).toString("hex");
const be32 = (value) => Uint8Array.of(value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
const checksum = (bytes) => (255 - bytes.reduce((sum, byte) => sum + byte, 0)) & 0xff;

function programmingRecord(payload, address, { asic = 0, memoryType = 3 } = {}) {
  const size = 14, header = new Uint8Array(size);
  header[0] = asic; header[1] = memoryType; header[2] = 0; header[5] = 1;
  header.set(be32(payload.length), 6);
  header.set(be32(address), 10);
  let xor = 0;
  for (let at = 0; at < payload.length; at += 2) xor ^= (payload[at] << 8) | payload[at + 1];
  header[3] = xor >> 8; header[4] = xor & 0xff;
  const record = new Uint8Array(5 + size + payload.length);
  record.set([0x54, 1, 0x17, size], 0);
  record.set(header, 4);
  record[4 + size] = checksum(record.subarray(1, 4 + size));
  record.set(payload, 5 + size);
  return record;
}

function fpsx({ metadata, records }) {
  const metaLength = metadata.reduce((total, row) => total + 2 + row.value.length, 0);
  const head = new Uint8Array(9 + metaLength);
  head[0] = 0xb2;
  new DataView(head.buffer).setUint32(1, 4 + metaLength, false);
  new DataView(head.buffer).setUint32(5, metadata.length, false);
  let at = 9;
  for (const row of metadata) {
    head[at++] = row.tag;
    head[at++] = row.value.length;
    head.set(row.value, at); at += row.value.length;
  }
  return new Blob([head, ...records]);
}

async function sourceFor(records, name = "core.fpsx") {
  // A real, parsed FPSX container: metadata plus whole programming records.
  const blob = fpsx({ metadata: [{ tag: 0xc8, value: Uint8Array.of(0x01, 0x12, 0x01, 0x00) }], records });
  return { name, blob, firmware: await inspectFirmware(new File([blob], name)) };
}

function planFor(source) {
  return {
    kind: "flash-plan",
    images: [source],
    slots: [{ slot: "MCU", images: [{ name: source.name, size: source.firmware.file_size }] }],
  };
}

function recorder(status = { length: 11, subblocks: 0, error: null }) {
  return {
    media: [], framed: [], statuses: 0,
    async sendMedia(frame) { this.media.push(frame.slice()); return { status: 0, rawHex: "80f08f00" }; },
    async exchangeFramed(frame) { this.framed.push(frame.slice()); return new Uint8Array(11); },
    async readStatus() { this.statuses++; return status; },
  };
}

test("one 0x54 message per FPSX record, never a re-cut record", async () => {
  const first = programmingRecord(Uint8Array.from({ length: 1024 }, (_, index) => index & 0xff), 0);
  const second = programmingRecord(Uint8Array.from({ length: 85504 }, (_, index) => (index * 7) & 0xff), 1328128);
  const source = await sourceFor([first, second]);
  const records = source.firmware.flash_records;
  assert.equal(records.length, 2);
  assert.equal(records[1].size, 85504);

  const session = recorder();
  const result = await runMediaFlash(planFor(source), session, { skipUda: false });

  assert.equal(session.statuses, 1);
  assert.equal(session.framed.length, 2);
  assert.match(hex(session.framed[0].subarray(8)), /^6700ff$/);
  assert.match(hex(session.framed[1].subarray(8)), /^6001290100d4$/);
  assert.equal(session.media.length, 4);
  assert.match(hex(session.media[0].subarray(8)), /^5001120100../);

  for (const [index, record] of records.entries()) {
    const frame = session.media[index + 1];
    const message = frame.subarray(8);
    const padding = (4 - ((5 + record.header_size) % 4)) % 4;
    assert.equal(message.length, 5 + record.header_size + padding + record.size);
    assert.equal(frame.length, 8 + message.length);
    assert.equal(new DataView(frame.buffer, frame.byteOffset).getUint32(0, false), frame.length);
    assert.equal(frame[7], checksum(frame.subarray(0, 7)));
    assert.equal(message[0], 0x54);
    assert.equal(message[1], 1);
    assert.equal(message[2], 0x17);
    const header = message.subarray(4, 4 + record.header_size);
    assert.equal(new DataView(header.buffer, header.byteOffset).getUint32(6, false), record.size);
    assert.equal(new DataView(header.buffer, header.byteOffset).getUint32(10, false), record.address);
    assert.equal(new DataView(header.buffer, header.byteOffset).getUint16(3, false), record.payload_xor16);
  }
  assert.equal(result.written.length, 2);
  assert.deepEqual(result.written.map((row) => row.address), [0, 1328128]);
  assert.match(hex(session.media.at(-1)), /^0000000e01f000005301330103c7$/);
});

test("a programming error reported by STATUS stops the flash before the restart", async () => {
  const source = await sourceFor([programmingRecord(Uint8Array.from({ length: 64 }, () => 0xaa), 1024)]);
  const session = recorder({
    length: 28, subblocks: 1,
    error: { type: 5, hex: "000508" + "00".repeat(12) },
  });
  await assert.rejects(runMediaFlash(planFor(source), session, {}), { code: "PROGRAM_ERROR" });
  assert.equal(session.media.some((frame) => hex(frame).startsWith("0000000e01f0")), false);
});

test("the erase-less image guard still refuses a package without C8 metadata", async () => {
  const record = programmingRecord(Uint8Array.from({ length: 32 }, () => 1), 512);
  const blob = fpsx({ metadata: [], records: [record] });
  const source = { name: "core.fpsx", blob, firmware: await inspectFirmware(new File([blob], "core.fpsx")) };
  await assert.rejects(runMediaFlash(planFor(source), recorder(), {}), { code: "ERASE_METADATA" });
});

test("program selections keep every 0x54 record and only the phone's certificate variant", () => {
  const image = {
    blob: new Blob(["x"]),
    firmware: {
      flash_records: [
        { marker: 0x54, offset: 10, data_offset: 30, size: 12 },
        { marker: 0x5d, offset: 50, data_offset: 60, size: 4, identifier_hex: "700370bcf8afbab25dd62dbd0000000000000000" },
        { marker: 0x5d, offset: 90, data_offset: 100, size: 4, identifier_hex: "916f75217f32081248b15c38dfc8e81b00000000" },
        { marker: 0x56, offset: 130, data_offset: 140, size: 4 },
      ],
    },
  };
  const selections = programSelections(image, { root: "916f75217f32081248b15c38dfc8e81b" });
  assert.equal(selections.length, 2);
  assert.equal(selections[0].offset, 10);
  assert.equal(selections[0].length, 32);
  assert.equal(selections[1].offset, 90);
  assert.equal(selections[1].length, 14);
  assert.throws(() => programSelections(image), { code: "CERT_ROOT" });
  assert.throws(() => programSelections(image, { root: "00000000000000000000000000000000" }), { code: "CERT_ROOT" });
});

test("a 0x5d certificate record is sent as msgId 0x5d with its own header", async () => {
  const payload = Uint8Array.from({ length: 64 }, (_, index) => (index * 3) & 0xff);
  const size = 45, header = new Uint8Array(size);
  const rootBytes = Uint8Array.from(Buffer.from("916f75217f32081248b15c38dfc8e81b", "hex"));
  header.set(rootBytes, 0);
  header.set(be32(payload.length), 37);
  header.set(be32(0x140800), 41);
  let xor = 0;
  for (let at = 0; at < payload.length; at += 2) xor ^= (payload[at] << 8) | payload[at + 1];
  header[35] = xor >> 8; header[36] = xor & 0xff;
  const record = new Uint8Array(5 + size + payload.length);
  record.set([0x5d, 1, 0x27, size], 0);
  record.set(header, 4);
  record[4 + size] = checksum(record.subarray(1, 4 + size));
  record.set(payload, 5 + size);

  const source = await sourceFor([record]);
  const session = recorder();
  await runMediaFlash(planFor(source), session, { root: "916f75217f32081248b15c38dfc8e81b" });
  const frame = session.media[1];
  assert.equal(frame[8], 0x5d);
  assert.equal(frame[9], 1);
  assert.equal(frame[10], 0x27);
  const sent = frame.subarray(12, 12 + size);
  assert.equal(hex(sent), hex(header));
});

test("the restart watcher reports a booted phone from USB events, not getDevices", async () => {
  const usb = new EventTarget();
  const old = { vendorId: 0x0421, productId: 0x0106 };
  const watcher = watchRestart(usb, { oldDevice: old });
  const waiting = watcher.wait({ timeoutMs: 5000, settleMs: 50 });
  const gone = Object.assign(new Event("disconnect"), { device: old });
  usb.dispatchEvent(gone);
  const back = Object.assign(new Event("connect"), { device: { vendorId: 0x0421, productId: 0x032f } });
  usb.dispatchEvent(back);
  const result = await waiting;
  watcher.stop();
  assert.equal(result.disconnected, true);
  assert.deepEqual(result.productIds, [0x032f]);
  assert.equal(result.booted, true);
});

test("a phone that leaves flash mode and does not re-enumerate is not called dead", async () => {
  const usb = new EventTarget();
  const old = { vendorId: 0x0421, productId: 0x0106 };
  const watcher = watchRestart(usb, { oldDevice: old });
  const waiting = watcher.wait({ timeoutMs: 5000, settleMs: 50 });
  usb.dispatchEvent(Object.assign(new Event("disconnect"), { device: old }));
  const result = await waiting;
  watcher.stop();
  assert.equal(result.disconnected, true);
  assert.equal(result.booted, false);
  assert.deepEqual(result.productIds, []);
});

test("a plan that maps two images to one slot is refused before any USB work", async () => {
  const plan = {
    kind: "flash-plan", images: [], slots: [], missing: [],
    warnings: ["multiple images map to MCU: a.fpsx, b.fpsx"],
  };
  await assert.rejects(directFlash({
    device: { vendorId: 0x0421, productId: 0x0106 }, plan, template: {}, loaders: {},
  }), { code: "PLAN" });
});

test("core-only recovery accepts a package with only the MCU image", async () => {
  const image = { name: "core.fpsx", blob: new Blob(["x"]), firmware: { metadata: [], flash_records: [] } };
  const plan = {
    kind: "flash-plan", images: [image], warnings: [],
    slots: [{ slot: "MCU", images: [image] }],
  };
  await assert.rejects(directFlash({
    device: { vendorId: 0x0421, productId: 0x0106 }, plan, template: {}, loaders: {}, coreOnly: true,
  }), (error) => error.code !== "PLAN");
});

test("without core-only the same partial package is refused before USB", async () => {
  const plan = {
    kind: "flash-plan", images: [], warnings: [],
    slots: [{ slot: "MCU", images: [] }],
  };
  await assert.rejects(directFlash({
    device: { vendorId: 0x0421, productId: 0x0106 }, plan, template: {}, loaders: {},
  }), { code: "PLAN" });
});

test("direct flash accepts a package with MCU, PPM1 and PPM2 when ENO is absent", async () => {
  const make = (name) => ({ name, blob: new Blob(["x"]), firmware: { metadata: [], flash_records: [] } });
  const images = [make("core.fpsx"), make("rofs2.fpsx"), make("rofs3.fpsx")];
  const plan = {
    kind: "flash-plan", images, warnings: [],
    slots: [
      { slot: "MCU", images: [images[0]] },
      { slot: "PPM1", images: [images[1]] },
      { slot: "PPM2", images: [images[2]] },
    ],
  };
  await assert.rejects(directFlash({
    device: { vendorId: 0x0421, productId: 0x0106 }, plan, template: {}, loaders: {},
  }), (error) => error.code !== "PLAN");
});

test("polling getDevices also finds a re-enumerated phone the events missed", async () => {
  const usb = new EventTarget();
  const stale = { vendorId: 0x0421, productId: 0x0106 };
  usb.getDevices = async () => [stale, { vendorId: 0x0421, productId: 0x032f }];
  const watcher = watchRestart(usb, { oldDevice: stale });
  const result = await watcher.wait({ timeoutMs: 1000 });
  watcher.stop();
  assert.deepEqual(result.productIds, [0x032f]);
  assert.equal(result.booted, true);
});

test("the certificate name table from tag 0xed is sent before the flash data", async () => {
  const padded = (text) => { const data = new Uint8Array(13); data.set(new TextEncoder().encode(text)); return data; };
  const names = ["NPC", "CCC", "HWC", "R&D", "PARTNERC"];
  const value = new Uint8Array(1 + 13 * names.length);
  value[0] = 1;
  names.forEach((name, index) => value.set(padded(name), 1 + index * 13));
  const record = programmingRecord(Uint8Array.from({ length: 32 }, (_, index) => index & 0xff), 512);
  const blob = fpsx({ metadata: [
    { tag: 0xc8, value: Uint8Array.of(0x01, 0x12, 0x01, 0x00) },
    { tag: 0xed, value },
  ], records: [record] });
  const source = { name: "core.fpsx", blob, firmware: await inspectFirmware(new File([blob], "core.fpsx")) };
  const session = recorder();
  await runMediaFlash(planFor(source), session, {});
  const table = hex(session.media[0]);
  assert.match(table, /^0000005601100098/);
  assert.match(table, /61052b0d4e5043/);
  assert.match(table, /2b0d504152544e455243/);
  assert.equal(session.media[1][8], 0x50);
});

test("restart watcher recognizes Nokia E5 (0421:0380) and E7 (0421:0335) as booted to normal mode", async () => {
  for (const pid of [0x0380, 0x0335]) {
    const usb = new EventTarget();
    const stale = { vendorId: 0x0421, productId: 0x0106 };
    usb.getDevices = async () => [stale, { vendorId: 0x0421, productId: pid }];
    const watcher = watchRestart(usb, { oldDevice: stale });
    const result = await watcher.wait({ timeoutMs: 1000 });
    watcher.stop();
    assert.deepEqual(result.productIds, [pid]);
    assert.equal(result.booted, true);
  }
});

test("runMediaFlash honors selectedSlots and local restartMode", async () => {
  const mcu = await sourceFor([programmingRecord(new Uint8Array(32).fill(1), 0x1000)], "core.fpsx");
  const ppm1 = await sourceFor([programmingRecord(new Uint8Array(32).fill(2), 0x2000)], "rofs2.fpsx");
  const plan = {
    kind: "flash-plan",
    images: [mcu, ppm1],
    slots: [
      { slot: "MCU", images: [{ name: mcu.name, size: mcu.firmware.file_size }] },
      { slot: "PPM1", images: [{ name: ppm1.name, size: ppm1.firmware.file_size }] },
    ],
  };
  const session = recorder();
  const res = await runMediaFlash(plan, session, {
    selectedSlots: ["PPM1"],
    restartMode: "local",
  });
  assert.deepEqual(res.slots, ["PPM1"]);
  assert.equal(res.restartMode, "local");
  assert.deepEqual(res.written.map((row) => row.address), [0x2000]);
  assert.equal(hex(session.media.at(-1)), "0000000e01f000005301330101c9");
});

test("runMediaFlash with backupRpl sends 0x67, 0x60, 0x61 only once before reading certs and flashing", async () => {
  const padded = (text) => { const data = new Uint8Array(13); data.set(new TextEncoder().encode(text)); return data; };
  const names = ["NPC", "CCC", "HWC", "R&D", "PARTNERC"];
  const value = new Uint8Array(1 + 13 * names.length);
  value[0] = 1;
  names.forEach((name, index) => value.set(padded(name), 1 + index * 13));
  const record = programmingRecord(Uint8Array.from({ length: 32 }, (_, index) => index & 0xff), 512);
  const blob = fpsx({ metadata: [
    { tag: 0xc8, value: Uint8Array.of(0x01, 0x12, 0x01, 0x00) },
    { tag: 0xed, value },
  ], records: [record] });
  const source = { name: "core.fpsx", blob, firmware: await inspectFirmware(new File([blob], "core.fpsx")) };

  const events = [];
  const session = {
    async exchangeFramed(frame) {
      events.push(`framed:${frame[8].toString(16)}`);
      if (frame[8] === 0x67) return Uint8Array.of(0, 0, 0, 11, 1, 0x0e, 0, 0xe5, 0xc9, 0, 0xff);
      if (frame[8] === 0x60) return Uint8Array.of(0, 0, 0, 11, 1, 0x0e, 0, 0xe5, 0xc5, 0, 0xff);
      throw new Error(`unexpected framed msg 0x${frame[8].toString(16)}`);
    },
    async sendMedia(frame) {
      events.push(`media:${frame[8].toString(16)}`);
      return { status: 0, rawHex: "80106f00" };
    },
    async readCertificate(key) {
      events.push(`cert:${key}`);
      return { empty: key === "VARIANT" || key === "MDM_KEYS", data: Uint8Array.of(1, 2, 3, 4), blocks: 1 };
    },
    async selectAsic() { throw new Error("duplicate selectAsic must not be called"); },
    async root() { throw new Error("duplicate root must not be called"); },
    async openCertificateTable() { throw new Error("duplicate openCertificateTable must not be called"); },
    async readStatus() {
      events.push("status:52");
      return { length: 28, subblocks: [], error: null, parseError: null };
    },
  };

  let savedRpl = null;
  const res = await runMediaFlash(planFor(source), session, {
    backupRpl: true,
    onRpl: (rpl) => { savedRpl = rpl; },
  });
  assert.ok(savedRpl);
  assert.deepEqual(Object.keys(savedRpl.certs), ["NPC", "CCC", "HWC", "R&D", "PARTNERC"]);
  assert.deepEqual(events.slice(0, 12), [
    "framed:67",
    "framed:60",
    "media:61",
    "cert:NPC",
    "cert:CCC",
    "cert:HWC",
    "cert:R&D",
    "cert:VARIANT",
    "cert:PARTNERC",
    "cert:MDM_KEYS",
    "media:50",
    "media:54",
  ]);
  assert.equal(events.filter((e) => e === "media:61").length, 1);
  assert.equal(res.written.length, 1);
});

test("switchBootedToNormal sends ISI setMode(normal) when phone reboots into local mode", async () => {
  const writes = [];
  const usb = new EventTarget();
  const alt0 = { alternateSetting: 0, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [] };
  const alt1 = { alternateSetting: 1, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [
    { type: "bulk", direction: "in", endpointNumber: 5, packetSize: 512 },
    { type: "bulk", direction: "out", endpointNumber: 4, packetSize: 512 },
  ] };
  const ctrlAlt = { alternateSetting: 0, interfaceClass: 2, interfaceSubclass: 0xfe, interfaceProtocol: 0, endpoints: [] };
  const config = {
    configurationValue: 1,
    interfaces: [
      { interfaceNumber: 6, alternate: ctrlAlt, alternates: [ctrlAlt] },
      { interfaceNumber: 7, alternate: alt0, alternates: [alt0, alt1] },
    ],
  };
  const device = {
    vendorId: 0x0421, productId: 0x0380, opened: false, configuration: config, configurations: [config],
    async open() { this.opened = true; },
    async selectConfiguration() {},
    async claimInterface() {},
    async selectAlternateInterface(_iface, alt) { config.interfaces[1].alternate = alt === 1 ? alt1 : alt0; },
    async releaseInterface() {},
    async close() { this.opened = false; },
    async transferOut(_ep, data) {
      writes.push(Buffer.from(data).toString("hex"));
      return { status: "ok", bytesWritten: data.length };
    },
    async transferIn() {
      const last = writes.at(-1);
      if (last.startsWith("1b00101b")) {
        const name = new Uint8Array(32);
        name.set([0x1b, 0x10, 0x00, 0x1b, 0x00, 26, 0, 1, 0, 0x16, 0]);
        name.set(new TextEncoder().encode("Nokia E5-00\0"), 16);
        return { status: "ok", data: new DataView(name.buffer) };
      }
      if (last.startsWith("1b001015") && last.slice(18, 20) === "02") {
        const mode = Uint8Array.from(Buffer.from("1b1000150006073c01650505", "hex"));
        return { status: "ok", data: new DataView(mode.buffer) };
      }
      if (last.startsWith("1b001015") && last.slice(18, 20) === "01") {
        const ok = Uint8Array.from(Buffer.from("1b1000150006073c02640000", "hex"));
        return { status: "ok", data: new DataView(ok.buffer) };
      }
      throw new Error(`unexpected ISI request ${last}`);
    },
  };
  const res = await switchBootedToNormal(device, { usb, settleMs: 1, retryDelayMs: 1 });
  assert.equal(res.attempted, true);
  assert.equal(res.ok, true);
  assert.equal(writes.length, 3);
  assert.match(writes[2], /^1b00101500060007..010100$/);
});

test("switchBootedToNormal also handles service-mode Series 60 devices via dynamic Phonet discovery", async () => {
  const writes = [];
  const usb = new EventTarget();
  const alt1 = { alternateSetting: 1, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [
    { type: "bulk", direction: "in", endpointNumber: 2, packetSize: 512 },
    { type: "bulk", direction: "out", endpointNumber: 1, packetSize: 512 },
  ] };
  const ctrl = { alternateSetting: 0, interfaceClass: 2, interfaceSubclass: 0xfe, interfaceProtocol: 0, endpoints: [] };
  const config = {
    configurationValue: 1,
    interfaces: [
      { interfaceNumber: 2, alternate: ctrl, alternates: [ctrl] },
      { interfaceNumber: 3, alternate: alt1, alternates: [alt1] },
    ],
  };
  const serviceDevice = {
    vendorId: 0x0421, productId: 0x0500, productName: "Series 60 devices", opened: false,
    configuration: config, configurations: [config],
    async open() { this.opened = true; },
    async selectConfiguration() {},
    async claimInterface() {},
    async selectAlternateInterface() {},
    async releaseInterface() {},
    async close() { this.opened = false; },
    async transferOut(_ep, data) {
      writes.push(Buffer.from(data).toString("hex"));
      return { status: "ok", bytesWritten: data.length };
    },
    async transferIn() {
      const last = writes.at(-1);
      if (last.startsWith("1b00101b")) {
        const name = new Uint8Array(32);
        name.set([0x1b, 0x10, 0x00, 0x1b, 0x00, 26, 0, 1, 0, 0x16, 0]);
        name.set(new TextEncoder().encode("Nokia E6-00\0"), 16);
        return { status: "ok", data: new DataView(name.buffer) };
      }
      if (last.startsWith("1b001015") && last.slice(18, 20) === "02") {
        const mode = Uint8Array.from(Buffer.from("1b1000150006073c01650505", "hex"));
        return { status: "ok", data: new DataView(mode.buffer) };
      }
      const ok = Uint8Array.from(Buffer.from("1b1000150006073c02640000", "hex"));
      return { status: "ok", data: new DataView(ok.buffer) };
    },
  };
  const res = await switchBootedToNormal(serviceDevice, { usb, settleMs: 1, retryDelayMs: 1 });
  assert.equal(res.attempted, true);
  assert.equal(res.ok, true);
  const rejected = await switchBootedToNormal({ vendorId: 0x0421, productId: 0x0106 }, { usb, settleMs: 1 });
  assert.equal(rejected.attempted, false);
});

test("asicIdsFromMetadata parses 8-byte 0xd4 hardware selection tables cleanly", () => {
  const rapuv11 = asicIdsFromMetadata([{
    tag: 0xd4,
    value_hex: "084003192102001104400c192102001104",
  }]);
  assert.ok(rapuv11.has("4003192102001104"));
  assert.ok(rapuv11.has("400c192102001104"));
  assert.equal(rapuv11.has("0003192103002007"), false);
  assert.equal(asicIdsFromMetadata([]), null);
});

test("restartMediaSession sends handshake and 0x53 subblock 0x33 for normal, local, and test modes", async () => {
  for (const [mode, code, expected] of [
    ["local", 1, "0000000e01f000005301330101c9"],
    ["test", 2, "0000000e01f000005301330102c8"],
    ["normal", 3, "0000000e01f000005301330103c7"],
  ]) {
    const session = recorder();
    const events = [];
    const res = await restartMediaSession(session, mode, { onProgress: (row) => events.push(row.step) });
    assert.equal(res.mode, mode);
    assert.equal(res.code, code);
    assert.equal(res.ack.ok, true);
    assert.equal(session.framed.length, 2);
    assert.equal(hex(session.framed[0].subarray(8)), "6700ff");
    assert.equal(hex(session.framed[1].subarray(8)), "6001290100d4");
    assert.equal(session.media.length, 1);
    assert.equal(hex(session.media[0]), expected);
    assert.deepEqual(events, ["media-poll", "phone-info", "restart-ack"]);
  }
  await assert.rejects(restartMediaSession(recorder(), "invalid"), { code: "MODE" });
});

test("restartMediaSession propagates MEDIA_NAK but tolerates immediate USB disconnect on reboot", async () => {
  const nakSession = {
    async exchangeFramed() { return new Uint8Array(11); },
    async sendMedia() { throw Object.assign(new Error("refused"), { code: "MEDIA_NAK" }); },
  };
  await assert.rejects(restartMediaSession(nakSession, "test"), { code: "MEDIA_NAK" });

  const dropSession = {
    async exchangeFramed() { return new Uint8Array(11); },
    async sendMedia() { throw new Error("device disconnected"); },
  };
  const res = await restartMediaSession(dropSession, "local");
  assert.equal(res.mode, "local");
  assert.equal(res.ack.ok, false);
  assert.match(res.ack.error, /disconnected/);
});

test("rebootFromDeadMode validates mode, device PID, and template before USB I/O", async () => {
  await assert.rejects(rebootFromDeadMode({
    device: { vendorId: 0x0421, productId: 0x0106 }, mode: "bogus", template: {},
  }), { code: "MODE" });
  await assert.rejects(rebootFromDeadMode({
    device: { vendorId: 0x0421, productId: 0x032f }, mode: "local", template: {},
  }), { code: "DEVICE" });
  await assert.rejects(rebootFromDeadMode({
    device: { vendorId: 0x0421, productId: 0x0106 }, mode: "test",
  }), { code: "TEMPLATE" });
});

test("watchRestart detects non-boot service-mode PIDs such as 0421:0500", async () => {
  const usb = new EventTarget();
  const old = { vendorId: 0x0421, productId: 0x0106 };
  const watcher = watchRestart(usb, { oldDevice: old });
  const waiting = watcher.wait({ timeoutMs: 5000, settleMs: 500 });
  usb.dispatchEvent(Object.assign(new Event("disconnect"), { device: old }));
  usb.dispatchEvent(Object.assign(new Event("connect"), { device: { vendorId: 0x0421, productId: 0x0500 } }));
  const result = await waiting;
  watcher.stop();
  assert.equal(result.disconnected, true);
  assert.equal(result.booted, false);
  assert.equal(result.serviceMode, true);
  assert.equal(result.flashMode, false);
  assert.deepEqual(result.productIds, [0x0500]);
});
