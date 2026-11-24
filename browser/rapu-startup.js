const phases = Object.freeze(["first-stage-response-1", "first-stage-response-2", "secondary-59-response"]);
const hex = (data) => Array.from(data, (byte) => byte.toString(16).padStart(2, "0")).join("");
export const RAPU_MEDIA1_ALIVE_REPLY_HEX = "c300ff";

export class RapuStartupError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "RapuStartupError";
    this.code = code;
  }
}
const fail = (message, code) => { throw new RapuStartupError(message, code); };

export function inspectRapuFirstStageResponses(transcript) {
  if (!Array.isArray(transcript)) throw new TypeError("startup transcript must be an array");
  if (transcript.length !== phases.length) fail("expected exactly three ordered RAPU responses", "SEQUENCE");
  const responses = [];
  for (const [i, entry] of transcript.entries()) {
    if (!entry || entry.phase !== phases[i]) fail("wrong or repeated RAPU response phase", "SEQUENCE");
    const setup = entry.setup;
    if (!setup || setup.requestType !== "vendor" || setup.recipient !== "device" || setup.request !== 0x61 || setup.value !== 0 || setup.index !== 0 || entry.requestedLength !== 0x1000) fail("response does not belong to the recovered C0/61 request", "REQUEST");
    if (entry.status !== "ok") fail("startup USB transfer did not complete successfully", "TRANSFER");
    if (!(entry.data instanceof Uint8Array)) throw new TypeError("response data must be Uint8Array");
    if (!entry.data.length || entry.data.length > entry.requestedLength) fail("empty or oversized startup response", "RESPONSE_SIZE");
    responses.push({ phase: entry.phase, bytesReceived: entry.data.length, rawHex: hex(entry.data) });
  }
  const earlierMarkerSeen = responses.slice(0, 2).some(({ rawHex }) => rawHex.startsWith(RAPU_MEDIA1_ALIVE_REPLY_HEX));
  const secondaryReply = responses[2].rawHex;
  return {
    profile: "best-005ec234-rapu-first-stage",
    responses, transcriptShapeValid: true,
    responseGrammarRecovered: false, firstStageStartedVerified: false,
    secondary59Marker: {
      expectedHex: RAPU_MEDIA1_ALIVE_REPLY_HEX,
      match: secondaryReply === RAPU_MEDIA1_ALIVE_REPLY_HEX ? "exact"
        : secondaryReply.startsWith(RAPU_MEDIA1_ALIVE_REPLY_HEX) ? "prefix-only" : "none",
      earlierMarkerSeen, commandCorrelated: false,
    },
    nextStageAllowed: false, uploadAuthorized: false,
    offlineOnly: true, hardwareVerified: false, flashVerified: false,
    reason: "BOOT_MEDIA1 has a static alive reply",
  };
}

export function requireRapuFirstStageStartup(transcript) {
  inspectRapuFirstStageResponses(transcript);
  fail("RAPU first-stage startup is unverified; do not upload OFW or retry OUT57", "STARTUP_UNVERIFIED");
}
