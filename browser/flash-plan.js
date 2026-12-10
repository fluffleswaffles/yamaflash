import { inspectFirmware } from "./firmware.js";

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const roles = new Set(["Mcu", "Ppm", "Content", "MemoryCardContent"]);
const lower = (name) => name.toLowerCase();

export class FlashPlanError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "FlashPlanError";
    this.code = code;
  }
}

export const MEMORY_CARD_RE = /(?:emmc|memorycard|mcard|(?:^|[_-])mc\d{2,}(?:[_.-]|$)|(?:^|[_-])mmc(?:[_.-]|$)|sdcard|(?:^|[_.-])\d+gb?(?:[_.-]|$))/i;

export async function selectFolderImages(fileList) {
  const all = [...fileList];
  const depthOf = (file) => (file.webkitRelativePath ? file.webkitRelativePath.split("/").length : 1);
  const vplExcluded = new Set();
  for (const file of all) {
    if (!/\.vpl$/i.test(file.name)) continue;
    try {
      const text = await file.text();
      for (const block of text.matchAll(/<File\b[^>]*>([\s\S]*?)<\/File>/gi)) {
        if (!/<FileSubType>\s*MemoryCardContent\s*<\/FileSubType>/i.test(block[1])) continue;
        const nameMatch = /<Name>([^<]+)<\/Name>/i.exec(block[1]);
        if (nameMatch) vplExcluded.add(nameMatch[1].trim().toLowerCase());
      }
    } catch {}
  }
  const candidates = all.filter((file) =>
    /\.(fpsx|fpx)$/i.test(file.name) &&
    !MEMORY_CARD_RE.test(file.name) &&
    !vplExcluded.has(file.name.toLowerCase()));
  if (!candidates.length) return [];
  const minDepth = Math.min(...candidates.map(depthOf));
  return candidates
    .filter((file) => depthOf(file) === minDepth)
    .map((file) => ({ name: file.name, blob: file }));
}

