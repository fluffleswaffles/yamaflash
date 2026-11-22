import assert from "node:assert/strict";
import test from "node:test";
import { encodeRapu2cBlock } from "../rapu-stages.js";
import { decodeOfw50Response, decodeOfw51Response, decodeOfw52Response, decode2cCeResponse } from "../rapu-responses.js";

function best(size) {
  const bytes = new Uint8Array(size).fill(0xa6);
  bytes.set([0x42, 0x45, 0x53, 0x54, 0x20]);
  return bytes;
}
const request = () => encodeRapu2cBlock(Uint8Array.from({ length: 64 }, (_, i) => i));
const invoke = () => Uint8Array.of(0x52, 0, 0xcc);

test("OFW50: exactly 132 bytes and BEST-space", () => {
  const raw = best(132), result = decodeOfw50Response(raw);
  assert.equal(result.command, 0x50);
  assert.equal(result.stage, "OFW");
  assert.equal(result.opaqueHex, "a6".repeat(127));
  assert.equal(result.challengeVerified, false);
  raw.fill(0);
  assert.equal(result.rawHex.slice(0, 10), "4245535420");
});

test("OFW51: 65-byte echo excludes checksum, checks all 64 data bytes", () => {
  const sent = request(), echoed = sent.slice(0, 65);
  const result = decodeOfw51Response(echoed, sent);
  assert.equal(result.echoMatchesRequest, true);
  assert.equal(result.dataHex, Buffer.from(sent.subarray(1, 65)).toString("hex"));
  assert.equal(result.loaderChecksumValidationVerified, false);
  assert.equal(result.ramContentsVerified, false);
  for (let i = 1; i < echoed.length; i++) {
    const corrupt = echoed.slice(); corrupt[i] ^= 1;
    assert.throws(() => decodeOfw51Response(corrupt, sent), { code: "ECHO" });
  }
  const wrongOpcode = echoed.slice(); wrongOpcode[0] = 0x52;
  assert.throws(() => decodeOfw51Response(wrongOpcode, sent), { code: "OPCODE" });
});

test("OFW51: wrong original request or checksum is rejected even if echo matches", () => {
  const sent = request();
  const corruptChecksum = sent.slice(); corruptChecksum[65] ^= 1;
  assert.throws(() => decodeOfw51Response(sent.slice(0, 65), corruptChecksum), { code: "REQUEST_CHECKSUM" });
  const wrongOpcode = sent.slice(); wrongOpcode[0] = 0x50;
  assert.throws(() => decodeOfw51Response(sent.slice(0, 65), wrongOpcode), { code: "REQUEST" });
  for (const size of [0, 64, 65, 67]) {
    assert.throws(() => decodeOfw51Response(sent.slice(0, 65), new Uint8Array(size)), { code: "REQUEST" });
  }
  assert.throws(() => decodeOfw51Response(sent.slice(0, 65), undefined), TypeError);
});

test("OFW52: fixed request 52 00 FF yields only 52 00 CC, before branch", () => {
  const result = decodeOfw52Response(invoke());
  assert.equal(result.invokeMarkerObserved, true);
  assert.equal(result.secondStageExecutionVerified, false);
  assert.throws(() => decodeOfw52Response(Uint8Array.of(0x52, 0, 0xff)), { code: "MARKER" });
  assert.throws(() => decodeOfw52Response(Uint8Array.of(0x52, 1, 0xcc)), { code: "MARKER" });
  assert.throws(() => decodeOfw52Response(Uint8Array.of(0x51, 0, 0xcc)), { code: "OPCODE" });
});

test("2C CE: exactly 45 bytes, BEST-space then opaque 40-byte internal buffer", () => {
  const result = decode2cCeResponse(best(45));
  assert.equal(result.command, 0xce);
  assert.equal(result.stage, "2C");
  assert.equal(result.internalBufferHex, "a6".repeat(40));
  assert.equal(result.identityVerified, false);
  assert.equal(result.rootIdentifier, undefined);
  assert.equal(result.publicId, undefined);
});

test("all truncations, extra data, zero replies and cross-stage formats fail", () => {
  for (const [decode, valid] of [
    [decodeOfw50Response, best(132)],
    [(raw) => decodeOfw51Response(raw, request()), request().slice(0, 65)],
    [decodeOfw52Response, invoke()],
    [decode2cCeResponse, best(45)],
  ]) {
    for (let size = 0; size < valid.length; size++) { assert.throws(() => decode(valid.slice(0, size)), { code: "LENGTH" }); }
    assert.throws(() => decode(Uint8Array.from([...valid, 0])), { code: "LENGTH" });
    assert.throws(() => decode(new Uint8Array(valid.length)));
    assert.throws(() => decode([]), TypeError);
  }
  assert.throws(() => decodeOfw50Response(best(45)), { code: "LENGTH" });
  assert.throws(() => decode2cCeResponse(best(132)), { code: "LENGTH" });
  for (const decode of [decodeOfw50Response, decodeOfw52Response, decode2cCeResponse]){ assert.throws(() => decode(Uint8Array.of(0xc3)), { code: "LENGTH" }); }
});

test("BEST must include the fifth space byte, never accept a four-byte prefix or zero padding rule", () => {
  for (const [decode, size] of [[decodeOfw50Response, 132], [decode2cCeResponse, 45]]) {
    for (let i = 0; i < 5; i++) {
      const corrupt = best(size); corrupt[i] ^= 1;
      assert.throws(() => decode(corrupt), { code: "SIGNATURE" });
    }
    const zeroBody = best(size); zeroBody.fill(0, 5);
    assert.equal(decode(zeroBody).responseShapeValid, true);
  }
});

test("identical old echoes remain indistinguishable; no response authorizes loading", () => {
  const sent = request(), echoed = sent.slice(0, 65);
  for (const result of [decodeOfw50Response(best(132)), decodeOfw51Response(echoed, sent),
    decodeOfw52Response(invoke()), decode2cCeResponse(best(45))]) {
    for (const flag of ["hardwareVerified", "authenticated", "commandCorrelated", "flashVerified", "nextStageAllowed", "uploadAuthorized"]) assert.equal(result[flag], false);
  }
  assert.equal(decodeOfw51Response(echoed, sent).replayDistinguishable, false);
  assert.equal(decodeOfw51Response(echoed, sent).replayDistinguishable, false);
});

test("nonzero byteOffset is respected for replies and original requests", () => {
  function offset(bytes) {
    const backing = new Uint8Array(bytes.length + 9).fill(0xee);
    backing.set(bytes, 7);
    return backing.subarray(7, 7 + bytes.length);
  }
  assert.equal(decodeOfw50Response(offset(best(132))).bytesReceived, 132);
  assert.equal(decode2cCeResponse(offset(best(45))).bytesReceived, 45);
  assert.equal(decodeOfw52Response(offset(invoke())).invokeMarkerObserved, true);
  assert.equal(decodeOfw51Response(offset(request().slice(0, 65)), offset(request())).echoMatchesRequest, true);
});
