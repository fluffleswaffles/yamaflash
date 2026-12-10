import { bulkRoutes, UsbTransportError } from "./webusb.js";
import { WebUsbTransport } from "./webusb.js";
import { parseFlash } from "./media.js";
import { deviceProfiles } from "./symbian-reboot.js";

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
const sum = (bytes) => bytes.reduce((total, byte) => total + byte, 0) & 255;
const count = (value, size) => (value & (size - 1));

export const CERT_KEYS = Object.freeze(["NPC", "CCC", "HWC", "R&D", "VARIANT", "PARTNERC", "MDM_KEYS"]);
export const CERT_TABLE_KEYS = Object.freeze(["NPC", "CCC", "HWC", "R&D"]);

export const WRITE_CHUNK = 0x10000;

async function writeChunked(io, frame, options) {
  if (frame.length <= WRITE_CHUNK) {
    await io.write(frame, options);
    return frame.length;
  }
  for (let at = 0; at < frame.length; at += WRITE_CHUNK) {
    await io.write(frame.subarray(at, Math.min(at + WRITE_CHUNK, frame.length)), options);
  }
  return frame.length;
}
export const CERT_FILE_NAMES = Object.freeze({
  "R&D": "R_AND_D",
});
export const CERT_BANK_SUFFIX = Object.freeze({ CMT: "", APE: "_2nd" });

export function certificateRows({ banks = ["CMT", "APE"] } = {}) {
  if (!Array.isArray(banks) || !banks.every((bank) => bank in CERT_BANK_SUFFIX)) throw new TypeError("banks must be CMT, APE or both");
  const rows = [];
  for (const bank of banks) {
    for (const key of CERT_KEYS) rows.push({ key: `${key}${CERT_BANK_SUFFIX[bank]}`, base: key, bank });
  }
  return rows;
}
export const RAPU_CHK_ADL = "00000012001000dd00000001010000000001";
export const RAPU_SEL_ASIC = "0000000b011000e36700ff";
export const RAPU_GET_ROOT = "0000000e011000e06001290100d4";
export const RAPU_CRT_CHK = "00000047011000a761042b0d";
export const RAPU_CLOSE_ASIC = "0000000b011000e35200ff";
export const CERT_SLOT = 13;

export class AdlError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "AdlError";
    this.code = code;
  }
}

export function encodeCertRequest(key) {
  if (typeof key !== "string" || !key) throw new TypeError("certificate key must be a nonempty string");
  const name = new TextEncoder().encode(key);
  if (name.length > CERT_SLOT) throw new RangeError("certificate key is longer than its wire slot");
  const frame = new Uint8Array(26);
  frame.set(unhex("0000001a011000d462042b0d"));
  frame.set(name, 12);
  frame[7] = 255 - sum(frame.subarray(0, 7));
  frame[25] = 255 - sum(frame.subarray(9, 25));
  return frame;
}

export function encodeCertTable(keys = CERT_TABLE_KEYS) {
  if (!Array.isArray(keys) || !keys.length) throw new TypeError("certificate key list must be nonempty");
  const total = 15 * keys.length + 11;
  const frame = new Uint8Array(total);
  frame.set(unhex(RAPU_CRT_CHK));
  keys.forEach((key, index) => {
    const name = new TextEncoder().encode(key);
    const at = 12 + index * 15;
    if (name.length > 13) throw new RangeError("certificate table name is longer than its wire slot");
    frame.set(name, at);
    if (index < keys.length - 1) {
      frame[at + 13] = 0x2b;
      frame[at + 14] = 0x0d;
    }
  });
  frame[0] = total >>> 24;
  frame[1] = (total >>> 16) & 0xff;
  frame[2] = (total >>> 8) & 0xff;
  frame[3] = total & 0xff;
  frame[frame.length - 1] = 255 - sum(frame.subarray(9, -1));
  return frame;
}

