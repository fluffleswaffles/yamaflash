import { FurError } from "./fur.js";
import { serializeFurData } from "./flash-record.js";

const fail = (message) => { throw new FurError(message); };
const byte = (value) => Number.isInteger(value) && value >= 0 && value <= 255;

function selected(metadata, tag) {
  if (!Array.isArray(metadata)) throw new TypeError("metadata must be an array");
  for (const row of metadata) {
    if (!row || !byte(row.tag)) throw new TypeError("metadata tags must be explicit bytes");
  }
  return metadata.filter((row) => row.tag === tag);
}

function valueBytes(row, maxSize) {
  if (typeof row.value_hex !== "string" || row.value_hex.length > maxSize * 2 ||
      !/^(?:[0-9a-fA-F]{2})*$/.test(row.value_hex)) fail("invalid or oversized metadata value_hex");
  const size = row.value_hex.length / 2;
  if (row.size !== undefined && (!Number.isInteger(row.size) || row.size !== size)) fail("metadata size does not match value_hex");
  const value = new Uint8Array(size);
  for (let i = 0; i < size; i++) value[i] = parseInt(row.value_hex.slice(i * 2, i * 2 + 2), 16);
  return value;
}

function nested(value) {
  if (!value.length) fail("metadata subblock count is missing");
  const blocks = [];
  let offset = 1;
  for (let i = 0; i < value[0]; i++) {
    if (offset + 2 > value.length) fail("truncated metadata subblock header");
    const end = offset + 2 + value[offset + 1];
    if (end > value.length) fail("truncated metadata subblock value");
    blocks.push(value.subarray(offset, end));
    offset = end;
  }
  if (offset !== value.length) fail("metadata count does not exhaust its value");
  return blocks;
}

export function serializeFlashCommand(messageId, blocks = []) {
  if (!byte(messageId) || !Array.isArray(blocks) || blocks.length > 255) fail("FLASH id/count overflow");
  let length = 3;
  for (const block of blocks) {
    if (!(block instanceof Uint8Array)) throw new TypeError("FLASH subblock must be Uint8Array");
    if (block.length < 2 || block.length !== block[1] + 2) fail("invalid FLASH subblock");
    length += block.length;
  }
  const message = new Uint8Array(length);
  message.set([messageId, blocks.length]);
  let offset = 2;
  for (const block of blocks) {
    message.set(block, offset);
    offset += block.length;
  }
  let sum = 0;
  for (let i = 1; i < offset; i++) sum += message[i];
  message[offset] = 255 - (sum & 255);
  return message;
}

export function serializeMetadataCommand(metadata, tag) {
  if (tag !== 0xc8 && tag !== 0xee) fail("only C8 erase and EE partition metadata are supported");
  const rows = selected(metadata, tag);
  if (!rows.length) return null;
  if (rows.length !== 1) fail("ambiguous duplicate command metadata");
  const blocks = nested(valueBytes(rows[0], 1 + 255 * 257));
  if (!blocks.length) return null;
  return serializeFlashCommand(tag === 0xc8 ? 0x50 : 0x64, blocks);
}

export function serializeAlgorithmConfiguration(metadata, targetAsic) {
  if (!byte(targetAsic)) fail("target ASIC must be an explicit byte");
  const rows = selected(metadata, 0xc4);
  if (rows.length > 255) fail("FLASH configuration subblock count overflow");
  const blocks = rows.map((row) => {
    const value = valueBytes(row, 255);
    if (value.length < 2) fail("C4 configuration has no supported nonempty data tail");
    const block = new Uint8Array(value.length + 2);
    block.set([0x38, value.length, targetAsic]);
    block.set(value.subarray(1), 3);
    return block;
  });
  return blocks.length ? serializeFlashCommand(0x67, blocks) : null;
}

export function prepareFurMetadataCommand(metadata, {
  tag, targetAsic, routeLow, routeHigh, protocol = 1, maxFrameLength = 1024 * 1024,
} = {}) {
  if (![0xc8, 0xee, 0xc4].includes(tag)) fail("unsupported FLASH metadata command tag");
  if (tag !== 0xc4 && targetAsic !== undefined) fail("targetAsic applies only to C4 configuration");
  const message = tag === 0xc4 ? serializeAlgorithmConfiguration(metadata, targetAsic) : serializeMetadataCommand(metadata, tag);
  const frame = message === null ? null :
    serializeFurData(message, { routeLow, routeHigh, protocol, maxFrameLength });
  return {
    source_tag: tag, target_asic: tag === 0xc4 ? targetAsic : null,
    omitted: message === null, message, frame,
    offline_only: true, usb_requests_sent: 0, upload_authorized: false,
    erase_ranges_verified: false, partition_layout_verified: false,
    firmware_compatibility_verified: false, signature_verified: false,
    transaction_verified: false, flash_verified: false, replay_safe: false,
  };
}
