import { inspectFirmware } from "./firmware.js";

const probeSize = 0x1000;
const chunkSize = 0x10000;
const code = 0x54, cert = 0x5d;

function groupRecords(records) {
  const groups = [];
  let last;
  for (const record of records) {
    if (!last || (last.marker === code && record.marker === cert) || record.asic !== last.asic ||
        record.memory_type !== last.memory_type || record.address < last.address || record.address > last.address + last.size) {
      groups.push({ index: groups.length, code_records: [], certificate_records: [], unknown_records: [] });
    }
    const group = groups.at(-1);
    if (record.marker === code) { group.code_records.push(record); }
    else if (record.marker === cert) { group.certificate_records.push(record); }
    else { group.unknown_records.push(record); }
    last = record;
  }
  return groups;
}

function imageType(bytes) {
  if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x4f && bytes[2] === 0x46) {
    if (bytes[3] === 0x53) { return "ROFS"; }
    if (bytes[3] === 0x78 || bytes[3] === 0x58) { return "ROFX"; }
  }
  if (bytes.length >= 512 && bytes[0x0b] === 0 && bytes[0x0c] === 2 && [1, 2].includes(bytes[0x10]) &&
      bytes[0x11] === 0 && bytes[0x12] <= 2) { return "UDA"; }
  return "UNKNOWN";
}

function repackError(groups, group, type) {
  const records = group.code_records;
  if (group.image_offset === null) { return "selected group has no recognized image"; }
  if (type === "CORE" || !group.contiguous || records.some(({ kind, size, partition }) => kind !== 0x17 || !size || partition !== records[0].partition)) {
    return "repack requires a standalone image in contiguous 0x17 blocks";
  }
  const { asic, memory_type, address } = records[0];
  const end = records.at(-1).address + records.at(-1).size;
  if (groups.some((other) => other !== group && other.code_records.some((record) =>
    record.asic === asic && record.memory_type === memory_type && record.address < end && record.address + record.size > address))) {
    return "selected image overlaps another code group";
  }
  return null;
}

export async function inspectCooker(file, options) {
  const firmware = await inspectFirmware(file, options);
  const groups = groupRecords(firmware.flash_records);
  for (const group of groups) {
    options?.signal?.throwIfAborted();
    const payload = new Blob(group.code_records.map(({ data_offset, size }) => file.slice(data_offset, data_offset + size)));
    const probe = new Uint8Array(await payload.slice(0, probeSize).arrayBuffer());
    const offset = probe.findIndex((byte) => byte !== 0);
    const type = offset === -1 ? "UNKNOWN" : imageType(probe.subarray(offset));
    Object.assign(group, {
      image_type: type, image_offset: type === "UNKNOWN" ? null : offset, payload_size: payload.size,
      image_size: type === "UNKNOWN" ? null : payload.size - offset,
      contiguous: group.code_records.every((record, index, records) => index === 0 || record.address === records[index - 1].address + records[index - 1].size),
    });
  }
  options?.signal?.throwIfAborted();
  const type = firmware.flash_records.some(({ kind }) => kind === 0x28) ? "CORE" :
    groups.find(({ image_type }) => image_type !== "UNKNOWN")?.image_type ?? "UNKNOWN";
  for (const group of groups) { group.repack_error = repackError(groups, group, type); }
  return { ...firmware, firmware_type: type, groups };
}

async function selectGroup(file, index, options) {
  if (!Number.isInteger(index) || index < 0) { throw new TypeError("expected an explicit group index"); }
  const report = await inspectCooker(file, options);
  const group = report.groups[index];
  if (!group || group.image_offset === null) { throw new Error("selected group has no recognized image"); }
  return group;
}

export async function extractCookerImage(file, index, options) {
  const group = await selectGroup(file, index, options);
  const parts = group.code_records.map(({ data_offset, size }) => file.slice(data_offset, data_offset + size));
  return new Blob(parts).slice(group.image_offset);
}

export async function repackCookerImage(file, index, image, options) {
  if (!(image instanceof Blob)) { throw new TypeError("replacement image must be a File or Blob"); }
  const group = await selectGroup(file, index, options);
  const records = group.code_records;
  if (group.repack_error) { throw new Error(group.repack_error); }
  if (!image.size || image.size > group.image_size) { throw new Error("replacement exceeds existing image space or is empty"); }
  const probe = new Uint8Array(await image.slice(0, 512).arrayBuffer());
  options?.signal?.throwIfAborted();
  if (imageType(probe) !== group.image_type) { throw new Error("replacement image type does not match the selected group"); }

  const fill = new Uint8Array(chunkSize).fill(0xff);
  const parts = [];
  let offset = 0, written = -group.image_offset;
  for (const record of records) {
    const { offset: start, data_offset, size } = record;
    options?.signal?.throwIfAborted();
    const header = new Uint8Array(await file.slice(start, data_offset).arrayBuffer());
    const payload = [];
    let checksum = 0;
    for (let at = 0; at < size; at += chunkSize) {
      const length = Math.min(chunkSize, size - at);
      const bytes = fill.slice(0, length);
      const from = Math.min(length, Math.max(0, -written));
      bytes.fill(0, 0, from);
      const imageOffset = Math.max(0, written);
      if (from < length && imageOffset < image.size) {
        bytes.set(new Uint8Array(await image.slice(imageOffset, imageOffset + length - from).arrayBuffer()), from);
      }
      for (let i = 0; i < length; i += 2) { checksum ^= (bytes[i] << 8) | bytes[i + 1]; }
      payload.push(bytes);
      written += length;
      options?.signal?.throwIfAborted();
    }
    new DataView(header.buffer).setUint16(7, checksum);
    const last = header.length - 1;
    header[last] = 255 - (header.subarray(1, last).reduce((sum, byte) => sum + byte, 0) & 255);
    parts.push(file.slice(offset, start), new Blob([header, ...payload]));
    offset = data_offset + size;
  }
  return new Blob([...parts, file.slice(offset)]);
}