function recordName(record) {
  if (typeof record?.name_hex !== "string" || record.name_hex.length < 2) return "";
  let out = "";
  for (let at = 0; at + 1 < record.name_hex.length; at += 2) {
    const code = parseInt(record.name_hex.slice(at, at + 2), 16);
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

export function classifyImage(name, firmware) {
  const text = lower(name);
  if (MEMORY_CARD_RE.test(text)) return "EMMC";
  if (/(?:^|[_.-])(?:rofs2|ppm1)/.test(text)) return "PPM1";
  if (/(?:^|[_.-])(?:rofs3|ppm2)/.test(text)) return "PPM2";
  if (/(?:^|[_.-])(?:uda|cnt\d*)(?:[_.-]|$)/.test(text)) return "UDA";
  if (/(?:^|[_.-])(?:eno|apeonly|ape_only|apeonlyeno)(?:[_.-]|$)|(?:^|[_.-])rm\d+eno(?:[_.-]|$)/.test(text)) return "ENO";
  if (/(?:^|[_.-])(?:core|mcu)(?:[_.-]|$)/.test(text)) return "CORE";
  if (firmware.flash_records.some((record) => record.kind === 0x28)) return "CORE";
  const names = firmware.flash_records.map(recordName).filter(Boolean);
  if (names.some((entry) => /^SOS\*ENO/i.test(entry))) return "ENO";
  if (names.some((entry) => /^SOS[+,]CORE$/i.test(entry))) return "CORE";
  if (names.some((entry) => /^SOS[+,]ROFS2$/i.test(entry))) return "PPM1";
  if (names.some((entry) => /^SOS[+,]ROFS3$/i.test(entry))) return "PPM2";
  const image = firmware.flash_records.find((record) => record.marker === 0x54);
  if (image?.kind === 0x17) return "PPM";
  return "UNKNOWN";
}

function slotFor(kind, name) {
  if (kind === "CORE") return "MCU";
  if (kind === "PPM1") return "PPM1";
  if (kind === "PPM2") return "PPM2";
  if (kind === "ENO") return "ENO";
  if (kind === "UDA") return "CNT1";
  if (kind === "PPM") return lower(name).includes("3") ? "PPM2" : "PPM1";
  return "UNKNOWN";
}

function contiguous(records) {
  return records.every((record, index, all) => index === 0 ||
    record.address === all[index - 1].address + all[index - 1].size);
}

function recordRange(records) {
  if (!records.length) return null;
  return { start: records[0].address, end: records.at(-1).address + records.at(-1).size };
}

export async function buildFlashPlan(entries, { signal, onProgress = () => {}, inspect = inspectFirmware } = {}) {
  if (!Array.isArray(entries) || !entries.length) throw new TypeError("expected package entries with a Blob");
  if (typeof inspect !== "function") throw new TypeError("inspect must be a function");
  const images = [];
  for (const [index, entry] of entries.entries()) {
    signal?.throwIfAborted();
    if (!entry || !(entry.blob instanceof Blob)) throw new TypeError("each package entry needs a Blob");
    const name = entry.name ?? `image-${index}.fpsx`;
    const firmware = await inspect(entry.blob, { signal, onProgress });
    const kind = classifyImage(name, firmware);
    const code = firmware.flash_records.filter((record) => record.marker === 0x54);
    const certificates = firmware.flash_records.filter((record) => record.marker === 0x5d);
    const range = recordRange(code);
    images.push({
      name, kind, slot: slotFor(kind, name), size: entry.blob.size, blob: entry.blob,
      sha256: firmware.sha256, recordCount: firmware.flash_records.length,
      codeRecords: code.length, certificateRecords: certificates.length,
      range, contiguous: contiguous(code),
      asic: code[0]?.asic ?? null, memoryType: code[0]?.memory_type ?? null,
      firmware,
    });
    onProgress({ name, kind, slot: slotFor(kind, name), index, total: entries.length,
      sha256: firmware.sha256, size: entry.blob.size, range });
  }
  const bySlot = new Map();
  for (const image of images) {
    if (image.kind === "UNKNOWN" || image.kind === "EMMC") continue;
    const list = bySlot.get(image.slot) ?? [];
    list.push(image);
    bySlot.set(image.slot, list);
  }
  const warnings = [];
  for (const [slot, list] of bySlot) {
    if (list.length > 1) warnings.push(`multiple images map to ${slot}: ${list.map((image) => image.name).join(", ")}`);
  }
  const required = ["MCU", "PPM1", "PPM2", "ENO"];
  const missing = required.filter((slot) => !bySlot.has(slot));
  const order = ["MCU", "PPM1", "PPM2", "CNT1", "ENO"];
  const slots = order.filter((slot) => bySlot.has(slot)).map((slot) => {
    const list = bySlot.get(slot);
    return {
      slot, images: list.map(({ firmware, ...image }) => image),
      records: list.reduce((total, image) => total + image.codeRecords, 0),
      bytes: list.reduce((total, image) => total +
        image.firmware.flash_records.filter((record) => record.marker === 0x54)
          .reduce((sum, record) => sum + record.size, 0), 0),
    };
  });
  return {
    kind: "flash-plan", images, slots, missing, warnings,
    totalBytes: images.reduce((total, image) => total + image.size, 0),
    flashOrder: slots.map((slot) => slot.slot),
    offlineOnly: true, usbRequestsSent: 0, signatureVerified: false,
    deviceCompatibilityVerified: false, uploadAuthorized: false,
  };
}

export function planSummary(plan) {
  if (!plan || plan.kind !== "flash-plan") throw new TypeError("expected a flash plan");
  return {
    slots: plan.slots.map(({ slot, records, bytes, images }) => ({
      slot, records, bytes, images: images.map(({ name, kind }) => ({ name, kind })),
    })),
    missing: plan.missing, warnings: plan.warnings, totalBytes: plan.totalBytes,
    offlineOnly: true, uploadAuthorized: false,
  };
}
