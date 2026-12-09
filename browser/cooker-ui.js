import { eraseEndForRecord, extractCookerImage, inspectCooker, repackCookerImage } from "./fwcooker.js";
import { crcPatchOffset, unlockCoreRofs2 } from "./cfwmod.js";
import { crc32, forceCrc32 } from "./crc32.js";
import { buildRofs, deleteRofsPath, listRofs, openRofs, putRofsFile } from "./rofs.js";

const element = (name) => document.querySelector(`#cooker-${name}`);
const file = element("file"), image = element("image"), groups = element("group");
const inspect = element("inspect"), unlockCore = element("unlock-core"), extract = element("extract"), repack = element("repack"), cancel = element("cancel");
const status = element("status"), info = element("group-info"), download = element("download");
const editor = element("editor"), openTree = element("open-tree"), paths = element("paths"), filter = element("filter");
const path = element("path"), local = element("local"), put = element("put"), remove = element("delete");
const buildImage = element("build-image"), buildFirmware = element("build-firmware");
let controller, report, url, tree;

const selectedGroup = () => groups.value === "" ? undefined : report?.groups[Number(groups.value)];
const groupMaxEnd = (group) => group?.code_records?.[0] ? eraseEndForRecord(report?.metadata, group.code_records[0]) : null;
const groupMaxSize = (group) => {
  if (!group) return null;
  const maxEnd = groupMaxEnd(group);
  return maxEnd !== null ? Math.max(group.image_size, maxEnd - group.code_records[0].address - group.image_offset) : group.image_size;
};
const imageName = (group) => `${file.files[0].name}.${group.index}.${group.image_type.toLowerCase()}.img`;
function firmwareName(name) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)}.cooked${name.slice(dot)}` : `${name}.cooked.fpsx`;
}

function updateControls() {
  const group = selectedGroup();
  const busy = Boolean(controller), canRepack = Boolean(group && !group.repack_error);
  file.disabled = busy;
  inspect.disabled = busy || !file.files[0];
  if (unlockCore) {
    unlockCore.hidden = report?.firmware_type !== "CORE";
    unlockCore.disabled = busy || report?.firmware_type !== "CORE";
  }
  groups.disabled = busy || !groups.options.length;
  extract.disabled = busy || !group;
  image.disabled = busy || !canRepack;
  repack.disabled = image.disabled || !image.files[0];
  cancel.disabled = !busy;
  editor.disabled = busy || !["ROFS", "ROFX"].includes(group?.image_type);
  openTree.disabled = Boolean(tree);
  filter.disabled = paths.disabled = path.disabled = local.disabled = !tree;
  remove.disabled = !tree || paths.selectedIndex < 0;
  put.disabled = !tree || !path.value || !local.files[0];
  buildImage.disabled = !tree;
  buildFirmware.disabled = !tree || !canRepack;
  const maxSize = groupMaxSize(group);
  info.textContent = group ? `${group.image_size} bytes${maxSize && maxSize > group.image_size ? ` (partition allows up to ${maxSize} bytes)` : ""}. ${group.repack_error ?? "Ready to repack."}` : "";
}

function renderPaths() {
  const query = filter.value.toLowerCase(), fragment = document.createDocumentFragment();
  for (const entry of tree ? listRofs(tree) : []) {
    if (!entry.path.toLowerCase().includes(query)) { continue; }
    fragment.append(new Option(`${entry.path} (${entry.kind})`, entry.path));
  }
  paths.replaceChildren(fragment);
}

function resetTree() {
  tree = undefined;
  paths.replaceChildren();
  filter.value = path.value = local.value = "";
}

function clearDownload() {
  if (url) { URL.revokeObjectURL(url); }
  url = undefined;
  download.removeAttribute("href");
  download.hidden = true;
}

function showDownload(blob, name) {
  url = URL.createObjectURL(blob);
  download.href = url;
  download.download = name;
  download.textContent = `Download ${name}`;
  download.hidden = false;
}

async function run(message, operation) {
  if (controller) { return; }
  clearDownload();
  controller = new AbortController();
  status.textContent = `${message}…`;
  updateControls();
  try {
    const options = { signal: controller.signal, onProgress: ({ bytesRead, fileSize }) => {
      status.textContent = `${message}: ${Math.floor(bytesRead / fileSize * 100)}% read`;
    } };
    await operation(options);
  } catch (error) {
    status.textContent = error.name === "AbortError" ? "operation cancelled" : `Error: ${error.message}`;
  } finally {
    controller = undefined;
    updateControls();
  }
}

file.addEventListener("change", () => {
  report = undefined;
  groups.replaceChildren();
  resetTree();
  image.value = "";
  clearDownload();
  status.textContent = file.files[0] ? "ready to inspect" : "choose a firmware file";
  updateControls();
});
groups.addEventListener("change", () => {
  resetTree();
  image.value = "";
  clearDownload();
  updateControls();
});
image.addEventListener("change", () => {
  clearDownload();
  updateControls();
});
filter.addEventListener("input", () => {
  renderPaths();
  updateControls();
});
paths.addEventListener("change", () => {
  path.value = paths.value;
  updateControls();
});
path.addEventListener("input", updateControls);
local.addEventListener("change", () => {
  if (!path.value) { path.value = local.files[0]?.name ?? ""; }
  updateControls();
});
cancel.addEventListener("click", () => controller?.abort());

inspect.addEventListener("click", () => run("Inspecting firmware", async (options) => {
  report = undefined;
  groups.replaceChildren();
  resetTree();
  image.value = "";
  report = await inspectCooker(file.files[0], options);
  for (const group of report.groups) {
    if (group.image_offset === null) { continue; }
    const address = group.code_records[0].address.toString(16);
    groups.add(new Option(`${group.index}: ${group.image_type} at 0x${address}`, group.index));
  }
  status.textContent = `${report.firmware_type}: ${report.record_count} records, ${groups.options.length} recognized image groups`;
}));

extract.addEventListener("click", () => run("Extracting image", async (options) => {
  const group = selectedGroup();
  const output = await extractCookerImage(file.files[0], group.index, options);
  showDownload(output, imageName(group));
  status.textContent = "Image extracted";
}));

repack.addEventListener("click", () => run("Repacking firmware", async (options) => {
  const source = file.files[0], replacement = image.files[0], group = selectedGroup();
  const maxEnd = groupMaxEnd(group);
  const want = await crc32(source, options);
  const output = await repackCookerImage(source, group.index, replacement, { ...options, maxEnd });
  const offset = await crcPatchOffset(output, options);
  const forced = await forceCrc32(output, want, { offset, signal: options.signal }).catch(() => output);
  showDownload(forced, firmwareName(source.name));
  status.textContent = "Firmware repacked (CRC32 preserved).";
}));

unlockCore?.addEventListener("click", () => run("Unlocking ROFS2 in core", async (options) => {
  const source = file.files[0];
  const res = await unlockCoreRofs2(source, { fw: report, signal: options.signal });
  if (!res.unlocked) {
    status.textContent = res.flag === 0x2c || res.flag === 0x2d
      ? `Core ROFS2 is already unlocked (flag 0x${res.flag.toString(16)}).`
      : "No SOS+ROFS2 entry found in PASUBTOC.";
    return;
  }
  showDownload(res.fpsx, firmwareName(source.name));
  status.textContent = `Unlocked SOS+ROFS2 -> SOS,ROFS2 (CRC32 ${res.crc32.toString(16).padStart(8, "0")} preserved).`;
}));

openTree.addEventListener("click", () => run("Opening file tree", async (options) => {
  const source = await extractCookerImage(file.files[0], selectedGroup().index, options);
  tree = await openRofs(source, options);
  renderPaths();
  status.textContent = `${tree.type} file tree opened`;
}));

remove.addEventListener("click", () => {
  const selected = paths.value;
  if (!selected || !window.confirm(`Remove ${selected} and any contents from the image?`)) { return; }
  return run("Removing path", () => {
    deleteRofsPath(tree, selected);
    path.value = "";
    renderPaths();
    status.textContent = `Removed ${selected} from this image`;
  });
});

put.addEventListener("click", () => run("Updating file tree", async (options) => {
  await putRofsFile(tree, path.value, local.files[0], options);
  local.value = "";
  renderPaths();
  status.textContent = `Added or replaced ${path.value}`;
}));

buildImage.addEventListener("click", () => run("Building image", () => {
  const group = selectedGroup();
  showDownload(buildRofs(tree, { limit: groupMaxSize(group) }), `edited.${imageName(group)}`);
  status.textContent = "Edited image built";
}));

buildFirmware.addEventListener("click", () => run("Building firmware", async (options) => {
  const source = file.files[0], group = selectedGroup();
  const maxEnd = groupMaxEnd(group);
  const rebuilt = buildRofs(tree, { limit: groupMaxSize(group) });
  const want = await crc32(source, options);
  const output = await repackCookerImage(source, group.index, rebuilt, { ...options, maxEnd });
  const offset = await crcPatchOffset(output, options);
  const forced = await forceCrc32(output, want, { offset, signal: options.signal }).catch(() => output);
  showDownload(forced, firmwareName(source.name));
  status.textContent = "Edited firmware built (CRC32 preserved).";
}));

updateControls();
