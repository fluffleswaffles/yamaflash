import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeCertRequest, encodeCertTable, parseAdlAck, parseAsicReply, parseRootReply,
  parseCertReply, adlMediaRoute, adlFlashRoute, certificateRows, CERT_KEYS, CERT_TABLE_KEYS, RAPU_CHK_ADL,
  AdlSession, WRITE_CHUNK,
} from "../adl.js";
import { symbianUsb } from "./fixtures/devices.js";
import { watchRestart } from "../flash-engine.js";

const hex = (value) => Buffer.from(value).toString("hex");
const unhex = (value) => Uint8Array.from(Buffer.from(value, "hex"));
const crc = (bytes) => (255 - bytes.reduce((sum, byte) => sum + byte, 0)) & 0xff;

function certReply(blocks) {
  const body = blocks.reduce((total, block) => total + block.length + 2, 0);
  const packet = new Uint8Array(11 + body);
  const total = packet.length;
  packet.set([total >>> 24, (total >>> 16) & 0xff, (total >>> 8) & 0xff, total & 0xff, 0x01, 0x0e, 0x00], 0);
  packet[7] = crc(packet.subarray(0, 7));
  packet[8] = 0xc6;
  packet[9] = blocks.length;
  let at = 10;
  for (const block of blocks) {
    packet[at] = 0x2c;
    packet[at + 1] = block.length;
    packet.set(block, at + 2);
    at += block.length + 2;
  }
  packet[packet.length - 1] = crc(packet.subarray(9, -1));
  return packet;
}

test("certificate requests match the simbaflash capture byte for byte", () => {
  const expected = {
    NPC: "0000001a011000d462042b0d4e504300000000000000000000e2",
    CCC: "0000001a011000d462042b0d43434300000000000000000000fa",
    HWC: "0000001a011000d462042b0d48574300000000000000000000e1",
    "R&D": "0000001a011000d462042b0d5226440000000000000000000007",
    VARIANT: "0000001a011000d462042b0d56415249414e54000000000000ae",
  };
  for (const key of Object.keys(expected)) assert.equal(hex(encodeCertRequest(key)), expected[key]);
  assert.equal(encodeCertRequest("PARTNERC").length, 26);
  assert.equal(encodeCertRequest("MDM_KEYS").length, 26);
  assert.equal(encodeCertRequest("NPC_2nd").length, 26);
  assert.throws(() => encodeCertRequest("A_NAME_LONGER_THAN_13"), RangeError);
});

test("certificate table matches the BEST rapucrtchkreq array", () => {
  assert.equal(hex(encodeCertTable(CERT_TABLE_KEYS)),
    "00000047011000a761042b0d4e5043000000000000000000002b0d434343000000000000000000002b0d485743000000000000000000002b0d52264400000000000000000000d3");
  assert.equal(encodeCertTable(CERT_TABLE_KEYS).length, 71);
  assert.equal(encodeCertTable(["NPC"]).length, 26);
});

test("seven keys in two banks produce fourteen ordered rows", () => {
  assert.equal(CERT_KEYS.length, 7);
  const rows = certificateRows();
  assert.equal(rows.length, 14);
  assert.equal(rows[0].key, "NPC");
  assert.equal(rows[7].key, "NPC_2nd");
  assert.equal(rows[13].key, "MDM_KEYS_2nd");
  assert.equal(rows[13].bank, "APE");
});

test("ADL check and ASIC replies are decoded without inventing fields", () => {
  assert.equal(parseAdlAck(unhex("80106f00")).accepted, true);
  assert.equal(parseAdlAck(unhex("80106f00")).expectedLength, 4);
  assert.equal(parseAdlAck(unhex(RAPU_CHK_ADL)).accepted, false);
  const asic = parseAsicReply(unhex("0000000b010e00e5c900ff"));
  assert.equal(asic.ok, true);
  assert.equal(asic.status, 0xc9);
  assert.equal(asic.sequence, 0xe5);
  const root = parseRootReply(unhex("00000022010e00cec5012a1500327c6b67c95da04a763defd4ba15c19ff16d9ae7ab"));
  assert.equal(root.ok, true);
  assert.equal(root.rootHashHex.length, 18);
});