export function parseAdlAck(reply, expectedLength = 4) {
  if (!(reply instanceof Uint8Array)) throw new TypeError("ADL reply must be Uint8Array");
  if (reply.length < 4) throw new AdlError(`short ADL reply: ${hex(reply)}`, "ADL_REPLY");
  return {
    replyHex: hex(reply),
    accepted: reply[0] === 0x80 && reply[1] === 0x10 && reply[2] === 0x6f,
    bytes: reply.length, expectedLength,
  };
}

export function parseAsicReply(reply) {
  if (!(reply instanceof Uint8Array)) throw new TypeError("ASIC reply must be Uint8Array");
  if (reply.length < 11) throw new AdlError(`short ASIC reply: ${hex(reply)}`, "ADL_REPLY");
  return {
    replyHex: hex(reply), ok: reply[0] === 0x00 && reply[1] === 0x00 && reply[2] === 0x00,
    status: reply[8], sequence: reply[7],
  };
}

export function parseRootReply(reply) {
  if (!(reply instanceof Uint8Array)) throw new TypeError("root reply must be Uint8Array");
  if (reply.length < 11) throw new AdlError(`short root reply: ${hex(reply)}`, "ADL_REPLY");
  if (reply.length < 18) {
    return { replyHex: hex(reply), ok: reply[8] === 0xc5, short: true, rootHashHex: null };
  }
  return {
    replyHex: hex(reply), ok: reply.slice(0, 3).every((byte) => byte === 0),
    short: false, rootHashHex: hex(reply.subarray(9, 18)),
  };
}

export function parseCertReply(reply) {
  if (!(reply instanceof Uint8Array)) throw new TypeError("certificate reply must be Uint8Array");
  if (reply.length < 11) throw new AdlError("short certificate reply", "CERT_REPLY");
  const total = ((reply[0] << 24) | (reply[1] << 16) | (reply[2] << 8) | reply[3]) >>> 0;
  if (total !== reply.length) throw new AdlError(`certificate reply length ${reply.length} does not match ${total}`, "CERT_LENGTH");
  if (reply[4] !== 0x01 || reply[5] !== 0x0e || reply[6] !== 0x00) {
    throw new AdlError("unexpected certificate reply envelope", "CERT_ENVELOPE");
  }
  if (reply[7] !== (255 - sum(reply.subarray(0, 7)))) throw new AdlError("certificate header CRC mismatch", "CERT_CRC");
  if (reply[8] !== 0xc6) throw new AdlError(`certificate response code 0x${reply[8].toString(16)}`, "CERT_CODE");
  const blocks = reply[9];
  if (reply[reply.length - 1] !== (255 - sum(reply.subarray(9, -1)))) {
    throw new AdlError("certificate trailer CRC mismatch", "CERT_CRC");
  }
  if (!blocks) return { empty: true, data: new Uint8Array(), blocks: 0, declaredBlocks: 0, complete: true, replyHex: hex(reply) };
  const parts = [];
  let at = 10;
  for (let seen = 0; seen < blocks; seen++) {
    if (at + 2 > reply.length - 1 || reply[at] !== 0x2c) throw new AdlError("certificate block marker mismatch", "CERT_BLOCK");
    const size = reply[at + 1];
    if (at + 2 + size > reply.length - 1) throw new AdlError("truncated certificate block", "CERT_BLOCK");
    parts.push(reply.subarray(at + 2, at + 2 + size));
    at += 2 + size;
  }
  if (at !== reply.length - 1) throw new AdlError("certificate blocks do not reach the trailer", "CERT_BLOCK");
  const length = parts.reduce((totalLength, part) => totalLength + part.length, 0);
  const data = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { data.set(part, offset); offset += part.length; }
  return {
    empty: !length, data, blocks, declaredBlocks: blocks,
    complete: true, replyHex: hex(reply),
  };
}

function routeAlt(device, route) {
  const config = device.configurations?.find((entry) => entry.configurationValue === route.configurationValue);
  const iface = config?.interfaces.find((entry) => entry.interfaceNumber === route.interfaceNumber);
  return iface?.alternates.find((entry) => entry.alternateSetting === route.alternateSetting) ?? null;
}

