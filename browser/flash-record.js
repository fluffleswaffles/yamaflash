import { FurError } from "./fur.js";

const MAX_LIMIT = 16 * 1024 * 1024;
const fail = (message) => { throw new FurError(message); };
const bytes = (value) => {
  if (!(value instanceof Uint8Array)) throw new TypeError("expected Uint8Array bytes");
};
const sum = (value) => value.reduce((total, byte) => total + byte, 0) & 255;
function limit(value, minimum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > MAX_LIMIT) throw new TypeError("invalid local serialization size limit (maximum 16 MiB)");
}

function prepareMessage(input, maxMessageLength) {
  bytes(input);
  limit(maxMessageLength, 1);
  if (input.length > maxMessageLength) fail("programming record exceeds local message limit");
  const record = Uint8Array.from(input);
  if (record.length < 5 || ![0x54, 0x56, 0x5d].includes(record[0]) || record[1] !== 1) fail("unsupported single-subblock FLASH programming record");
  const kind = record[2], size = record[3];
  const location = kind === 0x17 ? 6 : [0x27, 0x28].includes(kind) ? 37 : -1;
  const checkAt = kind === 0x17 ? 3 : 35;
  const payloadStart = 5 + size;
  if (location < 0 || size < location + 8 || record.length < payloadStart) fail("incomplete or unsupported programming record header");
  const header = record.subarray(4, 4 + size);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const payloadLength = view.getUint32(location), address = view.getUint32(location + 4);
  if (record.length - payloadStart !== payloadLength) fail("programming record length mismatch");
  if (sum(record.subarray(1, payloadStart)) !== 255) fail("record header checksum mismatch");
  if (payloadLength & 1) fail("odd payload length: XOR16 padding rule is unconfirmed");

  if (address + payloadLength > 2 ** 32) fail("programming record address range exceeds 32 bits");
  let xor = 0;
  for (let at = payloadStart; at < record.length; at += 2) xor ^= (record[at] << 8) | record[at + 1];
  if (xor !== view.getUint16(checkAt)) fail("record payload XOR16 mismatch");
  const padding = (4 - (payloadStart % 4)) % 4;
  const outputLength = record.length + padding;
  if (outputLength > maxMessageLength) fail("aligned programming message exceeds local message limit");
  const message = new Uint8Array(outputLength);
  message.set(record.subarray(0, 4 + size));

  message[4 + size] = 255 - sum(message.subarray(1, 4 + size));

  message.set(record.subarray(payloadStart), payloadStart + padding);
  return {
    message, marker: record[0], kind, header_size: size, payload_size: payloadLength,
    address, padding_bytes: padding, header_checksum_verified: true,
    payload_xor16: xor, payload_checksum_verified: true,
  };
}

export function serializeFlashProgrammingRecord(record, { maxMessageLength = 1024 * 1024 } = {}) {
  return prepareMessage(record, maxMessageLength).message;
}

export function serializeFurData(message, { routeLow, routeHigh, protocol = 1, maxFrameLength = 1024 * 1024 } = {}) {
  bytes(message);
  limit(maxFrameLength, 9);
  for (const route of [routeLow, routeHigh]) {
    if (!Number.isInteger(route) || route < 0 || route > 15) fail("FUR routing must contain two explicit nibbles");
  }
  if (!Number.isInteger(protocol) || ![0, 1].includes(protocol)) fail("unconfirmed FUR protocol");
  if (!message.length) fail("FLASH message is empty");
  const length = message.length + 8;
  if (length >= 0x80000000 || length > maxFrameLength) fail("FUR frame exceeds local length bounds");
  const frame = new Uint8Array(length);
  new DataView(frame.buffer).setUint32(0, length);
  frame.set([protocol, (routeHigh << 4) | routeLow, 0], 4);
  frame[7] = 255 - sum(frame.subarray(0, 7));
  frame.set(message, 8);
  return frame;
}

export function prepareFurProgrammingRecord(record, { routeLow, routeHigh, protocol = 1, maxFrameLength = 1024 * 1024 } = {}) {
  limit(maxFrameLength, 9);
  const prepared = prepareMessage(record, maxFrameLength - 8);
  return {
    ...prepared,
    frame: serializeFurData(prepared.message, { routeLow, routeHigh, protocol, maxFrameLength }),
    offline_only: true, usb_requests_sent: 0, upload_authorized: false,
    signature_verified: false, firmware_compatibility_verified: false,
    transaction_verified: false, flash_verified: false, replay_safe: false,
  };
}
