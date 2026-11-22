const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const fields = new Map([
  [0x01, { name: "asicId", sizes: [16, 20] }],
  [0x02, { name: "chipId", sizes: [4], repeated: true }],
  [0x12, { name: "publicId", sizes: [20] }],
  [0x13, { name: "asicMode", sizes: [1, 2] }],
  [0x14, { name: "rootIdentifier", sizes: [16] }],
  [0x15, { name: "romId", sizes: [8] }],
]);

export function parseRapuRomIdentity(raw) {
  if (!(raw instanceof Uint8Array)) throw new TypeError("ROM information must be Uint8Array");
  if (raw.length < 2 || raw.length > 0x300) throw new Error("invalid ROM information size");
  const iterationLimit = raw[0], recordCount = raw[1];
  if (iterationLimit < 2 || !recordCount) throw new Error("empty ROM identity envelope");
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const records = [], identity = { chipIds: [] }, seen = new Set();
  let offset = 2;
  for (let i = 0; i < recordCount; i++) {
    if (offset >= iterationLimit) throw new Error("ROM record count exceeds iteration limit");
    if (offset + 3 > raw.length) throw new Error("truncated ROM record header");
    const recordOffset = offset, tag = raw[offset], encodedLength = view.getUint16(offset + 1, true);

    if (encodedLength < 1) throw new Error("invalid ROM record length");
    const size = encodedLength - 1;
    offset += 3;
    if (offset + size > raw.length) throw new Error("ROM record exceeds received bytes");
    const valueHex = hex(raw.subarray(offset, offset + size));
    const field = fields.get(tag);
    if (field) {
      if (!field.sizes.includes(size)) throw new Error(`unsupported ${field.name} length`);
      if (seen.has(tag) && !field.repeated) throw new Error(`duplicate ${field.name}`);
      seen.add(tag);
      if (field.repeated) identity.chipIds.push(valueHex);
      else identity[field.name] = valueHex;
      if (tag === 0x01) identity.asicSelectionId = valueHex.slice((size === 16 ? 8 : 12) * 2);
    }
    records.push({ tag, recordOffset, encodedLength, size, valueHex, known: Boolean(field) });
    offset += size;
  }
  const identityComplete = ["asicId", "publicId", "rootIdentifier", "romId"].every((name) => identity[name] !== undefined);
  const nonzeroRootIdentifier = identity.rootIdentifier !== undefined && !/^0+$/.test(identity.rootIdentifier);
  return {
    profile: "best-005ec234-rom-information",
    iterationLimit, recordCount, bytesConsumed: offset, trailingHex: hex(raw.subarray(offset)),
    records, identity, identityComplete, nonzeroRootIdentifier,
    structureParsed: true, framingVerified: false, hardwareVerified: false,
    romResponseVerified: false, loaderSelectionVerified: false,
    firmwareCompatibilityVerified: false, flashVerified: false,
  };
}