export function adlMediaRoute(device) {
  return bulkRoutes(device).find((route) => {
    if (route.outEndpoint !== 0x01 || route.inEndpoint !== 0x01) return false;
    const alt = routeAlt(device, route);
    return alt?.interfaceClass === 0x0a || alt?.interfaceClass === 0xff || alt?.interfaceClass === undefined;
  }) ?? null;
}

export function adlBootMediaRoute(device) {
  const routes = bulkRoutes(device);
  const scored = routes.map((route) => {
    const alt = routeAlt(device, route);
    const endpoints = alt?.endpoints ?? [];
    const packet = Math.max(0, ...endpoints.map((endpoint) => endpoint.packetSize ?? 0));
    let score = 0;
    if (route.outEndpoint === 0x01 && route.inEndpoint === 0x01) score += 2;
    if (alt?.interfaceClass === 0x0a || alt?.interfaceClass === 0xff) score += 8;
    if (packet === 512) score += 1;
    return { route, score };
  }).filter(({ score }) => score > 0);
  scored.sort((left, right) => right.score - left.score);
  return scored[0]?.route ?? null;
}

export function adlFlashRoute(device) {
  const routes = bulkRoutes(device);
  const configs = device.configurations ?? [];
  for (const config of configs) {
    const interfaces = config.interfaces;
    for (const control of interfaces) {
      const alt = control.alternates.find((entry) => entry.alternateSetting === 0);
      if (!alt || alt.interfaceClass !== 0x02 || alt.interfaceSubclass !== 0xfe) continue;
      const data = interfaces.find((entry) => entry.interfaceNumber === control.interfaceNumber + 1);
      if (!data) continue;
      const candidates = routes.filter((route) => route.configurationValue === config.configurationValue &&
        route.interfaceNumber === data.interfaceNumber &&
        data.alternates.some((entry) => entry.alternateSetting === route.alternateSetting &&
          entry.interfaceClass === 0x0a && entry.endpoints.length === 2));
      if (candidates.length) return candidates[0];
    }
  }
  const candidates = routes.filter((route) => {
    const config = configs.find((entry) => entry.configurationValue === route.configurationValue);
    const iface = config?.interfaces.find((entry) => entry.interfaceNumber === route.interfaceNumber);
    const alt = iface?.alternates.find((entry) => entry.alternateSetting === route.alternateSetting);
    return (alt?.interfaceClass === 0x0a || alt?.interfaceClass === 0xff) &&
      alt.endpoints.length === 2 && route.outEndpoint !== undefined;
  });
  return candidates.length ? candidates[0] : null;
}

export class AdlSession {
  #transport;
  #expectedIn;
  #closed = false;

  constructor(transport) {
    this.#transport = transport;
    this.#expectedIn = undefined;
  }

  static async open(device, {
    usb = globalThis.navigator?.usb, route = adlMediaRoute(device),
    timeoutMs = 2500, signal,
  } = {}) {
    if (!route) throw new AdlError("no ADL media bulk route in the USB descriptors", "ROUTE");
    const transport = new WebUsbTransport(device, { usb, timeoutMs });
    await transport.open(route, { signal, timeoutMs });
    const session = new AdlSession(transport);
    try {
      const reply = await session.exchange(unhex(RAPU_CHK_ADL), 512, { signal, timeoutMs });
      if (!parseAdlAck(reply).accepted) throw new AdlError("phone did not answer the ADL check", "ADL_CHECK");
      return session;
    } catch (error) {
      await session.close().catch(() => {});
      throw error;
    }
  }