test("certificate media route ignores normal-mode MTP interface 0 and matches boot ADL 0x01/0x81", () => {
  assert.equal(adlMediaRoute(symbianUsb()), null);
  const bootAdl = {
    vendorId: 0x0421, productId: 0x0106,
    configurations: [{
      configurationValue: 1,
      interfaces: [{
        interfaceNumber: 0,
        alternates: [{
          alternateSetting: 0, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0,
          endpoints: [
            { type: "bulk", direction: "out", endpointNumber: 1, packetSize: 512 },
            { type: "bulk", direction: "in", endpointNumber: 1, packetSize: 512 },
          ],
        }],
      }],
    }],
  };
  const media = adlMediaRoute(bootAdl);
  assert.equal(media.outEndpoint, 1);
  assert.equal(media.inEndpoint, 1);
  assert.equal(media.interfaceNumber, 0);
  const flash = adlFlashRoute(symbianUsb());
  assert.equal(flash.outEndpoint, 8);
  assert.equal(flash.inEndpoint, 11);
  assert.equal(flash.interfaceNumber, 15);
  assert.equal(flash.alternateSetting, 1);
  assert.equal(adlMediaRoute({ configurations: [] }), null);
  assert.equal(adlFlashRoute({ configurations: [] }), null);
});

test("certificate reply parser validates length, CRCs, marker and blocks", () => {
  const small = parseCertReply(certReply([Uint8Array.of(1, 2, 3)]));
  assert.equal(small.blocks, 1);
  assert.equal(hex(small.data), "010203");
  assert.equal(small.empty, false);
  const empty = parseCertReply(certReply([]));
  assert.equal(empty.empty, true);
  assert.equal(empty.complete, true);
  assert.throws(() => parseCertReply(new Uint8Array(8)), { code: "CERT_REPLY" });

  const plain = Uint8Array.from({ length: 4096 }, (_, index) => index & 0xff);
  const blocks = [];
  for (let offset = 0; offset < plain.length; offset += 255) blocks.push(plain.subarray(offset, offset + 255));
  const full = parseCertReply(certReply(blocks));
  assert.equal(full.data.length, 4096);
  assert.equal(full.blocks, blocks.length);
  assert.equal(Buffer.from(full.data).toString("hex"), Buffer.from(plain).toString("hex"));

  const corrupt = certReply([Uint8Array.of(1, 2, 3)]);
  corrupt[corrupt.length - 1] ^= 1;
  assert.throws(() => parseCertReply(corrupt), { code: "CERT_CRC" });
  const marker = certReply([Uint8Array.of(1, 2, 3)]);
  marker[10] = 0;
  marker[marker.length - 1] = crc(marker.subarray(9, -1));
  assert.throws(() => parseCertReply(marker), { code: "CERT_BLOCK" });
});

function sessionOver(replies, writes = []) {
  const transport = {
    async withExclusiveBulk(callback) {
      return callback({
        async write(data) { writes.push(data.slice()); return { bytesWritten: data.length }; },
        async read() { return replies.shift() ?? new Uint8Array(); },
      });
    },
    async close() { return {}; },
  };
  return { session: new AdlSession(transport), writes };
}

function statusFrame(blocks) {
  const body = blocks.reduce((total, [, data]) => total + data.length + 2, 0);
  const message = new Uint8Array(3 + body);
  message[0] = 0xc2; message[1] = blocks.length;
  let at = 2;
  for (const [kind, data] of blocks) {
    message[at] = kind; message[at + 1] = data.length;
    message.set(data, at + 2); at += 2 + data.length;
  }
  message[at] = crc(message.subarray(1, at));
  const frame = new Uint8Array(8 + message.length);
  const total = frame.length;
  frame.set([total >>> 24, (total >>> 16) & 0xff, (total >>> 8) & 0xff, total & 0xff, 0x01, 0x0e, 0x00], 0);
  frame[7] = crc(frame.subarray(0, 7));
  frame.set(message, 8);
  return frame;
}

test("a whole programming record is one message split only into 64 KiB USB transfers", async () => {
  const { session, writes } = sessionOver([Uint8Array.of(0x80, 0x10, 0x6f, 0x00)]);
  const frame = new Uint8Array(4 * WRITE_CHUNK + 28).fill(0x5a);
  await session.sendMedia(frame, { timeoutMs: 1000 });
  assert.deepEqual(writes.map((part) => part.length), [65536, 65536, 65536, 65536, 28]);
  assert.equal(Buffer.concat(writes).length, frame.length);
  assert.equal(hex(Buffer.concat(writes)), hex(frame));
});

