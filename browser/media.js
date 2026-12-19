const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
const sum = (bytes) => bytes.reduce((total, byte) => total + byte, 0) & 0xff;
const be32 = (bytes, offset) => ((bytes[offset] << 24) | (bytes[offset + 1] << 16) |
  (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;

export const ACK4 = unhex("80106f00");
export const NAK4 = unhex("82106d00");
export const LEG_CMD = 0x1001;
export const LEG_RSP = 0x0e01;
export const LEG_BCAST = 0xf001;
export const MSG_PHONE_INFO = 0x60;
export const MSG_STORE_CERT = 0x61;
export const MSG_CERT_READ = 0x62;
export const MSG_PARTITION = 0x64;
export const MSG_POLL = 0x67;
export const MSG_ALGO_CFG = 0x67;
export const MSG_STATUS = 0x52;
export const MSG_ERASE = 0x50;
export const MSG_PROGRAM = 0x54;
export const MSG_RESTART = 0x53;
export const MSG_POST_PROG = 0x6a;
export const BLOCK_HEADER = 28;

export class MediaError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "MediaError";
    this.code = code;
  }
}

export function checksum(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("checksum input must be Uint8Array");
  return (0xff - sum(bytes)) & 0xff;
}

export function flashMessage(msgId, subblocks = []) {
  if (!Number.isInteger(msgId) || msgId < 0 || msgId > 0xff) throw new TypeError("message id must be a byte");
  if (!Array.isArray(subblocks) || subblocks.length > 0xff) throw new TypeError("subblocks must be a bounded array");
  let size = 2;
  for (const block of subblocks) {
    if (!block || !(block.data instanceof Uint8Array) || block.data.length > 0xff) throw new TypeError("subblock data must fit a byte");
    size += 2 + block.data.length;
  }
  const message = new Uint8Array(size + 1);
  message[0] = msgId;
  message[1] = subblocks.length;
  let at = 2;
  for (const block of subblocks) {
    message[at] = block.kind;
    message[at + 1] = block.data.length;
    message.set(block.data, at + 2);
    at += 2 + block.data.length;
  }
  message[at] = checksum(message.subarray(1, at));
  return message;
}

export function flashMessageRaw(msgId, blob) {
  if (!(blob instanceof Uint8Array)) throw new TypeError("raw body must be Uint8Array");
  const message = new Uint8Array(3 + blob.length);
  message[0] = msgId;
  message[1] = 1;
  message.set(blob, 2);
  message[message.length - 1] = checksum(message.subarray(1, message.length - 1));
  return message;
}

export function furFrame(kind, flagbyte, payload, reserved = 0) {
  if (!(payload instanceof Uint8Array)) throw new TypeError("FUR payload must be Uint8Array");
  if (![0, 1].includes(kind) || !Number.isInteger(flagbyte)) throw new TypeError("invalid FUR kind or flag byte");
  const total = payload.length + 8;
  if (total >= 0x80000000) throw new RangeError("FUR frame is too large");
  const frame = new Uint8Array(total);
  frame[0] = total >>> 24;
  frame[1] = (total >>> 16) & 0xff;
  frame[2] = (total >>> 8) & 0xff;
  frame[3] = total & 0xff;
  frame[4] = kind;
  frame[5] = flagbyte;
  frame[6] = reserved;
  frame[7] = checksum(frame.subarray(0, 7));
  frame.set(payload, 8);
  return frame;
}

export function mediaFrame(message, leg = LEG_CMD) {
  if (!(message instanceof Uint8Array)) throw new TypeError("media message must be Uint8Array");
  return furFrame(leg & 0xff, (leg >>> 8) & 0xff, message);
}

