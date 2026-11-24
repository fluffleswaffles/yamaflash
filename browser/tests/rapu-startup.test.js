import assert from "node:assert/strict";
import test from "node:test";
import { inspectRapuFirstStageResponses, requireRapuFirstStageStartup } from "../rapu-startup.js";

function transcript(bytes = [0xc3]) {
  return ["first-stage-response-1", "first-stage-response-2", "secondary-59-response"].map((phase) => ({
    phase, setup: { requestType: "vendor", recipient: "device", request: 0x61, value: 0, index: 0 },
    requestedLength: 4096, status: "ok", data: Uint8Array.from(bytes),
  }));
}

test("well-shaped replies are raw evidence only, never verified startup", () => {
  const records = transcript(), before = structuredClone(records);
  const result = inspectRapuFirstStageResponses(records);
  assert.equal(result.transcriptShapeValid, true);
  assert.deepEqual(result.responses.map((r) => r.rawHex), ["c3", "c3", "c3"]);
  for (const field of ["responseGrammarRecovered", "firstStageStartedVerified", "nextStageAllowed", "uploadAuthorized", "hardwareVerified", "flashVerified"]) { assert.equal(result[field], false); }
  assert.deepEqual(records, before);
  records[0].data.fill(0);
  assert.equal(result.responses[0].rawHex, "c3");
});

test("RAPIDO C3, zero, arbitrary bytes and full replies cannot authorize OFW upload", () => {
  for (const bytes of [[0xc3], [0], [1], [0x59, 1, 0x3e, 0, 0xc0], new Uint8Array(4096).fill(0xff)]) {
    const records = transcript(bytes);
    assert.equal(inspectRapuFirstStageResponses(records).nextStageAllowed, false);
    assert.throws(() => requireRapuFirstStageStartup(records), { code: "STARTUP_UNVERIFIED" });
  }
});

test("missing, extra, out-of-order and repeated response phases fail", () => {
  for (const records of [[], transcript().slice(0, 2), [...transcript(), transcript()[0]],
    transcript().reverse(), [transcript()[0], transcript()[0], transcript()[2]]]) {
    assert.throws(() => inspectRapuFirstStageResponses(records), { code: "SEQUENCE" });
    assert.throws(() => requireRapuFirstStageStartup(records), { code: "SEQUENCE" });
  }
});

test("stalls, timeout, disconnect, missing status and malformed/empty data fail", () => {
  for (let i = 0; i < 3; i++) {
    for (const status of ["stall", "babble", "timeout", "disconnect", undefined]) {
      const records = transcript(); records[i].status = status;
      assert.throws(() => requireRapuFirstStageStartup(records), { code: "TRANSFER" });
    }
    for (const data of [new Uint8Array(), new Uint8Array(4097)]) {
      const records = transcript(); records[i].data = data;
      assert.throws(() => requireRapuFirstStageStartup(records), { code: "RESPONSE_SIZE" });
    }
    const records = transcript(); records[i].data = [0xc3];
    assert.throws(() => requireRapuFirstStageStartup(records), TypeError);
  }
});

test("different request, interface recipient, value/index or read length fail", () => {
  for (const change of [{ request: 0x56 }, { request: 0x60 }, { requestType: "standard" }, { recipient: "interface" }, { value: 1 }, { index: 1 }]) {
    const records = transcript(); Object.assign(records[0].setup, change);
    assert.throws(() => inspectRapuFirstStageResponses(records), { code: "REQUEST" });
  }
  const records = transcript(); records[0].requestedLength = 512;
  assert.throws(() => inspectRapuFirstStageResponses(records), { code: "REQUEST" });
});

test("report flags are not capabilities", () => {
  const records = transcript();
  const buffer = Uint8Array.of(0xff, 0x12, 0x34, 0xff);
  records[0].data = buffer.subarray(1, 3);
  const result = inspectRapuFirstStageResponses(records);
  assert.equal(result.responses[0].rawHex, "1234");
  result.firstStageStartedVerified = true; result.nextStageAllowed = true;
  assert.throws(() => requireRapuFirstStageStartup(result), TypeError);
  records.firstStageStartedVerified = true;
  assert.throws(() => requireRapuFirstStageStartup(records), { code: "STARTUP_UNVERIFIED" });
});

test("media-1 alive marker records exact, padded and earlier replies without arming a stage", () => {
  const records = transcript([0]);
  records[2].data = Uint8Array.of(0xc3, 0, 0xff);
  const exact = inspectRapuFirstStageResponses(records);
  assert.deepEqual(exact.secondary59Marker, {
    expectedHex: "c300ff", match: "exact", earlierMarkerSeen: false, commandCorrelated: false,
  });
  records[0].data = Uint8Array.of(0xc3, 0, 0xff, 0);
  records[2].data = records[0].data;
  const padded = inspectRapuFirstStageResponses(records);
  assert.equal(padded.secondary59Marker.match, "prefix-only");
  assert.equal(padded.secondary59Marker.earlierMarkerSeen, true);
  assert.throws(() => requireRapuFirstStageStartup(records), { code: "STARTUP_UNVERIFIED" });
});
