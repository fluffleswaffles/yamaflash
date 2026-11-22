const replacements = new Map([[0xe2, 0xe4], [0xe3, 0xe5], [0xe9, 0xea]]);
const equal = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

function bytes(value, name) {
  if (!(value instanceof Uint8Array)) throw new TypeError(`${name} must be Uint8Array`);
}

export function inspectRapuLoader(data) {
  bytes(data, "loader");
  if (data.length < 9 || ![0xb0, 0xb1].includes(data[0])) throw new Error("expected decrypted B0/B1 FG loader");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const headerSize = view.getUint32(1), declaredRecordCount = view.getUint32(5);
  const bodyOffset = 5 + headerSize;
  if (headerSize < 4 || bodyOffset > data.length) throw new Error("invalid FG header boundary");
  const records = [];
  let offset = 9;
  while (offset < bodyOffset) {
    if (records.length >= declaredRecordCount) throw new Error("FG record count does not exhaust header");
    const recordOffset = offset, tag = data[offset++];
    const width = [0xe4, 0xe5, 0xea].includes(tag) ? 2 : 1;
    if (offset + width > bodyOffset) throw new Error("truncated FG metadata length");
    const size = width === 2 ? view.getUint16(offset) : data[offset];
    offset += width;
    if (offset + size > bodyOffset) throw new Error("FG metadata exceeds header");
    records.push({ tag, recordOffset, dataOffset: offset, size });
    offset += size;
  }
  const rootSets = [...replacements.values()].map((tag) => new Set(records.filter((r) => r.tag === tag && r.size >= (tag === 0xea ? 32 : 20)).map((r) => hex(data.subarray(r.dataOffset, r.dataOffset + 16)))));
  return {
    type: data[0], headerSize, declaredRecordCount, parsedRecordCount: records.length,
    countMatches: declaredRecordCount === records.length,
    bodyOffset, bodySize: data.length - bodyOffset, records,
    commonReplacementRoots: [...rootSets[0]].filter((root) => rootSets.every((s) => s.has(root))).sort(),
  };
}

export function prepareRapuLoader(data, rootIdentifier, { patchMarkers = true } = {}) {
  bytes(data, "loader");
  bytes(rootIdentifier, "rootIdentifier");
  if (rootIdentifier.length !== 16) throw new Error("root identifier must contain exactly sixteen bytes");
  if (typeof patchMarkers !== "boolean") throw new TypeError("patchMarkers must be boolean");
  const report = inspectRapuLoader(data);
  const body = data.slice(report.bodyOffset), patches = [], regions = [];
  const descriptors = report.records.filter((r) => replacements.has(r.tag));
  if (!descriptors.length) throw new Error("FG loader has no root descriptors");
  for (const descriptor of descriptors) {
    if (descriptor.size < 24) throw new Error("truncated FG root descriptor");
    const value = data.subarray(descriptor.dataOffset, descriptor.dataOffset + descriptor.size);
    const tail = new DataView(value.buffer, value.byteOffset + value.length - 4, 4);
    const destination = tail.getUint16(0), size = tail.getUint16(2);
    if (!size || destination + size > body.length) throw new Error("FG patch exceeds destination");
    if (regions.some(([start, end]) => destination < end && destination + size > start)) throw new Error("overlapping FG root regions");
    regions.push([destination, destination + size]);
    if (equal(value.subarray(0, 16), rootIdentifier)) continue;
    const tag = replacements.get(descriptor.tag);
    const candidates = report.records.filter((r) => r.tag === tag && r.size >= 16 && equal(data.subarray(r.dataOffset, r.dataOffset + 16), rootIdentifier));
    if (candidates.length !== 1) throw new Error("missing or ambiguous FG root replacement");
    const replacement = candidates[0], prefix = tag === 0xea ? 32 : 20;
    if (replacement.size < prefix + size) throw new Error("FG patch exceeds source");
    const source = replacement.dataOffset + prefix;
    body.set(data.subarray(source, source + size), destination);
    patches.push({ tag: descriptor.tag, destination, size, source });
  }
  const markerPatches = [];
  if (patchMarkers) {
    const offset = body[0x14] === 0x4b ? 0x34 : 0x14;
    if (offset + 4 > body.length) throw new Error("FG body too short for ULO marker");
    body.set([0x55, 0x4c, 0x4f, 0], offset);
    markerPatches.push({ offset, text: "ULO\\0" });
    if (body[0x94] === 0x42 && body[0x95] === 0x4f) {
      if (body.length < 0x9f) throw new Error("FG body too short for BOOT_MEDIA1 marker");
      body.set(new TextEncoder().encode("BOOT_MEDIA1"), 0x94);
      markerPatches.push({ offset: 0x94, text: "BOOT_MEDIA1" });
    }
  }
  return {
    body, rootIdentifier: hex(rootIdentifier), patches, markerPatches,
    metadataCountMatches: report.countMatches,
    offlineOnly: true, hardwareVerified: false, loaderSelectionVerified: false,
    firmwareCompatibilityVerified: false, flashVerified: false,
  };
}

export function planRapuFirstStage(body) {
  bytes(body, "body");
  if (!body.length) throw new Error("empty first-stage body");
  const packets = [];
  for (let offset = 0; offset < body.length; offset += 4096) {
    const payload = body.slice(offset, offset + 4096);
    packets.push({
      offset, setup: { requestType: "vendor", recipient: "device", request: 0x57,
        value: Number(payload.length === 4096), index: 0 },
      payload,
    });
  }
  return {
    offlineOnly: true, hardwareVerified: false, flashVerified: false,
    exactMultipleTerminationVerified: false, packets,
  };
}
