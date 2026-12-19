import assert from "node:assert/strict";
import test from "node:test";
import {
  ACK4, NAK4, LEG_BCAST, checksum, flashMessage,
  mediaFrame, parseMedia, parseFur, programBlock, controlStatus, mediaPoll,
  statusPoll, phoneStatus, closeSession, erasePartition, restart,
  MSG_ERASE, MSG_RESTART,
} from "../media.js";

const hex = (value) => Buffer.from(value).toString("hex");
const unhex = (value) => Uint8Array.from(Buffer.from(value, "hex"));

test("real BEST erase and restart vectors keep both checksums", () => {
  const erase = unhex("5001120b0003000cc80000107bffff81");
  assert.equal(checksum(erase.subarray(1, -1)), erase[erase.length - 1]);
  assert.equal(hex(flashMessage(MSG_RESTART, [{ kind: 0x33, data: Uint8Array.of(2) }])), "5301330102c8");
  assert.equal(hex(mediaFrame(flashMessage(MSG_RESTART, [{ kind: 0x33, data: Uint8Array.of(2) }]), LEG_BCAST)),
    "0000000e01f000005301330102c8");
});

test("media poll, status and phone info match the simbaflash frames", () => {
  assert.equal(hex(mediaPoll()), "0000000b011000e36700ff");
  assert.equal(hex(statusPoll()), "0000000b011000e35200ff");
  assert.equal(hex(phoneStatus()), "0000000e011000e06001290100d4");
  assert.equal(hex(closeSession()), "0000000e01f000005301330103c7");
  assert.equal(hex(closeSession("test")), "0000000e01f000005301330102c8");
  const value = unhex("0003000cc80000107bffff");
  assert.equal(hex(erasePartition(value)), "00000018011000d65001120b0003000cc80000107bffff81");
});

test("parseMedia validates both envelopes and the subblocks", () => {
  const parsed = parseMedia(mediaPoll());
  assert.equal(parsed.msgId, 0x67);
  assert.equal(parsed.leg, 0x1001);
  assert.equal(parsed.subblocks.length, 0);
  const status = parseMedia(statusPoll());
  assert.equal(status.msgId, 0x52);
  const bad = mediaPoll();
  bad[bad.length - 1] ^= 1;
  assert.throws(() => parseMedia(bad), { code: "FLASH_CHECKSUM" });
  const furBad = mediaPoll();
  furBad[7] ^= 1;
  assert.throws(() => parseFur(furBad), { code: "FUR_CHECKSUM" });
});

test("control status distinguishes ACK and NAK", () => {
  assert.equal(controlStatus(ACK4), 0);
  assert.equal(controlStatus(NAK4), 2);
  assert.throws(() => controlStatus(Uint8Array.of(0, 0, 0, 0)), { code: "CONTROL" });
});

test("program block is 28 bytes with the 19-byte head and pad", () => {
  const head = Uint8Array.from({ length: 19 }, (_, index) => index);
  const block = programBlock(0x10000, head, 0xaa);
  assert.equal(block.length, 28);
  assert.equal(hex(block.subarray(0, 8)), "00010000011000aa");
  assert.equal(block[8], 0);
  assert.equal(block[18], 10);
  assert.equal(block[27], 0);
  assert.throws(() => programBlock(28, new Uint8Array(18), 0), TypeError);
});

test("restart builders stay byte-identical and support local, test, and normal modes", () => {
  assert.equal(hex(restart()), "0000000e01f000005301330103c7");
  assert.equal(hex(restart("normal")), "0000000e01f000005301330103c7");
  assert.equal(hex(restart("test")), "0000000e01f000005301330102c8");
  assert.equal(hex(restart("local")), "0000000e01f000005301330101c9");
  assert.equal(hex(closeSession("local")), "0000000e01f000005301330101c9");
  assert.equal(hex(closeSession("test")), "0000000e01f000005301330102c8");
  assert.equal(hex(closeSession("normal")), "0000000e01f000005301330103c7");
  assert.throws(() => restart("invalid"), TypeError);
  assert.equal(hex(flashMessage(MSG_ERASE, [{ kind: 0x12, data: unhex("0003000cc80000107bffff") }])),
    "5001120b0003000cc80000107bffff81");
});
