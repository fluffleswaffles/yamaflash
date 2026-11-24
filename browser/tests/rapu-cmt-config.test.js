import assert from "node:assert/strict";
import test from "node:test";
import { decodeRapuCmtConfigurationResponse as inspectBestCmtConfig } from "../rapu-cmt-config.js";

const block = (tag, ...value) => [tag, value.length, ...value];
const reply = (...blocks) => {
  const body = [blocks.length, ...blocks.flat()];
  return Uint8Array.of(0xc1, ...body, 255 - (body.reduce((sum, byte) => sum + byte, 0) & 255));
};
const flash = block(0x10, 0, 3, 2, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88);
const algorithm = block(0x35, 0, 0x58, 0x53, 0x52, 0);

test("C1 reads BEST's five bytes, reorders only its display, and keeps raw algorithm bytes", () => {
  const result = inspectBestCmtConfig(reply(flash, algorithm));
  assert.deepEqual(result.flashBlocks, [{
    valueHex: "0003021122334455667788", bestFlashIdFieldHex: "1122334455", bestDisplayedFlicHex: "33441122",
  }]);
  assert.deepEqual(result.requestedAlgorithms, [{ asic: 0, labelBytesHex: "58535200" }]);
  assert.equal(result.phoenixDescriptorVerified, false);
  assert.equal(result.uploadAuthorized, false);
});

test("a configuration type other than 03 is preserved without calling it the FLIC", () => {
  const result = inspectBestCmtConfig(reply(block(0x10, 0, 4, 0), flash, flash));
  assert.deepEqual(result.otherBlocks, [{ tag: 0x10, valueHex: "000400" }]);
  assert.equal(result.flashBlocks.length, 2);
});

test("rejects incorrect envelope, checksum, trailing bytes and truncations", () => {
  const good = reply(flash, algorithm);
  for (const i of [0, 1, 3, good.length - 1]) {
    const bad = good.slice();
    bad[i] ^= 1;
    assert.throws(() => inspectBestCmtConfig(bad));
  }
  for (let end = 0; end < good.length; end++) assert.throws(() => inspectBestCmtConfig(good.subarray(0, end)));
  assert.throws(() => inspectBestCmtConfig(Uint8Array.of(...good, 0)), /count/);
  assert.throws(() => inspectBestCmtConfig(reply(block(0x35))), /selector/);
});
