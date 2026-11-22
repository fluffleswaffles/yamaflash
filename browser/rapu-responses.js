const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const signature = [0x42, 0x45, 0x53, 0x54, 0x20];

export class RapuResponseError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "RapuResponseError";
    this.code = code;
  }
}
const fail = (message, code) => { throw new RapuResponseError(message, code); };
function bytes(data, name) {
  if (!(data instanceof Uint8Array)) throw new TypeError(`${name} must be Uint8Array`);
}
function length(data, expected) {
  bytes(data, "response");
  if (data.length !== expected) fail(`expected exactly ${expected} response bytes, got ${data.length}`, "LENGTH");
}
function best(data, expected) {
  length(data, expected);
  if (!signature.every((byte, i) => data[i] === byte)) fail("missing exact BEST-space signature", "SIGNATURE");
}
function report(stage, command, raw) {
  return {
    stage, command, bytesReceived: raw.length, rawHex: hex(raw),
    responseShapeValid: true, offlineOnly: true, hardwareVerified: false,
    authenticated: false, commandCorrelated: false, flashVerified: false,
    nextStageAllowed: false, uploadAuthorized: false,
  };
}

export function decodeOfw50Response(raw) {
  best(raw, 0x84);
  return {
    ...report("OFW", 0x50, raw), opaqueHex: hex(raw.subarray(5)),
    challengeVerified: false,
  };
}

export function decodeOfw51Response(raw, requestPayload) {
  bytes(requestPayload, "requestPayload");
  if (requestPayload.length !== 66 || requestPayload[0] !== 0x51) fail("expected the original 66-byte command51 request", "REQUEST");
  const sum = requestPayload.subarray(1, 65).reduce((total, byte) => total + byte, 0);
  if (requestPayload[65] !== ((sum & 255) ^ 255)) fail("invalid original command51 checksum", "REQUEST_CHECKSUM");
  length(raw, 0x41);
  if (raw[0] !== 0x51) fail("unexpected command51 echo opcode", "OPCODE");
  if (!raw.every((byte, i) => byte === requestPayload[i])) fail("command51 echo differs from request data", "ECHO");
  return {
    ...report("OFW", 0x51, raw), dataHex: hex(raw.subarray(1)), echoMatchesRequest: true,
    loaderChecksumValidationVerified: false, ramContentsVerified: false, replayDistinguishable: false,
  };
}

export function decodeOfw52Response(raw) {
  length(raw, 3);
  if (raw[0] !== 0x52) fail("unexpected command52 response opcode", "OPCODE");
  if (raw[1] !== 0 || raw[2] !== 0xcc) fail("expected command52 response 52 00 CC", "MARKER");
  return {
    ...report("OFW", 0x52, raw), invokeMarkerObserved: true,
    secondStageExecutionVerified: false,
  };
}

export function decode2cCeResponse(raw) {
  best(raw, 0x2d);
  return {
    ...report("2C", 0xce, raw), internalBufferHex: hex(raw.subarray(5)),
    identityVerified: false,
  };
}