test("a short media command still travels in a single transfer", async () => {
  const { session, writes } = sessionOver([Uint8Array.of(0x80, 0x10, 0x6f, 0x00)]);
  await session.sendMedia(new Uint8Array(14), { timeoutMs: 1000 });
  assert.deepEqual(writes.map((part) => part.length), [14]);
});

test("STATUS parses a clean C2 reply and surfaces the programming-error subblock", async () => {
  const clean = sessionOver([statusFrame([])]);
  const ok = await clean.session.readStatus();
  assert.equal(ok.error, null);
  assert.equal(ok.parseError, null);
  assert.deepEqual(ok.subblocks, []);

  const report = Uint8Array.of(0x00, 0x05, 0x08, 0x00, 0x14, 0x44, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x04);
  const failed = sessionOver([statusFrame([[0x16, report]])]);
  const status = await failed.session.readStatus();
  assert.equal(status.error.type, 5);
  assert.equal(hex(Uint8Array.from(status.subblocks[0].hex.match(/../g), (pair) => parseInt(pair, 16))), hex(report));
});

test("status 1 means wait for the continuation, not a refusal", async () => {
  const { session, writes } = sessionOver([
    Uint8Array.of(0x81, 0x10, 0x6f, 0x00),
    Uint8Array.of(0x81, 0x10, 0x6f, 0x00),
    Uint8Array.of(0x80, 0x10, 0x6f, 0x00),
  ]);
  const result = await session.sendMedia(new Uint8Array(64), { timeoutMs: 1000 });
  assert.equal(result.status, 0);
  assert.equal(writes.length, 1);
});

test("openCertificateTable waits past status 1 continuation before accepting ACK", async () => {
  const { session, writes } = sessionOver([
    Uint8Array.of(0x81, 0x10, 0x6f, 0x00),
    Uint8Array.of(0x80, 0x10, 0x6f, 0x00),
  ]);
  const ack = await session.openCertificateTable({ timeoutMs: 1000 });
  assert.equal(ack.accepted, true);
  assert.equal(ack.status, 0);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 71);
});

test("a status 2 control frame is a typed media refusal", async () => {
  const { session } = sessionOver([Uint8Array.of(0x82, 0x10, 0x6d, 0x00)]);
  await assert.rejects(session.sendMedia(new Uint8Array(64), { timeoutMs: 1000 }), { code: "MEDIA_NAK" });
});

test("a control ACK before the STATUS data reply is skipped, not parsed as length", async () => {
  const clean = statusFrame([]);
  const { session } = sessionOver([
    Uint8Array.of(0x80, 0x10, 0x6f, 0x00),
    clean,
  ]);
  const status = await session.readStatus();
  assert.equal(status.error, null);
  assert.equal(status.length, clean.length);
});

test("STATUS gives up when no data reply ever arrives", async () => {
  const { session } = sessionOver([
    Uint8Array.of(0x80, 0x10, 0x6f, 0x00),
    Uint8Array.of(0x80, 0x10, 0x6f, 0x00),
    Uint8Array.of(0x80, 0x10, 0x6f, 0x00),
  ]);
  await assert.rejects(session.readStatus(), { code: "STATUS_REPLY" });
});

test("subblock 0x15 is decoded as bad-block counters, not as an error", async () => {
  const data = Uint8Array.from(Buffer.from("0003000000000e0000000e00000000", "hex"));
  const { session } = sessionOver([statusFrame([[0x15, data]])]);
  const status = await session.readStatus();
  assert.equal(status.error, null);
  assert.equal(status.subblocks[0].kind, 0x15);
  assert.equal(status.subblocks[0].asic, 0);
  assert.equal(status.subblocks[0].badBlocks, 14);
  assert.equal(status.subblocks[0].correctableEcc, 0);
});

test("a connect event for another vendor is ignored by the restart watcher", async () => {
  const usb = new EventTarget();
  const watcher = watchRestart(usb, { oldDevice: { vendorId: 0x0421, productId: 0x0106 } });
  usb.dispatchEvent(Object.assign(new Event("connect"), { device: { vendorId: 0x1234, productId: 0x5678 } }));
  usb.dispatchEvent(Object.assign(new Event("connect"), { device: { vendorId: 0x0421, productId: 0x0106 } }));
  const result = await watcher.wait({ timeoutMs: 100 });
  watcher.stop();
  assert.deepEqual(result.productIds, [0x0106]);
  assert.equal(result.flashMode, true);
});
