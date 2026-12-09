const headerSize = 48, dirSize = 12, entrySize = 30;
const metadataLimit = 32 * 1024 * 1024;
const align = (size) => size + ((4 - size) & 3);
const fold = (name) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const read = async (image, at, size) => new Uint8Array(await image.slice(at, at + size).arrayBuffer());
const validName = (name) => name && name.length <= 255 && name !== "." && name !== ".." && !/[\\/:*?"<>|\x00-\x1f]/.test(name);
const validStoredName = (name) => name && name.length <= 255 && name !== "." && name !== ".." && !/[\\/*?"<>|\x00-\x1f]/.test(name);
const fail = (message) => { throw new Error(`ROFS: ${message}`); };

function entries(bytes, start, end, directory, visit) {
  const data = view(bytes);
  for (let at = start; at < end;) {
    if (end - at < entrySize) { fail("truncated entry"); }
    const length = data.getUint16(at, true), nameAt = bytes[at + 18], nameLength = bytes[at + 29];
    const used = nameAt + nameLength * 2;
    if (nameAt !== entrySize || length < used || length > align(used) || used > end - at ||
        (length > end - at && used !== end - at) || Boolean(bytes[at + 19] & 0x10) !== directory) {
      fail(`invalid ${directory ? "directory" : "file"} entry at table offset 0x${at.toString(16)} (length ${length}, name offset ${nameAt}, name length ${nameLength}, attributes 0x${bytes[at + 19].toString(16)}, ${end - at} bytes remaining)`);
    }
    let name = "";
    for (let i = 0; i < nameLength; i++) { name += String.fromCharCode(data.getUint16(at + nameAt + i * 2, true)); }
    if (!validStoredName(name)) { fail("invalid entry name"); }
    visit({ name, raw: bytes.slice(at, at + entrySize), size: data.getUint32(at + 20, true), address: data.getUint32(at + 24, true) });
    at += align(length);
  }
}

function newEntry(name, directory) {
  const raw = new Uint8Array(entrySize);
  raw[19] = directory ? 0x10 : 1;
  raw[28] = 0xff;
  return { name, raw, ...(directory ? { children: new Map(), padding: 0xff } : {}) };
}

export async function openRofs(image, { signal } = {}) {
  if (!(image instanceof Blob)) { throw new TypeError("ROFS image must be a File or Blob"); }
  signal?.throwIfAborted();
  const prefix = await read(image, 0, headerSize);
  const type = String.fromCharCode(...prefix.subarray(0, 4));
  if (prefix.length !== headerSize || !["ROFS", "ROFx", "ROFX"].includes(type)) { fail("unsupported image signature"); }
  const header = view(prefix), start = prefix[4], rootAddress = header.getUint32(8, true);
  const adjustment = type === "ROFS" ? 0 : rootAddress - start;
  const treeAt = rootAddress - adjustment, treeSize = header.getUint32(12, true);
  const filesAt = header.getUint32(16, true) - adjustment, filesSize = header.getUint32(20, true);
  const imageSize = header.getUint32(36, true), maxSize = header.getUint32(44, true);
  if (header.getUint16(6, true) !== 0x200 || start < headerSize || adjustment < 0 || treeAt !== start ||
      treeSize < dirSize + 4 || treeAt + treeSize > filesAt || filesAt + filesSize > imageSize || imageSize > image.size ||
      treeSize + filesSize > metadataLimit) { fail("unsupported header or invalid section bounds"); }
  const [headerBytes, tree, files] = await Promise.all([read(image, 0, start), read(image, treeAt, treeSize), read(image, filesAt, filesSize)]);
  signal?.throwIfAborted();
  const dirs = view(tree), visited = new Set(), dirRanges = [], fileRanges = [];
  let indexedFiles = 0;
  function parseDirectory(node, at, depth) {
    if (depth > 64 || visited.has(at) || at < 0 || at + dirSize > treeSize) { fail("invalid directory address"); }
    visited.add(at);
    const size = dirs.getUint16(at, true), first = tree[at + 3], sortAt = at + size;
    if (first < dirSize || size < first || sortAt + 4 > treeSize) { fail("invalid directory size"); }
    const dirCount = dirs.getUint16(sortAt, true), fileCount = dirs.getUint16(sortAt + 2, true);
    const end = at + align(size + align(4 + 2 * (dirCount + fileCount)));
    if (end > treeSize) { fail("truncated directory index"); }
    dirRanges.push([at, end]);
    node.children = new Map();
    node.padding = tree[at + 2];
    const add = (entry) => {
      const key = fold(entry.name);
      const old = node.children.get(key);
      if (old) {
        if (entry.kind === "hidden" && old.kind === "hidden" && entry.name === old.name && entry.raw.subarray(2).every((byte, index) => byte === old.raw[index + 2])) {
          old.copies = (old.copies ?? 1) + 1;
          return;
        }
        fail(`duplicate entry name ${entry.name} in ${node.name ?? "/"}`);
      }
      node.children.set(key, entry);
    };
    const subdirs = [], localFiles = [];
    entries(tree, at + first, sortAt, true, (entry) => { add(entry); subdirs.push(entry); });
    const fileSize = dirs.getUint32(at + 8, true);
    if (fileSize) {
      const from = dirs.getUint32(at + 4, true) - adjustment - filesAt;
      indexedFiles += fileSize;
      if (from < 0 || from + fileSize > filesSize || indexedFiles > filesSize) { fail("invalid file table address"); }
      fileRanges.push([from, from + fileSize]);
      entries(files, from, from + fileSize, false, (entry) => {
        const { address, size } = entry, offset = address - adjustment;
        if (address === 0 || address === 0xffffffff) { entry.kind = "hidden"; }
        else if (address < adjustment) { entry.kind = "reference"; }
        else {
          if (offset < filesAt + filesSize || offset + size > imageSize) { fail("invalid file data address"); }
          entry.data = image.slice(offset, offset + size);
        }
        add(entry);
        localFiles.push(entry);
      });
    }
    if (subdirs.length !== dirCount || localFiles.length !== fileCount) { fail("directory index count mismatch"); }
    for (const entry of subdirs) { parseDirectory(entry, entry.address - adjustment - treeAt, depth + 1); }
  }
  const root = {};
  parseDirectory(root, 0, 0);
  for (const ranges of [dirRanges, fileRanges]) {
    ranges.sort((a, b) => a[0] - b[0]);
    if (ranges.some(([at], index) => index && at < ranges[index - 1][1])) { fail("overlapping directory or file tables"); }
  }
  return { type, root, header: headerBytes, adjustment, imageSize, maxSize };
}

export function listRofs(tree) {
  const paths = [];
  function walk(dir, prefix) {
    for (const entry of dir.children.values()) {
      const path = `${prefix}/${entry.name}`;
      paths.push({ path, kind: entry.children ? "directory" : entry.kind ?? "file", size: entry.data?.size ?? entry.size ?? 0 });
      if (entry.children) { walk(entry, path); }
    }
  }
  walk(tree.root, "");
  return paths;
}

function pathParts(path) {
  const parts = path.replaceAll("\\", "/").replace(/^\/|\/$/g, "").split("/");
  if (parts.length > 65 || parts.some((name) => !validName(name))) { fail("invalid image path"); }
  return parts;
}

export function deleteRofsPath(tree, path) {
  const parts = pathParts(path), name = parts.pop();
  let dir = tree.root;
  for (const part of parts) { dir = dir?.children?.get(fold(part)); }
  if (!dir?.children?.delete(fold(name))) { fail("path not found"); }
}

export async function putRofsFile(tree, path, data, { signal } = {}) {
  if (!(data instanceof Blob)) { throw new TypeError("replacement must be a File or Blob"); }
  const parts = pathParts(path), name = parts.pop();
  const uid = await read(data, 0, 16);
  signal?.throwIfAborted();
  let dir = tree.root;
  for (const part of parts) {
    const key = fold(part);
    if (!dir.children.has(key)) { dir.children.set(key, newEntry(part, true)); }
    dir = dir.children.get(key);
    if (!dir.children) { fail("a file already occupies a parent path"); }
  }
  const key = fold(name), old = dir.children.get(key);
  if (old?.children) { fail("a directory already occupies this path"); }
  const entry = old ?? newEntry(name, false);
  entry.raw.fill(0xff, 2, 18);
  entry.raw.set(uid, 2);
  entry.data = data;
  entry.kind = undefined;
  entry.copies = undefined;
  dir.children.set(key, entry);
}

export function buildRofs(tree, { limit = tree.maxSize || 0xffffffff } = {}) {
  const header = tree.header.slice(), h = view(header), base = tree.adjustment;
  if (h.getUint32(40, true)) { fail("rebuilding images with a nonzero ROFS checksum is not supported"); }
  const dirs = [], ordered = new Map(), dirOffsets = new Map(), fileOffsets = new Map();
  const entryLength = ({ name }) => align(entrySize + name.length * 2);
  const total = (entries) => {
    const last = entries.at(-1);
    return last ? entries.reduce((sum, entry) => sum + entryLength(entry), 0) - entryLength(last) + entrySize + last.name.length * 2 : 0;
  };
  let at = header.length;
  function layout(dir) {
    const entries = [...dir.children.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .flatMap(([, entry]) => Array(entry.copies ?? 1).fill(entry));
    const subdirs = entries.filter(({ children }) => children), files = entries.filter(({ children }) => !children);
    const size = dirSize + total(subdirs), fileSize = total(files);
    if (size > 0xffff || files.length > 0xffff || fileSize > 0x40000) { fail("directory exceeds index capacity"); }
    ordered.set(dir, { subdirs, files, size, fileSize });
    dirs.push(dir);
    dirOffsets.set(dir, at);
    at += align(size + align(4 + 2 * entries.length));
    for (const subdir of subdirs) { layout(subdir); }
  }
  layout(tree.root);
  const filesAt = at;
  for (const dir of dirs) {
    fileOffsets.set(dir, at);
    at += align(ordered.get(dir).fileSize);
  }
  const contentAt = at;
  const cap = Math.min(limit, tree.maxSize || 0xffffffff, 0xfffffffe - base);
  if (contentAt > cap || contentAt - header.length > metadataLimit) { fail("rebuilt metadata exceeds available space"); }
  const metadata = new Uint8Array(contentAt - header.length).fill(0xff), m = view(metadata);
  const payload = [];
  function writeEntry(entry, offset, size, address) {
    metadata.set(entry.raw, offset);
    const length = entrySize + entry.name.length * 2;
    m.setUint16(offset, align(length), true);
    metadata[offset + 18] = entrySize;
    m.setUint32(offset + 20, size, true);
    m.setUint32(offset + 24, address, true);
    metadata[offset + 29] = entry.name.length;
    for (let i = 0; i < entry.name.length; i++) { m.setUint16(offset + entrySize + i * 2, entry.name.charCodeAt(i), true); }
    return align(length);
  }
  for (const dir of dirs) {
    const { subdirs, files, size, fileSize } = ordered.get(dir);
    const start = dirOffsets.get(dir) - header.length, fileStart = fileOffsets.get(dir) - header.length;
    m.setUint16(start, size, true);
    metadata[start + 2] = dir.padding;
    metadata[start + 3] = dirSize;
    m.setUint32(start + 4, fileSize ? fileOffsets.get(dir) + base : 0, true);
    m.setUint32(start + 8, fileSize, true);
    let index = start + size;
    m.setUint16(index, subdirs.length, true);
    m.setUint16(index + 2, files.length, true);
    index += 4;
    let offset = start + dirSize;
    for (const entry of subdirs) {
      m.setUint16(index, (offset - start) / 4, true);
      index += 2;
      offset += writeEntry(entry, offset, ordered.get(entry).size, dirOffsets.get(entry) + base);
    }
    offset = fileStart;
    for (const entry of files) {
      m.setUint16(index, (offset - fileStart) / 4, true);
      index += 2;
      const size = entry.data?.size ?? entry.size;
      const address = entry.data ? at + base : entry.address;
      if (entry.data) {
        const padded = align(size);
        if (at + padded > cap) { fail("rebuilt image exceeds available space"); }
        payload.push(entry.data, new Uint8Array(padded - size).fill(0xff));
        at += padded;
      }
      offset += writeEntry(entry, offset, size, address);
    }
  }
  h.setUint32(12, filesAt - header.length, true);
  h.setUint32(16, filesAt + base, true);
  h.setUint32(20, contentAt - filesAt, true);
  h.setUint32(36, at, true);
  return new Blob([header, metadata, ...payload]);
}