export function parseFur(frame) {
  if (!(frame instanceof Uint8Array)) throw new TypeError("FUR frame must be Uint8Array");
  if (frame.length < 8) throw new MediaError("FUR frame is shorter than its header", "FUR_SHORT");
  const total = be32(frame, 0);
  if (total !== frame.length) throw new MediaError("FUR total length mismatch", "FUR_LENGTH");
  if (frame[6] !== 0) throw new MediaError("FUR reserved byte is not zero", "FUR_RESERVED");
  if (frame[7] !== checksum(frame.subarray(0, 7))) throw new MediaError("FUR header checksum mismatch", "FUR_CHECKSUM");
  if (frame[4] > 1) throw new MediaError("unknown FUR kind", "FUR_KIND");
  return { kind: frame[4], flagbyte: frame[5], payload: frame.slice(8), leg: frame[4] | (frame[5] << 8) };
}

export function parseFlash(message) {
  if (!(message instanceof Uint8Array)) throw new TypeError("FLASH message must be Uint8Array");
  if (message.length < 3) throw new MediaError("FLASH message is truncated", "FLASH_SHORT");
  const msgId = message[0], count = message[1], blocks = [];
  let at = 2;
  for (let index = 0; index < count; index++) {
    if (at + 2 > message.length) throw new MediaError("FLASH subblock is truncated", "FLASH_BLOCK");
    const kind = message[at], length = message[at + 1];
    if (at + 2 + length > message.length) throw new MediaError("FLASH subblock is truncated", "FLASH_BLOCK");
    blocks.push({ kind, data: message.slice(at + 2, at + 2 + length) });
    at += 2 + length;
  }
  if (at !== message.length - 1) throw new MediaError("FLASH subblocks do not reach the checksum", "FLASH_BLOCK");
  if (message[at] !== checksum(message.subarray(1, at))) throw new MediaError("FLASH checksum mismatch", "FLASH_CHECKSUM");
  return { msgId, subblocks: blocks };
}

export function parseMedia(frame) {
  const fur = parseFur(frame);
  if (fur.kind !== 1) throw new MediaError("not a media frame", "MEDIA_KIND");
  return { ...fur, ...parseFlash(fur.payload) };
}

export function programBlock(totalLength, header19, headerChecksum) {
  if (!(header19 instanceof Uint8Array) || header19.length !== 19) throw new TypeError("program header must be 19 bytes");
  if (!Number.isInteger(totalLength) || totalLength < BLOCK_HEADER) throw new TypeError("program block total is too short");
  const frame = new Uint8Array(BLOCK_HEADER);
  frame[0] = totalLength >>> 24;
  frame[1] = (totalLength >>> 16) & 0xff;
  frame[2] = (totalLength >>> 8) & 0xff;
  frame[3] = totalLength & 0xff;
  frame[4] = 0x01;
  frame[5] = 0x10;
  frame[6] = 0x00;
  frame[7] = headerChecksum;
  frame.set(header19, 8);
  frame[27] = 0;
  return frame;
}

export function controlStatus(frame) {
  if (!(frame instanceof Uint8Array) || frame.length !== 4) throw new TypeError("control frame must be 4 bytes");
  if (!(frame[0] & 0x80)) throw new MediaError("not a control status frame", "CONTROL");
  return frame[2] ? (frame[0] & 0x7f) : 0xff;
}

export const RESTART_MODES = Object.freeze({
  local: 1,
  test: 2,
  normal: 3,
});
export const mediaPoll = () => mediaFrame(flashMessage(MSG_POLL));
export const statusPoll = () => mediaFrame(flashMessage(MSG_STATUS));
export const phoneStatus = () => mediaFrame(flashMessage(MSG_PHONE_INFO, [{ kind: 0x29, data: Uint8Array.of(0) }]));
export const closeSession = (mode = "normal") => {
  const code = Object.hasOwn(RESTART_MODES, mode) ? RESTART_MODES[mode] : null;
  if (code === null) throw new TypeError("restart mode must be 'normal', 'local', or 'test'");
  return mediaFrame(flashMessage(MSG_RESTART, [{ kind: 0x33, data: Uint8Array.of(code) }]), LEG_BCAST);
};
export const erasePartition = (value) => mediaFrame(flashMessage(MSG_ERASE, [{ kind: 0x12, data: value }]));
export const restart = (mode = "normal") => closeSession(mode);
