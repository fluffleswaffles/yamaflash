import { WebUsbTransport, UsbTransportError } from "./webusb.js";
import { deviceProfiles, symbianRoute } from "./symbian-reboot.js";

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
const u16 = (value, name) => {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new TypeError(`${name} must be a uint16`);
  return value;
};
const u32 = (value, name) => {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new TypeError(`${name} must be a uint32`);
  return value;
};
const byte = (value, name) => {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new TypeError(`${name} must be a byte`);
  return value;
};
const be16 = (data, offset) => (data[offset] << 8) | data[offset + 1];
const be32 = (data, offset) => ((data[offset] << 24) | (data[offset + 1] << 16) |
  (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
const put16 = (data, offset, value) => {
  data[offset] = value >> 8;
  data[offset + 1] = value & 0xff;
};
const put32 = (data, offset, value) => {
  data[offset] = value >>> 24;
  data[offset + 1] = (value >>> 16) & 0xff;
  data[offset + 2] = (value >>> 8) & 0xff;
  data[offset + 3] = value & 0xff;
};
const frame = (template, transactionId) => {
  const copy = unhex(template);
  if (transactionId !== undefined) copy[8] = byte(transactionId, "transactionId");
  return copy;
};

export const PHONE_NAME = "1b00101b0006000100150100";
export const GET_BLOCK = "1b0010230006000d000e0000";
export const GET_LENGTH = "1b001023000a000d000c000000050000";
export const GET_RECORD = "1b0010230012000d01040000000000000000000000000000";
export const GET_RECORD_LONG = "1b0010230012000d01040000000000000000000000000400";
export const READ_PP = "1b00101b000e0012050200014708010100000000";
export const WRITE_PP = "1b00101b000e00120404000147080101001f0000";
export const WRITE_PM = "1b00102300100008010200000000000000000000";

export const PM_CHUNK = 0x400;
export const ISI_MAX_FIELD = 0xffff;
export const ISI_MAX_RECORDS = 2000;
export const PP_FIRST = 0;
export const PP_LAST = 254;
export const PM_SCAN_SLACK = 1024;

export function encodePhoneName(transactionId = 0) {
  return frame(PHONE_NAME, transactionId);
}

export function encodeBlockCount(field) {
  const data = frame(GET_BLOCK);
  put16(data, 10, u16(field, "field"));
  return data;
}

export function encodeRecordLength(field, record) {
  const data = frame(GET_LENGTH);
  put16(data, 10, u16(field, "field"));
  put16(data, 12, u16(record, "record"));
  return data;
}

export function encodeReadRecord(field, record, offset, length, { long = false, transactionId = 1 } = {}) {
  u16(field, "field");
  u16(record, "record");
  u32(offset, "offset");
  if (!Number.isInteger(length) || length < 0 || length > PM_CHUNK) throw new TypeError("length must fit one PM chunk");
  const data = frame(long ? GET_RECORD_LONG : GET_RECORD, transactionId);
  put16(data, 10, field);
  put16(data, 12, record);
  put32(data, 16, offset);
  if (!long) put32(data, 20, length);
  return data;
}

export function encodeReadPp(item, transactionId = 1) {
  const data = frame(READ_PP, transactionId);
  data[16] = byte(item, "item");
  return data;
}

export function encodeWritePp(item, value, transactionId = 1) {
  const data = frame(WRITE_PP, transactionId);
  data[16] = byte(item, "item");
  data[17] = byte(value, "value");
  return data;
}

export function encodeWritePm(field, record, payload, transactionId = 1) {
  if (!(payload instanceof Uint8Array)) throw new TypeError("PM payload must be Uint8Array");
  u16(field, "field");
  u16(record, "record");
  if (payload.length > 0xffff - 0x0e) throw new RangeError("PM payload is too large");
  const data = frame(WRITE_PM, transactionId);
  data[10] = field >> 8;
  data[11] = field & 0xff;
  data[12] = record >> 8;
  data[13] = record & 0xff;
  put16(data, 18, payload.length);
  put16(data, 4, payload.length + 0x0e);
  const message = new Uint8Array(data.length + payload.length);
  message.set(data);
  message.set(payload, data.length);
  return message;
}

export function parsePhoneName(raw) {
  if (!(raw instanceof Uint8Array)) throw new TypeError("reply must be Uint8Array");
  if (raw.length < 12 || raw[0] !== 0x1b || raw[1] !== 0x10 || raw[2] !== 0 || raw[3] !== 0x1b) {
    throw new UsbTransportError(`unexpected phone name reply: ${hex(raw)}`, "ISI_REPLY");
  }
  const text = raw.subarray(16).find((byte) => byte === 0) === -1 ? raw.subarray(16) : raw.subarray(16, 16 + raw.subarray(16).indexOf(0));
  return {
    name: new TextDecoder("latin1").decode(text),
    status: raw[10], rawHex: hex(raw),
  };
}

export function parseBlockCount(raw) {
  if (!(raw instanceof Uint8Array)) throw new TypeError("reply must be Uint8Array");
  if (raw.length < 16) throw new UsbTransportError("short PM count reply", "ISI_REPLY");
  if (raw[10] === 0x04) return { count: 0, status: raw[10], rawHex: hex(raw) };
  if (raw[10] !== 0) return { count: 0, status: raw[10], rawHex: hex(raw) };
  return { count: be16(raw, 14), status: 0, rawHex: hex(raw) };
}

export function parseRecordLength(raw) {
  if (!(raw instanceof Uint8Array)) throw new TypeError("reply must be Uint8Array");
  if (raw.length < 20) throw new UsbTransportError("short PM length reply", "ISI_REPLY");
  if (raw[10] !== 0) return { length: 0, status: raw[10], rawHex: hex(raw) };
  return { length: be32(raw, 16), status: 0, rawHex: hex(raw) };
}

export function parseRecordData(raw, length) {
  if (!(raw instanceof Uint8Array)) throw new TypeError("reply must be Uint8Array");
  if (!Number.isInteger(length) || length < 0 || length > PM_CHUNK) throw new TypeError("length must fit one PM chunk");
  if (raw.length >= 24 && length === 0 && raw.length > 24) {
    // a zero length tail request may return only the 24 byte header
  }
  if (raw.length < 24 + length) throw new UsbTransportError(`short PM record reply (${raw.length} < ${24 + length})`, "ISI_REPLY");
  return { data: raw.slice(24, 24 + length), status: raw[10], rawHex: hex(raw) };
}

export function parsePp(raw) {
  if (!(raw instanceof Uint8Array)) throw new TypeError("reply must be Uint8Array");
  if (raw.length < 18) throw new UsbTransportError("short PP reply", "ISI_REPLY");
  if (raw[10] === 0x02) return { rejected: true, value: null, status: raw[10], rawHex: hex(raw) };
  if (raw[10] !== 0) return { rejected: false, value: null, status: raw[10], rawHex: hex(raw) };
  return { rejected: false, value: raw[17], status: 0, rawHex: hex(raw) };
}

export function parsePpWrite(raw) {
  if (!(raw instanceof Uint8Array)) throw new TypeError("reply must be Uint8Array");
  if (raw.length < 11) throw new UsbTransportError("short PP write reply", "ISI_REPLY");
  return { ok: raw[10] === 0, status: raw[10], rawHex: hex(raw) };
}

export function parsePmWrite(raw) {
  if (!(raw instanceof Uint8Array)) throw new TypeError("reply must be Uint8Array");
  if (raw.length < 11) throw new UsbTransportError("short PM write reply", "ISI_REPLY");
  return { ok: raw[10] === 0, status: raw[10], rawHex: hex(raw) };
}

export function planRecordReads(length) {
  u32(length, "length");
  if (length === 0) return [];
  if (length <= PM_CHUNK) return [{ offset: 0, length, long: false }];
  const parts = [];
  const whole = Math.floor(length / PM_CHUNK), tail = length % PM_CHUNK;
  for (let index = 0; index < whole; index++) parts.push({ offset: index * PM_CHUNK, length: PM_CHUNK, long: true });
  parts.push({ offset: whole * PM_CHUNK, length: tail, long: false });
  return parts;
}

export class IsiSession {
  #transport;
  #profile;
  #transactionId = 1;
  #closed = false;

  constructor(transport, profile = deviceProfiles.e6) {
    this.#transport = transport;
    this.#profile = profile;
    this.phoneName = null;
    this.route = null;
  }

  static async open(device, {
    usb = globalThis.navigator?.usb, profile = deviceProfiles.e6, timeoutMs = 2500, signal,
  } = {}) {
    if (!profile) throw new UsbTransportError("unsupported phone profile", "PROFILE");
    const route = symbianRoute(device, profile);
    const transport = new WebUsbTransport(device, { usb, timeoutMs });
    const session = new IsiSession(transport, profile);
    session.route = route;
    await transport.open(route, { signal, timeoutMs });
    try {
      const raw = await session.request(encodePhoneName(0), { signal, timeoutMs, length: 512 });
      const parsed = parsePhoneName(raw);
      session.phoneName = parsed.name;
      return session;
    } catch (error) {
      await session.close().catch(() => {});
      throw error;
    }
  }

  get transactionId() { return this.#transactionId; }

  #next() {
    const value = this.#transactionId;
    this.#transactionId = (this.#transactionId + 1) & 0xff;
    return value;
  }

  async request(message, { signal, timeoutMs = 2500, length = 512 } = {}) {
    if (this.#closed) throw new UsbTransportError("ISI session is closed", "STATE");
    if (!(message instanceof Uint8Array)) throw new TypeError("ISI request must be Uint8Array");
    if (!Number.isInteger(length) || length < 1 || length > 0x10000) throw new TypeError("reply length must be between 1 and 65536");
    signal?.throwIfAborted();
    return this.#transport.withExclusiveBulk(async (io) => {
      await io.write(message, { signal, timeoutMs });
      return io.read(length, { signal, timeoutMs });
    });
  }

  async getBlockCount(field) {
    return parseBlockCount(await this.request(encodeBlockCount(field), { length: 32 }));
  }

  async getRecordLength(field, record) {
    return parseRecordLength(await this.request(encodeRecordLength(field, record), { length: 64 }));
  }

  async readRecordPart(field, record, offset, length, long = false) {
    const transactionId = this.#next();
    const message = encodeReadRecord(field, record, offset, length, { long, transactionId });
    return parseRecordData(await this.request(message, { length: 24 + length + 16 }), length);
  }

  async readRecord(field, record, length) {
    const plan = planRecordReads(length);
    if (!plan.length) return new Uint8Array();
    const parts = [];
    for (const part of plan) {
      parts.push((await this.readRecordPart(field, record, part.offset, part.length, part.long)).data);
    }
    const joined = new Uint8Array(length);
    let at = 0;
    for (const part of parts) { joined.set(part, at); at += part.length; }
    return joined;
  }

  async readPp(item) {
    return parsePp(await this.request(encodeReadPp(item, this.#next()), { length: 64 }));
  }

  async writePp(item, value) {
    return parsePpWrite(await this.request(encodeWritePp(item, value, this.#next()), { length: 64 }));
  }

  async writePm(field, record, payload) {
    return parsePmWrite(await this.request(encodeWritePm(field, record, payload, this.#next()), {
      length: 64, timeoutMs: 5000,
    }));
  }

  async recover() {
    try {
      parsePhoneName(await this.request(encodePhoneName(0), { length: 512 }));
      return true;
    } catch {
      return false;
    }
  }

  async close() {
    if (this.#closed) return this.#transport.snapshot;
    this.#closed = true;
    return this.#transport.close();
  }
}

export async function dumpPm(session, {
  start = 0, stop = 999, signal, onProgress = () => {}, recover = true,
} = {}) {
  u16(start, "start");
  u16(stop, "stop");
  if (start > stop) throw new RangeError("PM range is reversed");
  const fields = [];
  let records = 0;
  for (let field = start; field <= stop; field++) {
    signal?.throwIfAborted();
    let count;
    try {
      count = await session.getBlockCount(field);
    } catch (error) {
      if (!recover || !(await session.recover())) throw error;
      continue;
    }
    if (count.status === 0x04 || !count.count) continue;
    if (count.count > ISI_MAX_RECORDS) continue;
    const rows = [], holes = [], errors = [];
    const limit = Math.min(0xffff, count.count + PM_SCAN_SLACK);
    let index = 0;
    while (rows.length < count.count && index <= limit) {
      signal?.throwIfAborted();
      let measured;
      try {
        measured = await session.getRecordLength(field, index);
      } catch (error) {
        errors.push({ record: index, error: error.message });
        if (recover && !(await session.recover())) throw error;
        index++;
        continue;
      }
      if (measured.status !== 0) {
        holes.push({ record: index, status: measured.status });
        index++;
        continue;
      }
      if (measured.length >= 0xf0000000) {
        holes.push({ record: index, length: measured.length });
        index++;
        continue;
      }
      try {
        const data = measured.length ? await session.readRecord(field, index, measured.length) : new Uint8Array();
        rows.push({ record: index, length: data.length, data });
        records++;
      } catch (error) {
        errors.push({ record: index, error: error.message });
        if (recover && !(await session.recover())) throw error;
      }
      index++;
    }
    const complete = rows.length === count.count;
    fields.push({ field, count: count.count, rows, holes, errors, captured: rows.length, complete });
    onProgress({ field, count: count.count, records, fields: fields.length, complete });
  }
  return {
    kind: "pm", start, stop, fields, records, phone: session.phoneName,
    complete: fields.every((field) => field.complete),
    missing: fields.filter((field) => !field.complete).map((field) => field.field),
  };
}

const sameBytes = (left, right) => left.length === right.length && left.every((byte, index) => byte === right[index]);

export async function restorePm(session, fields, {
  signal, onProgress = () => {}, recover = true, dryRun = true, readBack = true,
} = {}) {
  if (!(fields instanceof Map)) throw new TypeError("PM restore input must be a Map");
  let written = 0, skipped = 0, failed = 0;
  for (const [field, records] of fields) {
    if (!(records instanceof Map)) throw new TypeError("PM field records must be a Map");
    for (const [record, data] of records) {
      signal?.throwIfAborted();
      if (!(data instanceof Uint8Array) || !data.length) { skipped++; continue; }
      if (dryRun) { written++; onProgress({ field, record, size: data.length, dryRun }); continue; }
      try {
        const reply = await session.writePm(field, record, data);
        if (!reply.ok) throw new DumpError(`PM write rejected with status ${reply.status}`);
        if (readBack) {
          const measured = await session.getRecordLength(field, record);
          if (measured.status !== 0 || measured.length !== data.length) {
            throw new DumpError(`PM readback length mismatch at ${field}/${record}`);
          }
          const current = await session.readRecord(field, record, measured.length);
          if (!sameBytes(current, data)) throw new DumpError(`PM readback mismatch at ${field}/${record}`);
        }
        written++;
      } catch (error) {
        failed++;
        onProgress({ field, record, error: error.message });
        break;
      }
      onProgress({ field, record, size: data.length, written, failed, skipped });
    }
    if (failed) break;
  }
  return { kind: "pm-restore", written, skipped, failed, dryRun, fields: fields.size };
}

export async function restorePp(session, items, {
  signal, onProgress = () => {}, recover = true, dryRun = true, readBack = true,
} = {}) {
  if (!(items instanceof Map)) throw new TypeError("PP restore input must be a Map");
  let written = 0, skipped = 0, failed = 0;
  for (const [item, value] of items) {
    signal?.throwIfAborted();
    if (!Number.isInteger(value) || value < 0 || value > PP_LAST) { skipped++; continue; }
    if (dryRun) { written++; onProgress({ item, value, dryRun }); continue; }
    try {
      const reply = await session.writePp(item, value);
      if (!reply.ok) throw new DumpError(`PP write rejected with status ${reply.status}`);
      if (readBack) {
        const current = await session.readPp(item);
        if (current.status !== 0 || current.value !== value) throw new DumpError(`PP readback mismatch at item ${item}`);
      }
      written++;
    } catch (error) {
      failed++;
      onProgress({ item, error: error.message });
      break;
    }
    onProgress({ item, value, written, failed, skipped });
  }
  return { kind: "pp-restore", written, skipped, failed, dryRun, items: items.size };
}

export async function dumpPp(session, {
  first = PP_FIRST, last = PP_LAST, signal, onProgress = () => {}, recover = true,
} = {}) {
  byte(first, "first");
  byte(last, "last");
  if (first > last) throw new RangeError("PP range is reversed");
  if (last > PP_LAST) throw new RangeError(`PP item ${last} is the BEST loop sentinel, use ${PP_LAST} or lower`);
  const items = [], absent = [], errors = [];
  for (let item = first; item <= last; item++) {
    signal?.throwIfAborted();
    let reply, retried = false;
    for (;;) {
      try {
        reply = await session.readPp(item);
        break;
      } catch (error) {
        if (!recover || retried || !(await session.recover())) {
          errors.push({ item, error: error.message });
          reply = null;
          break;
        }
        retried = true;
      }
    }
    if (!reply) {
      // already recorded as a transport error
    } else if (reply.rejected || reply.value === null) {
      absent.push(item);
    } else if (reply.status !== 0) {
      errors.push({ item, error: `status ${reply.status}` });
    } else {
      items.push({ item, value: reply.value });
    }
    onProgress({ item, last, items: items.length, absent: absent.length, errors: errors.length });
  }
  return {
    kind: "pp", first, last, items, absent, errors, phone: session.phoneName,
    complete: items.length + absent.length === last - first + 1,
  };
}