  async exchange(frame, length = 512, { signal, timeoutMs = 2500 } = {}) {
    if (this.#closed) throw new AdlError("ADL session is closed", "STATE");
    if (!(frame instanceof Uint8Array)) throw new TypeError("ADL frame must be Uint8Array");
    if (!Number.isInteger(length) || length < 1 || length > 65536) throw new TypeError("invalid ADL reply length");
    signal?.throwIfAborted();
    return this.#transport.withExclusiveBulk(async (io) => {
      await writeChunked(io, frame, { signal, timeoutMs });
      return io.read(length, { signal, timeoutMs });
    });
  }

  async exchangeFramed(frame, { signal, timeoutMs = 2500 } = {}) {
    if (this.#closed) throw new AdlError("ADL session is closed", "STATE");
    signal?.throwIfAborted();
    return this.#transport.withExclusiveBulk(async (io) => {
      await writeChunked(io, frame, { signal, timeoutMs });
      const head = await io.read(512, { signal, timeoutMs });
      if (head.length < 4) throw new AdlError("short ADL reply header", "ADL_REPLY");
      if (head.length === 4 && (head[0] & 0x80) !== 0) return head;
      const total = ((head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]) >>> 0;
      if (total === 4) return head.subarray(0, 4);
      if (total < 5 || total > 65536) throw new AdlError(`invalid ADL reply length ${total}`, "ADL_REPLY");
      if (head.length >= total) return head.subarray(0, total);
      const body = await io.read(total - head.length, { signal, timeoutMs });
      if (body.length !== total - head.length) throw new AdlError(`short ADL reply body ${body.length}/${total - head.length}`, "ADL_REPLY");
      const reply = new Uint8Array(total);
      reply.set(head);
      reply.set(body, head.length);
      return reply;
    });
  }

  async selectAsic(options) {
    return parseAsicReply(await this.exchangeFramed(unhex(RAPU_SEL_ASIC), { timeoutMs: 15000, ...options }));
  }

  async root(options) {
    return parseRootReply(await this.exchangeFramed(unhex(RAPU_GET_ROOT), { timeoutMs: 15000, ...options }));
  }

  async openCertificateTable(options) {
    const ack = await this.sendMedia(encodeCertTable(CERT_TABLE_KEYS), { timeoutMs: 15000, ...options });
    return { accepted: ack.status === 0, ...ack };
  }

  async readCertificate(key, options) {
    const reply = await this.exchangeFramed(encodeCertRequest(key), { ...options, timeoutMs: 10000 });
    return parseCertReply(reply);
  }

  async sendMedia(frame, options) {
    if (this.#closed) throw new AdlError("ADL session is closed", "STATE");
    if (!(frame instanceof Uint8Array)) throw new TypeError("media frame must be Uint8Array");
    options?.signal?.throwIfAborted();
    await this.#transport.withExclusiveBulk(async (io) => {
      await writeChunked(io, frame, options);
    });
    return this.readMediaStatus(options);
  }

  async readMediaStatus({ signal, timeoutMs = 120000 } = {}) {
    if (this.#closed) throw new AdlError("ADL session is closed", "STATE");
    for (let seen = 0; seen < 8; seen++) {
      signal?.throwIfAborted();
      const reply = await this.#transport.withExclusiveBulk(async (io) => io.read(512, { signal, timeoutMs }));
      if (reply.length < 4) throw new AdlError("media command did not return a control status", "MEDIA_STATUS");
      if ((reply[0] & 0x80) === 0) throw new AdlError("media command returned a data frame instead of a status", "MEDIA_STATUS");
      const status = reply[2] ? (reply[0] & 0x7f) : 0xff;
      if (status === 1) continue;
      if (status !== 0) throw new AdlError(`media command refused with status ${status}`, "MEDIA_NAK");
      return { status, rawHex: hex(reply.subarray(0, 4)) };
    }
    throw new AdlError("media command kept answering status 1", "MEDIA_STATUS");
  }

  async waitAck(options) {
    return this.readMediaStatus(options);
  }

  async sendMediaNoWait(frame, { signal, timeoutMs = 3000 } = {}) {
    if (this.#closed) throw new AdlError("ADL session is closed", "STATE");
    if (!(frame instanceof Uint8Array)) throw new TypeError("media frame must be Uint8Array");
    signal?.throwIfAborted();
    return this.#transport.withExclusiveBulk(async (io) => {
      await writeChunked(io, frame, { signal, timeoutMs });
      return { bytes: frame.length, noReplyExpected: true };
    });
  }

  async readStatus(options) {
    let reply;
    for (let attempt = 0; attempt < 3; attempt++) {
      reply = await this.exchangeFramed(unhex("0000000b011000e35200ff"), { ...options, timeoutMs: 60000 });
      if (reply.length !== 4) break;
      options?.signal?.throwIfAborted();
    }
    if (!reply || reply.length === 4) throw new AdlError("status command never returned a data reply", "STATUS_REPLY");
    if (reply.length < 11 || reply[4] !== 0x01 || reply[6] !== 0x00 || reply[8] !== 0xc2) {
      throw new AdlError(`unexpected status reply ${hex(reply)}`, "STATUS_REPLY");
    }
    if (reply[7] !== (255 - sum(reply.subarray(0, 7)))) {
      throw new AdlError("status reply FUR checksum mismatch", "STATUS_CRC");
    }
    let subblocks = [], error = null, parseError = null;
    try {
      const message = parseFlash(reply.subarray(8));
      subblocks = message.subblocks.map((block) => {
        const row = { kind: block.kind, length: block.data.length, hex: hex(block.data) };
        if (block.kind === 0x15 && block.data.length >= 15) {
          const view = new DataView(block.data.buffer, block.data.byteOffset, block.data.byteLength);
          Object.assign(row, {
            asic: block.data[0], selector: hex(block.data.subarray(1, 3)),
            badBlocks: view.getUint32(3, false),
            additionalBadBlocks: view.getUint32(7, false),
            correctableEcc: view.getUint32(11, false),
          });
        }
        
        if (block.kind === 0x16 && block.data.length >= 15) {
          const view = new DataView(block.data.buffer, block.data.byteOffset, block.data.byteLength);
          Object.assign(row, {
            asic: block.data[0], type: block.data[1], specifier: block.data[2],
            address: "0x" + view.getUint32(3, false).toString(16),
            expected: "0x" + view.getUint32(7, false).toString(16),
            detected: "0x" + view.getUint32(11, false).toString(16),
          });
        }
        return row;
      });
      const failure = message.subblocks.find((block) => block.kind === 0x16);
      if (failure && failure.data.length >= 2 && failure.data[1] !== 0) {
        error = { type: failure.data[1], hex: hex(failure.data) };
      }
    } catch (cause) {
      parseError = cause.message;
    }
    return { rawHex: hex(reply), length: reply.length, subblocks, error, parseError };
  }

  async close() {
    if (this.#closed) return this.#transport.snapshot;
    this.#closed = true;
    return this.#transport.close();
  }
}

export async function dumpRpl(session, {
  rows = certificateRows({ banks: ["CMT"] }), keys, signal, onProgress = () => {}, includeEmpty = false,
  skipHandshake = false,
} = {}) {
  const list = keys ? keys.map((key) => ({ key, base: key.replace(/_2nd$/, ""), bank: key.endsWith("_2nd") ? "APE" : "CMT" })) : rows;
  const certs = {}, empty = [];
  if (!skipHandshake) {
    await session.selectAsic({ signal });
    await session.root({ signal });
    await session.openCertificateTable({ signal });
  }
  for (const row of list) {
    signal?.throwIfAborted();
    const result = await session.readCertificate(row.key, { signal });
    if (result.empty) {
      empty.push(row.key);
      if (includeEmpty) certs[row.key] = result.data;
    } else {
      certs[row.key] = result.data;
    }
    onProgress({ key: row.key, base: row.base, bank: row.bank, size: result.data.length, empty: result.empty, blocks: result.blocks });
  }
  return { kind: "rpl", certs, empty, rows: list.length, phone: session.phoneName ?? null };
}
