const imageRoles = new Set(["Mcu", "Ppm", "Content", "MemoryCardContent"]);
const manifestLimit = 1024 * 1024;
const chunkSize = 64 * 1024;

function child(element, name, required = true) {
  const hits = [...element.children].filter((entry) => entry.localName === name && !entry.namespaceURI);
  if (hits.length > 1 || (required && !hits.length)) throw new Error(`expected one ${name} element in the VPL`);
  return hits[0];
}

function field(element, name, required = true) {
  const node = child(element, name, required);
  if (node?.children.length) throw new Error(`VPL ${name} must be plain text`);
  return node?.textContent.trim() ?? "";
}

function filenameKey(name) {
  if (typeof name !== "string" || !name || name !== name.trim() || /[\\/:*?"<>|\x00-\x1f]/.test(name) ||
      name === "." || name === "..") throw new Error("unsafe or empty package filename");
  return name.toUpperCase();
}

export function parseVariantPackingList(document) {
  const root = document?.documentElement;
  if (document?.doctype || root?.localName !== "VariantPackingList" || root.namespaceURI) {
    throw new Error("expected a VariantPackingList XML file without namespaces or a DTD");
  }
  const variant = child(root, "Variant");
  const id = child(variant, "VariantIdentification");
  const typeDesignator = field(id, "TypeDesignator"), productCode = field(id, "ProductCode");
  const version = field(variant, "SwVersion");
  if (!/^RM-[1-9][0-9]{1,5}$/.test(typeDesignator) || !/^[A-Z0-9]{7}$/.test(productCode) || !version) {
    throw new Error("invalid RM designator, product code or version in the VPL");
  }
  const names = new Set(), entries = [];
  for (const node of child(variant, "FileList").children) {
    if (node.localName !== "File" || node.namespaceURI) throw new Error("unexpected element in VPL FileList");
    const name = field(node, "Name"), key = filenameKey(name);
    if (names.has(key)) throw new Error(`duplicate VPL filename: ${name}`);
    names.add(key);
    const role = field(node, "FileSubType", false), type = field(node, "FileType");
    if (type !== "Dcp" && !imageRoles.has(role)) continue;
    if (type !== "Binary" && type !== "Dcp") throw new Error(`unexpected file type for ${name}`);
    const optional = field(node, "Optional"), expectedCrc32 = field(node, "Crc").toLowerCase();
    if (!["true", "false"].includes(optional) || !/^[0-9a-f]{8}$/.test(expectedCrc32)) {
      throw new Error(`invalid VPL optional flag or CRC for ${name}`);
    }
    entries.push({ name, role: type === "Dcp" ? "Dcp" : role, optional: optional === "true", expectedCrc32 });
  }
  if (!entries.some(({ role }) => role === "Mcu")) throw new Error("VPL has no MCU image");
  return { typeDesignator, productCode, version, description: field(id, "Description", false), entries };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

async function crc32(file, signal) {
  let crc = 0xffffffff;
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    signal?.throwIfAborted();
    const size = Math.min(chunkSize, file.size - offset);
    const chunk = new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
    if (chunk.length !== size) throw new Error(`short package read: ${file.name}`);
    for (const byte of chunk) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  }
  signal?.throwIfAborted();
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

export async function inspectVariantPackage(manifest, files, { expectedModel, signal, onProgress } = {}) {
  const { typeDesignator, productCode, version, description, entries } = manifest;
  if (expectedModel !== undefined && expectedModel !== typeDesignator) {
    throw new Error(`VPL is for ${typeDesignator}, not ${expectedModel}`);
  }
  const available = new Map(), checked = [];
  for (const file of files) {
    if (!(file instanceof Blob)) throw new TypeError("expected local package files");
    const key = filenameKey(file.name);
    if (available.has(key)) throw new Error(`ambiguous selected filename: ${file.name}`);
    available.set(key, file);
  }
  for (const entry of entries) {
    signal?.throwIfAborted();
    const key = filenameKey(entry.name), file = available.get(key);
    available.delete(key);
    onProgress?.({ name: entry.name, filesChecked: checked.length, fileCount: entries.length });
    const actualCrc32 = file ? await crc32(file, signal) : null;
    const state = !file ? "missing" : actualCrc32 === entry.expectedCrc32 ? "match" : "mismatch";
    checked.push({ ...entry, state, actualCrc32 });
  }
  signal?.throwIfAborted();
  return {
    typeDesignator, productCode, version, description, files: checked,
    unusedSelectedFiles: [...available.values()].map(({ name }) => name),
    requiredImagesMatch: checked.filter(({ role }) => imageRoles.has(role))
      .every(({ optional, state }) => optional || state === "match"),
    requiredListedFilesMatch: checked.every(({ optional, state }) => optional || state === "match"),
    offlineOnly: true, usbRequestsSent: 0, signatureVerified: false,
    deviceCompatibilityVerified: false, wireOrderVerified: false, uploadAuthorized: false,
  };
}

export async function readVariantPackingList(file, { signal } = {}) {
  if (!(file instanceof Blob) || !file.size || file.size > manifestLimit) throw new Error("VPL must be a local XML file of at most 1 MiB");
  signal?.throwIfAborted();
  const text = await file.text();
  signal?.throwIfAborted();
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)) throw new Error("VPL DTD and entity declarations are not supported");
  return parseVariantPackingList(new DOMParser().parseFromString(text, "application/xml"));
}
