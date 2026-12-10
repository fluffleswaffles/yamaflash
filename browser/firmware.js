import { sha256 } from "@noble/hashes/sha2.js";

const EXTENDED_TAGS = new Set([0xe1, 0xe4, 0xe5, 0xea, 0xee, 0xf3]);
const EXTENDED4_TAGS = new Set([0xfa]);
const CHUNK_SIZE = 65536;
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const be32 = (bytes, offset) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, false);

export async function inspectFirmware(file, { signal, onProgress } = {}) {
  if (!(file instanceof Blob)) throw new TypeError("firmware must be a File or Blob");
  if (onProgress !== undefined && typeof onProgress !== "function") {throw new TypeError("onProgress must be a function");}
  const digest = sha256.create();
  let position = 0;
  const checkAbort = () => signal?.throwIfAborted();
  async function read(size, end = file.size) {
    checkAbort();
    if (size > end - position){ throw new Error("field exceeds container boundary");}
    const bytes = new Uint8Array(await file.slice(position, position + size).arrayBuffer());
    checkAbort();
    if (bytes.length !== size){ throw new Error("truncated firmware"); }
    digest.update(bytes);
    position += size;
    onProgress?.({ bytesRead: position, fileSize: file.size });
    return bytes;
  }

  try {
    const prefix = await read(9);
    if (![0xb0, 0xb1, 0xb2].includes(prefix[0])){ throw new Error("not a supported BB5 FG/FPSX container"); }
    const type = prefix[0];
    const bodyOffset = 5 + be32(prefix, 1);
    const count = be32(prefix, 5);
    if (bodyOffset < 9 || bodyOffset > file.size){ throw new Error("invalid firmware metadata size"); }
    const metadata = [];
    for (let index = 0; index < count; index++) {
      const [tag] = await read(1, bodyOffset);
      let length, subtype;
      if (EXTENDED4_TAGS.has(tag)) {
        const raw = await read(5, bodyOffset);
        subtype = raw[0];
        length = be32(raw, 1);
      } else {
        const raw = await read(EXTENDED_TAGS.has(tag) ? 2 : 1, bodyOffset);
        length = raw.length === 2 ? (raw[0] << 8) | raw[1] : raw[0];
      }
      let valueHex = null;
      if (length <= CHUNK_SIZE) {
        const value = await read(length, bodyOffset);
        valueHex = hex(value);
      } else {
        for (let remaining = length; remaining > 0;) {
          const chunk = await read(Math.min(remaining, CHUNK_SIZE), bodyOffset);
          remaining -= chunk.length;
        }
      }
      const entry = { tag, size: length, value_hex: valueHex };
      if (subtype !== undefined) entry.subtype = subtype;
      metadata.push(entry);
    }

    if (position !== bodyOffset){ throw new Error("metadata count does not exhaust the header"); }
    const records = [];
    let payloadBytes = 0;

    while (position < file.size){
      const offset = position;
      const recordPrefix = await read(4);
      const [marker, subblocks, kind, size] = recordPrefix;

      if (![0x54, 0x56, 0x5d].includes(marker)){ throw new Error(`unknown record marker at 0x${offset.toString(16)}`); }
      if (subblocks !== 1) throw new Error("only single-subblock programming records are supported");
      if (![0x17, 0x27, 0x28].includes(kind)){ throw new Error(`unsupported record kind 0x${kind.toString(16)}`); }

      const header = await read(size);
      const [check] = await read(1);
      const sum = recordPrefix.slice(1).reduce((total, byte) => total + byte, check) + header.reduce((total, byte) => total + byte, 0);

      if ((sum & 255) !== 255) throw new Error(`record header checksum mismatch at 0x${offset.toString(16)}`);
      const [selector, location] = kind === 0x17 ? [0, 6] : [32, 37];

      if (header.length < location + 8) throw new Error("record header has no complete length/address");
      const length = be32(header, location);
      const address = be32(header, location + 4);

      if (address + length > 2 ** 32) throw new Error("record address range exceeds 32 bits");
      if (length & 1) throw new Error("odd payload length: XOR16 padding rule is unconfirmed");

      const dataOffset = position;
      let checksum = 0;

      for (let remaining = length; remaining > 0;){
        const bytes = await read(Math.min(remaining, CHUNK_SIZE));
        for (let at = 0; at < bytes.length; at += 2){ checksum ^= (bytes[at] << 8) | bytes[at + 1]; }
        remaining -= bytes.length;
      }

      const stored = (header[selector + 3] << 8) | header[selector + 4];
      if (checksum !== stored){ throw new Error(`record payload XOR16 mismatch at 0x${offset.toString(16)}`); }
      const record = {
        offset, marker, subblock_count: subblocks, kind,
        asic: header[selector], memory_type: header[selector + 1],
        address, size: length, data_offset: dataOffset, header_size: size,
        header_checksum_verified: true, payload_xor16: checksum, payload_checksum_verified: true,
      };

      if (kind === 0x17) record.partition = header[5];
      else Object.assign(record, { identifier_hex: hex(header.slice(0, 20)), name_hex: hex(header.slice(20, 32)) });
      records.push(record);
      payloadBytes += length;
    }

    checkAbort();

    return{
      file: typeof file.name === "string" ? file.name : null,
      file_size: file.size, sha256: hex(digest.digest()), type,
      body_offset: bodyOffset, metadata, record_count: records.length,
      payload_bytes: payloadBytes, flash_records: records, reached_eof: true,
      usb_requests_sent: 0, state_changing_operations: false,
      firmware_compatibility_verified: false, signature_verified: false,
    };
  }
  finally{ digest.destroy(); }
}
