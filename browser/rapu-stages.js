import { sha256 } from "@noble/hashes/sha2.js";

export const RAPU_OFW_SHA256 = "7d867738d76f70338d8453215aff002014d77c7c9292bb727d8b13e6da9baf6e";
export const RAPU_2C_SHA256 = "72288713b80a502a43e4fd96cadb2dfecbcd1508c8ac00e2d20929fff9ef1e28";
const OFW_SIZE = 32352, SECOND_SIZE = 46892;
const OFW_PREFIX = 0x2e6c, SECOND_PREFIX = 0x6700;
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
const setup = (request, value = 0) => ({ requestType: "vendor", recipient: "device", request, value, index: 0 });
const out = (phase, payload, value = 0) => ({ phase, direction: "out", setup: setup(0x60, value), payload });
const receive = (phase) => ({
  phase, direction: "in", setup: setup(0x61), requestedLength: 4096,
  responseVerified: false, requiresVerifiedReplyBeforeNext: true,
  responseShapeDecoder: ({
    "ofw-50-response": "decodeOfw50Response",
    "second-stage-block-response": "decodeOfw51Response",
    "second-stage-invoke-response": "decodeOfw52Response",
    "second-stage-identity-response": "decode2cCeResponse",
  })[phase] ?? null,
});

export class RapuStageError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "RapuStageError";
    this.code = code;
  }
}
const fail = (message, code) => { throw new RapuStageError(message, code); };

function reference(input, name, size, digest) {
  if (!(input instanceof Uint8Array)) throw new TypeError(`${name} must be decrypted Uint8Array`);
  if (input.length !== size) fail(`${name} reference size mismatch`, "REFERENCE_SIZE");
  const data = input.slice();
  if (hex(sha256(data)) !== digest) fail(`${name} reference SHA-256 mismatch`, "REFERENCE_HASH");
  return data;
}

export function encodeRapu2cBlock(block) {
  if (!(block instanceof Uint8Array)) throw new TypeError("2C block must be Uint8Array");
  if (block.length !== 64) fail("2C block must contain exactly 64 bytes; padding is not inferred", "BLOCK_SIZE");
  const payload = new Uint8Array(66);
  payload[0] = 0x51;
  payload.set(block, 1);
  payload[65] = (block.reduce((sum, byte) => sum + byte, 0) & 255) ^ 255;
  return payload;
}

export function prepareRapuLaterStages(ofwInput, secondInput) {
  const ofw = reference(ofwInput, "RAPU_OFW_XSR", OFW_SIZE, RAPU_OFW_SHA256);
  const second = reference(secondInput, "RAPU_2C_XSR", SECOND_SIZE, RAPU_2C_SHA256);
  const word = (data, offset) => new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(offset, true);
  const secondBase = word(ofw, 0x2c38);
  const tableSourceOffset = word(second, 0x1d4) - secondBase;
  if (secondBase !== 0x10005000 || tableSourceOffset !== 0x5930 || tableSourceOffset + 0x550 > SECOND_PREFIX || hex(ofw.subarray(0x2c28, 0x2c2a)) !== "0047") fail("unsupported OFW-to-2C handoff layout", "LAYOUT");
  const exceptionHandlers = [];
  for (let offset = 0x530c; offset < 0x5328; offset += 4) {
    const address = word(second, offset);
    if (address < secondBase || address >= secondBase + SECOND_PREFIX) fail("2C exception handler is outside uploaded prefix", "LAYOUT");
    exceptionHandlers.push(address);
  }
  const ofwPrefix = ofw.slice(0, OFW_PREFIX), secondPrefix = second.slice(0, SECOND_PREFIX);
  const steps = [
    out("ofw-load-descriptor", unhex("5601170e00000080e30100002e6c10100000bb")),
  ];
  for (let offset = 0; offset < ofwPrefix.length; offset += 4096) {
    const payload = ofwPrefix.slice(offset, offset + 4096);
    steps.push({ ...out("ofw-prefix", payload, Number(payload.length === 4096)), offset });
  }
  steps.push(
    out("additional-region-descriptor", unhex("5601170e0000001010010000000410004fdc79")),
    out("additional-region-data", unhex("00001010")),
    out("secondary-66", unhex("6601360300006164")),
    receive("ofw-startup-response"),
    out("ofw-50", unhex("5000ff")),
    receive("ofw-50-response"),
  );
  for (let offset = 0; offset < secondPrefix.length; offset += 64) {
    steps.push(
      { ...out("second-stage-block", encodeRapu2cBlock(secondPrefix.subarray(offset, offset + 64))), offset },
      { ...receive("second-stage-block-response"), offset },
    );
  }
  steps.push(
    out("second-stage-invoke", unhex("5200ff")), receive("second-stage-invoke-response"),
    out("second-stage-initialize", unhex("ce00ff")), receive("second-stage-identity-response"),
  );
  return {
    scope: "BEST RAPU RdKey bootstrap, not firmware programming",
    ofw: { referenceSha256: RAPU_OFW_SHA256, prefixSha256: hex(sha256(ofwPrefix)),
      fileSize: OFW_SIZE, uploadSize: OFW_PREFIX,
      excludedTailSize: OFW_SIZE - OFW_PREFIX, base: 0x10100000, thumbEntry: 0x10100094, prefix: ofwPrefix },
    second: { referenceSha256: RAPU_2C_SHA256, prefixSha256: hex(sha256(secondPrefix)),
      fileSize: SECOND_SIZE, uploadSize: SECOND_PREFIX,
      excludedTailSize: SECOND_SIZE - SECOND_PREFIX, base: secondBase, thumbEntry: secondBase + 0x94,
      tableSourceOffset, exceptionHandlers, prefix: secondPrefix },
    steps, referenceBytesMatched: true,
    requiresVerifiedFirstStageStartup: true, requiresVerifiedIntermediateResponses: true,
    offlineOnly: true, uploadAuthorized: false, hardwareVerified: false,
    secureBootAcceptanceVerified: false, firmwareCompatibilityVerified: false, flashVerified: false,
  };
}
