import { WebUsbTransport, clearQuarantine } from "./webusb.js";
import { IsiSession } from "./isi.js";
import { RapuRomSession } from "./rapu-rom.js";
import { romRoute } from "./rom-watch.js";
import { buildBootLoader, executeBootLoader } from "./boot-loader.js";
import { AdlSession, CERT_TABLE_KEYS, adlBootMediaRoute, certificateRows, dumpRpl } from "./adl.js";
import { buildFlashPlan } from "./flash-plan.js";
import { certificateNameTable, certificateNames, prepareFurMetadataCommand } from "./flash-metadata.js";
import { FpsxRecordPlanner } from "./fpsx-plan.js";
import { RESTART_MODES, closeSession, mediaPoll, phoneStatus } from "./media.js";
import { isBootProductId, normalProductIds, profileForDevice } from "./symbian-reboot.js";

export class FlashError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "FlashError";
    this.code = code;
  }
}

// phoenix turns every programming record of the package into one FLASH message
const PROGRAM_MARKERS = new Set([0x54, 0x5d]);

export function programSelections(image, { root } = {}) {
  if (!image?.blob || !image?.firmware) throw new TypeError("image needs a Blob and parsed firmware");
  const certs = image.firmware.flash_records.filter((record) => record.marker === 0x5d);
  if (certs.length && typeof root !== "string") {
    throw new FlashError("the package carries certificate blocks; the phone root identifier is required to pick one variant", "CERT_ROOT");
  }
  const wanted = typeof root === "string" ? root.toLowerCase() : null;
  let keptCerts = 0;
  const selections = image.firmware.flash_records
    .filter((record) => {
      if (record.marker === 0x54) return true;
      if (record.marker !== 0x5d) return false;
      const match = typeof record.identifier_hex === "string" && record.identifier_hex.startsWith(wanted);
      if (match) keptCerts++;
      return match;
    })
    .map((record) => ({
      file: image.blob, offset: record.offset,
      length: record.data_offset + record.size - record.offset,
    }));
  if (certs.length && !keptCerts) {
    throw new FlashError(`package has no certificate variant matching phone root ${wanted}`, "CERT_ROOT");
  }
  return selections;
}

const LOADER_EXTENDED_TAGS = new Set([0xe1, 0xe4, 0xe5, 0xea, 0xee, 0xf3]);

function asicIdsFromD4Hex(valueHex) {
  if (typeof valueHex !== "string" || valueHex.length < 18 || (valueHex.length & 1)) return null;
  const stride = parseInt(valueHex.slice(0, 2), 16);
  const body = valueHex.slice(2).toLowerCase();
  if (stride !== 8 || body.length % 16 !== 0) return null;
  const ids = new Set();
  for (let at = 0; at < body.length; at += 16) ids.add(body.slice(at, at + 16));
  return ids.size ? ids : null;
}

export function asicIdsFromMetadata(metadata) {
  if (!Array.isArray(metadata)) return null;
  const row = metadata.find((entry) => entry?.tag === 0xd4 && typeof entry.value_hex === "string");
  return row ? asicIdsFromD4Hex(row.value_hex) : null;
}

function asicIdsFromContainer(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 9 || ![0xb0, 0xb1, 0xb2].includes(bytes[0])) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bodyOffset = 5 + view.getUint32(1, false);
  const count = view.getUint32(5, false);
  if (bodyOffset < 9 || bodyOffset > bytes.length) return null;
  let pos = 9;
  for (let i = 0; i < count && pos < bodyOffset; i++) {
    const tag = bytes[pos++];
    let length;
    if (tag === 0xfa) {
      if (pos + 5 > bodyOffset) return null;
      length = view.getUint32(pos + 1, false);
      pos += 5;
    } else if (LOADER_EXTENDED_TAGS.has(tag)) {
      if (pos + 2 > bodyOffset) return null;
      length = (bytes[pos] << 8) | bytes[pos + 1];
      pos += 2;
    } else {
      if (pos + 1 > bodyOffset) return null;
      length = bytes[pos++];
    }
    if (pos + length > bodyOffset) return null;
    if (tag === 0xd4) {
      const hexStr = Array.from(bytes.subarray(pos, pos + length), (b) => b.toString(16).padStart(2, "0")).join("");
      return asicIdsFromD4Hex(hexStr);
    }
    pos += length;
  }
  return null;
}

export async function openBootRom(device, { usb, signal, timeoutMs = 4000 } = {}) {
  const transport = new WebUsbTransport(device, { usb, timeoutMs });
  try {
    await transport.open(romRoute(device), { signal, timeoutMs });
  } catch (error) {
    await transport.close().catch(() => {});
    throw new FlashError(`cannot open 0421:0106 boot mode: ${error.message}`, "OPEN");
  }
  const session = new RapuRomSession(transport);
  const report = await session.identify({ signal, timeoutMs });
  if (!report.identityReport?.identity?.rootIdentifier) {
    throw new FlashError("phone did not return a root identifier", "IDENTITY");
  }
  return {
    transport, report, root: report.identityReport.identity.rootIdentifier,
    asicSelectionId: report.identityReport.identity.asicSelectionId?.toLowerCase() ?? null,
  };
}

export async function uploadBootLoader({ transport, root, b0, alg, template, signal, onProgress }) {
  if (!(b0 instanceof Uint8Array) || !(alg instanceof Uint8Array)) throw new TypeError("loader files must be Uint8Array");
  const rootBytes = Uint8Array.from(root.match(/../g), (pair) => parseInt(pair, 16));
  const plan = buildBootLoader({ b0, alg, root: rootBytes, template });
  const report = await executeBootLoader(transport, plan.steps, { signal, onProgress, timeoutMs: 4000 });
  return { ...plan, report };
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => {
    clearTimeout(timer);
    reject(signal.reason ?? new DOMException("cancelled", "AbortError"));
  }, { once: true });
});

export async function findReenumeratedDevice(usb = globalThis.navigator?.usb, {
  oldDevice, timeoutMs = 10000, signal,
} = {}) {
  if (!usb) throw new FlashError("WebUSB is unavailable", "USB");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    let devices = [];
    try { devices = await usb.getDevices(); } catch { /* keep polling */ }
    const fresh = devices.find((device) => device.vendorId === 0x0421 &&
      device.productId === 0x0106 && device !== oldDevice);
    if (fresh) return fresh;
    await sleep(250, signal);
  }
  return null;
}

export function watchRestart(usb, { oldDevice, normalPids = normalProductIds() } = {}) {
  const normalSet = new Set(normalPids);
  const productIds = [];
  let bootedDevice = null;
  let disconnected = false, disconnectedAt = null;
  const onDisconnect = (event) => {
    if (oldDevice && event.device !== oldDevice) return;
    disconnected = true;
    disconnectedAt ??= Date.now();
  };
  const onConnect = (event) => {
    const device = event.device;
    if (device?.vendorId !== 0x0421) return;
    if (normalSet.has(device.productId)) bootedDevice = device;
    if (!productIds.includes(device.productId)) productIds.push(device.productId);
  };
  const attached = Boolean(usb && typeof usb.addEventListener === "function");
  if (attached) {
    usb.addEventListener("disconnect", onDisconnect);
    usb.addEventListener("connect", onConnect);
  }
  const snapshot = () => ({
    disconnected, productIds: [...productIds],
    booted: productIds.some((id) => normalSet.has(id)),
    serviceMode: productIds.some((id) => !isBootProductId(id) && !normalSet.has(id)),
    flashMode: productIds.includes(0x0106),
  });
  const note = (device) => {
    if (device?.vendorId !== 0x0421 || device === oldDevice) return;
    if (normalSet.has(device.productId)) bootedDevice ??= device;
    if (!productIds.includes(device.productId)) productIds.push(device.productId);
  };
  return {
    snapshot,
    bootedDevice: () => bootedDevice,
    async wait({ signal, timeoutMs = 30000, settleMs = 3000 } = {}) {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        signal?.throwIfAborted();
        if (typeof usb?.getDevices === "function") {
          const granted = await usb.getDevices().catch(() => []);
          for (const device of granted) note(device);
        }
        const state = snapshot();
        if (state.booted || state.serviceMode || state.flashMode) return { ...state, waitedMs: Date.now() - started };
        if (state.disconnected && disconnectedAt !== null && Date.now() - disconnectedAt >= settleMs) {
          return { ...state, waitedMs: Date.now() - started };
        }
        await sleep(250, signal);
      }
      return { ...snapshot(), waitedMs: Date.now() - started };
    },
    stop() {
      if (!attached) return;
      usb.removeEventListener("disconnect", onDisconnect);
      usb.removeEventListener("connect", onConnect);
    },
  };
}

export async function switchBootedToNormal(device, {
  usb = globalThis.navigator?.usb, signal, onProgress = () => {}, settleMs = 2000, retryDelayMs = 1500, attempts = 3,
} = {}) {
  if (!device) return { attempted: false, ok: false, reason: "no normal-mode USB device" };
  if (device.vendorId !== 0x0421 || isBootProductId(device.productId)) {
    return { attempted: false, ok: false, reason: "unsupported normal-mode USB device" };
  }
  const profile = profileForDevice(device) ?? undefined;
  await sleep(settleMs, signal);
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    signal?.throwIfAborted();
    let isi;
    try {
      clearQuarantine(device);
      isi = await IsiSession.open(device, { usb, profile, signal, timeoutMs: 4000 });
      const current = await isi.readMode({ signal, timeoutMs: 3000 }).catch(() => null);
      if (current?.mode === "normal") {
        onProgress({ step: "restart-normal", ok: true, alreadyNormal: true });
        return { attempted: true, ok: true, alreadyNormal: true };
      }
      const reply = await isi.setMode("normal", { signal, timeoutMs: 4000 });
      onProgress({ step: "restart-normal", ok: reply.ok, status: reply.status });
      return { attempted: true, ok: reply.ok, status: reply.status };
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      lastError = error.message;
    } finally {
      await isi?.close().catch(() => {});
      clearQuarantine(device);
    }
    if (attempt + 1 < attempts) await sleep(retryDelayMs, signal);
  }
  onProgress({ step: "restart-normal", ok: false, error: lastError });
  return { attempted: true, ok: false, error: lastError };
}

export async function openMedia(device, { usb = globalThis.navigator?.usb, signal, timeoutMs = 4000 } = {}) {
  const route = adlBootMediaRoute(device);
  if (!route) {
    const interfaces = (device.configurations ?? []).flatMap((config) =>
      config.interfaces.flatMap((iface) => iface.alternates.map((alt) => ({
        interfaceNumber: iface.interfaceNumber, alternateSetting: alt.alternateSetting,
        class: alt.interfaceClass, subclass: alt.interfaceSubclass,
        endpoints: alt.endpoints.map((endpoint) => `${endpoint.direction}${endpoint.endpointNumber}:${endpoint.packetSize ?? "?"}`),
      }))));
    throw new FlashError("boot media interface 0x01/0x81 was not found: " +
      JSON.stringify(interfaces), "MEDIA_ROUTE");
  }
  try {
    return await AdlSession.open(device, { usb, route, signal, timeoutMs });
  } catch (error) {
    throw new FlashError(`media route ${JSON.stringify(route)} failed: ${error.message}`, "MEDIA_OPEN");
  }
}

export async function runMediaFlash(plan, session, {
  signal, onProgress = () => {}, skipUda = true, selectedSlots,
  restartMode = "normal", backupRpl = false, rplBanks = ["CMT"], onRpl, root,
} = {}) {
  if (!plan || plan.kind !== "flash-plan") throw new TypeError("a flash plan is required");
  const emit = (row) => { try { onProgress(row); } catch { /* progress must not abort a write */ } };
  const allowed = selectedSlots ? new Set(selectedSlots) : null;
  const slots = allowed
    ? plan.slots.filter((slot) => allowed.has(slot.slot))
    : plan.slots.filter((slot) => !skipUda || slot.slot !== "CNT1");
  if (!slots.length) throw new FlashError("no flashable slots were selected", "PLAN");
  const written = [];

  const poll = await session.exchangeFramed(mediaPoll(), { signal, timeoutMs: 15000 });
  emit({ step: "media-poll", bytes: poll.length });
  const info = await session.exchangeFramed(phoneStatus(), { signal, timeoutMs: 15000 });
  emit({ step: "phone-info", bytes: info.length });

  const names = new Set();
  for (const slot of slots) {
    for (const image of slot.images) {
      const source = plan.images.find((row) => row.name === image.name);
      for (const name of certificateNames(source?.firmware?.metadata ?? [])) names.add(name);
    }
  }
  const tableNames = names.size ? [...names] : (backupRpl ? [...CERT_TABLE_KEYS] : []);
  if (tableNames.length) {
    const table = certificateNameTable(tableNames);
    await session.sendMedia(table, { signal, timeoutMs: 15000 });
    emit({ step: "cert-names", names: tableNames, frameBytes: table.length, acknowledged: true });
  }

  let rpl = null;
  if (backupRpl) {
    try {
      emit({ step: "rpl-backup-start", banks: rplBanks });
      rpl = await dumpRpl(session, {
        rows: certificateRows({ banks: rplBanks }), signal, skipHandshake: true,
        onProgress: (row) => emit({ step: "rpl-cert", ...row }),
      });
      await onRpl?.(rpl);
      emit({ step: "rpl-backup", certs: Object.keys(rpl.certs), empty: rpl.empty });
    } catch (error) {
      emit({ step: "rpl-backup-skipped", error: error.message });
    }
  }
  for (const slot of slots) {
    for (const image of slot.images) {
      const source = plan.images.find((row) => row.name === image.name);
      if (!source) throw new FlashError(`plan lost the source for ${image.name}`, "PLAN");
      signal?.throwIfAborted();
      if (!source.firmware.metadata.some((row) => row.tag === 0xc8 && row.size > 0)) {
        throw new FlashError(`${image.name} has no erase metadata`, "ERASE_METADATA");
      }
      emit({ step: "slot", slot: slot.slot, image: image.name, bytes: image.size });
      for (const tag of [0xc4, 0xee, 0xc8]) {
        const command = prepareFurMetadataCommand(source.firmware.metadata, {
          tag, targetAsic: tag === 0xc4 ? (source.firmware.flash_records[0]?.asic ?? 0) : undefined,
          routeLow: 0, routeHigh: 1,
        });
        if (command.omitted) continue;
        await session.sendMedia(command.frame, {
          signal, timeoutMs: tag === 0xc8 ? 300000 : 15000,
        });
        emit({ step: "metadata", slot: slot.slot, tag: tag.toString(16), bytes: command.frame.length });
      }
      const allCerts = source.firmware.flash_records.filter((record) => record.marker === 0x5d);
      const selections = programSelections(source, { root });
      const keptCerts = selections.length - source.firmware.flash_records.filter((record) => record.marker === 0x54).length;
      if (allCerts.length) {
        emit({
          step: "cert-select", slot: slot.slot, root: root ?? null,
          variants: new Set(allCerts.map((record) => record.identifier_hex?.slice(0, 18))).size,
          kept: keptCerts, dropped: allCerts.length - keptCerts,
        });
      }
      const planner = new FpsxRecordPlanner(selections, {
        routeLow: 0, routeHigh: 1, maxFrameLength: 0x100000, chunkSize: 0x10000,
        signal, onProgress: ({ bytesRead, totalBytes, preparedRecords }) =>
          emit({ step: "prepare", slot: slot.slot, bytesRead, totalBytes, preparedRecords }),
      });
      for await (const prepared of planner) {
        const frame = prepared.frame;
        const declared = ((frame[0] << 24) | (frame[1] << 16) | (frame[2] << 8) | frame[3]) >>> 0;
        if (declared !== frame.length) {
          throw new FlashError(`program frame length ${frame.length} does not match its FUR header ${declared}`, "PROGRAM_FRAME");
        }
        emit({
          step: "record", slot: slot.slot, address: prepared.address,
          bytes: prepared.payload_size, frameBytes: frame.length,
        });
        await session.sendMedia(frame, { signal, timeoutMs: 120000 });
        written.push({
          slot: slot.slot, address: prepared.address,
          bytes: prepared.payload_size, frame_bytes: frame.length,
        });
        emit({
          step: "program", slot: slot.slot, address: prepared.address,
          bytes: prepared.payload_size, frameBytes: frame.length, acknowledged: true,
        });
      }
      const status = await session.readStatus({ signal });
      if (status.error) {
        throw new FlashError(
          `${slot.slot} reported a programming error (type ${status.error.type}): ${status.error.hex}`,
          "PROGRAM_ERROR",
        );
      }
      emit({
        step: "status", slot: slot.slot, bytes: status.length,
        subblocks: status.subblocks, parseError: status.parseError,
      });
    }
  }
  try {
    const ack = await session.sendMedia(closeSession(restartMode), { signal, timeoutMs: 5000 });
    emit({ step: "restart-ack", mode: restartMode, ack: ack.rawHex });
  } catch (error) {
    emit({ step: "restart-ack", mode: restartMode, error: error.message });
  }
  return { written, slots: slots.map((slot) => slot.slot), rpl, restartMode, flashVerified: false, hardwareVerified: false };
}

async function openBootMediaAfterLoader({
  device, loaders, template, plan, usb, signal, selectDevice, onProgress = () => {},
}) {
  const boot = await openBootRom(device, { usb, signal });
  let transport = boot.transport;
  try {
    if (boot.asicSelectionId) {
      const loaderAsics = asicIdsFromContainer(loaders?.b0);
      if (loaderAsics && !loaderAsics.has(boot.asicSelectionId)) {
        throw new FlashError(`phone ASIC ${boot.asicSelectionId} is not supported by this RAPUv11 boot loader`, "UNSUPPORTED_ASIC");
      }
      if (plan) {
        for (const slot of plan.slots) {
          for (const image of slot.images) {
            const source = plan.images.find((row) => row.name === image.name);
            const imageAsics = asicIdsFromMetadata(source?.firmware?.metadata);
            if (imageAsics && !imageAsics.has(boot.asicSelectionId)) {
              throw new FlashError(`${image.name} does not match phone ASIC ${boot.asicSelectionId}`, "ASIC_MISMATCH");
            }
          }
        }
      }
    }
    onProgress({ step: "boot-loader", root: boot.root, asicSelectionId: boot.asicSelectionId });
    await uploadBootLoader({
      transport, root: boot.root, b0: loaders.b0, alg: loaders.alg, template, signal,
      onProgress: (row) => onProgress({ step: "boot-loader", ...row }),
    });
  } finally {
    await transport.close().catch(() => {});
  }
  let mediaDevice = await findReenumeratedDevice(usb, { oldDevice: device, signal, timeoutMs: 10000 });
  if (!mediaDevice) {
    const devices = await usb.getDevices().catch(() => []);
    if (!devices.includes(device)) {
      if (typeof selectDevice !== "function") {
        throw new FlashError("the phone restarted and needs a user click to select it again", "MEDIA_SELECT");
      }
      onProgress({ step: "media-select" });
      mediaDevice = await selectDevice();
    } else {
      mediaDevice = device;
    }
  }
  let session, sessionDevice = mediaDevice;
  try {
    session = await openMedia(mediaDevice, { usb, signal });
  } catch (error) {
    if (!["MEDIA_ROUTE", "MEDIA_OPEN", "IO"].includes(error.code)) throw error;
    if (typeof selectDevice !== "function") {
      throw new FlashError("the restarted phone needs a user click to select it again", "MEDIA_SELECT");
    }
    onProgress({ step: "media-reconnect" });
    const fresh = await selectDevice();
    sessionDevice = fresh;
    session = await openMedia(fresh, { usb, signal });
  }
  return { boot, session, sessionDevice };
}

export async function restartMediaSession(session, mode = "normal", {
  signal, onProgress = () => {}, skipHandshake = false,
} = {}) {
  if (!Object.hasOwn(RESTART_MODES, mode)) {
    throw new FlashError(`unsupported restart mode: ${mode}`, "MODE");
  }
  const emit = (row) => { try { onProgress(row); } catch {} };
  if (!skipHandshake) {
    const poll = await session.exchangeFramed(mediaPoll(), { signal, timeoutMs: 15000 });
    emit({ step: "media-poll", bytes: poll.length });
    const info = await session.exchangeFramed(phoneStatus(), { signal, timeoutMs: 15000 });
    emit({ step: "phone-info", bytes: info.length });
  }
  let ack = null;
  try {
    const res = await session.sendMedia(closeSession(mode), { signal, timeoutMs: 5000 });
    ack = { ok: true, rawHex: res.rawHex };
    emit({ step: "restart-ack", mode, code: RESTART_MODES[mode], ack: res.rawHex });
  } catch (error) {
    if (error?.name === "AbortError" || error?.code === "MEDIA_NAK") throw error;
    ack = { ok: false, error: error.message };
    emit({ step: "restart-ack", mode, code: RESTART_MODES[mode], error: error.message });
  }
  return { mode, code: RESTART_MODES[mode], ack };
}

export async function rebootFromDeadMode({
  device, mode = "normal", loaders, template, usb = globalThis.navigator?.usb,
  signal, selectDevice, waitForRestart = true, restartTimeoutMs = 30000, restartSettleMs = 5000,
  onProgress = () => {},
} = {}) {
  if (!Object.hasOwn(RESTART_MODES, mode)) {
    throw new FlashError(`unsupported restart mode: ${mode}`, "MODE");
  }
  if (!device || device.vendorId !== 0x0421 || device.productId !== 0x0106) {
    throw new FlashError("dead-mode reboot needs the phone in 0421:0106 boot mode", "DEVICE");
  }
  if (!template) throw new FlashError("boot loader template is required", "TEMPLATE");
  let boot = null, session = null, sessionDevice = device;
  try {
    ({ boot, session, sessionDevice } = await openBootMediaAfterLoader({
      device, loaders, template, usb, signal, selectDevice, onProgress,
    }));
  } catch (error) {
    const canTryMedia = error?.name !== "AbortError" &&
      !["OPEN", "UNSUPPORTED_ASIC", "ASIC_MISMATCH", "MEDIA_SELECT"].includes(error?.code) &&
      Boolean(adlBootMediaRoute(device));
    if (!canTryMedia) throw error;
    try {
      clearQuarantine(device);
      session = await openMedia(device, { usb, signal });
      sessionDevice = device;
    } catch {
      throw error;
    }
  }
  const restartWatch = waitForRestart ? watchRestart(usb, { oldDevice: sessionDevice }) : null;
  let result;
  try {
    result = await restartMediaSession(session, mode, { signal, onProgress });
  } finally {
    await session.close().catch(() => {});
  }
  let restartReport = null;
  if (restartWatch) {
    try {
      restartReport = await restartWatch.wait({ signal, timeoutMs: restartTimeoutMs, settleMs: restartSettleMs });
    } finally {
      restartWatch.stop();
    }
    onProgress({ step: "restart", mode, ...restartReport });
  }
  return {
    ...result,
    root: boot?.root ?? null,
    asicSelectionId: boot?.asicSelectionId ?? null,
    restart: restartReport,
  };
}

export async function dumpRplBootMode({
  device, loaders, template, usb = globalThis.navigator?.usb, signal,
  selectDevice, banks = ["CMT", "APE"], restartMode = "normal", onProgress = () => {},
} = {}) {
  if (!device || device.vendorId !== 0x0421 || device.productId !== 0x0106) {
    throw new FlashError("boot-mode RPL backup needs the phone in 0421:0106 boot mode", "DEVICE");
  }
  if (!template) throw new FlashError("boot loader template is required", "TEMPLATE");
  const { boot, session } = await openBootMediaAfterLoader({
    device, loaders, template, usb, signal, selectDevice, onProgress,
  });
  try {
    const rpl = await dumpRpl(session, {
      rows: certificateRows({ banks }), signal,
      onProgress: (row) => onProgress({ step: "rpl-cert", ...row }),
    });
    if (restartMode) {
      await session.sendMedia(closeSession(restartMode), { signal, timeoutMs: 5000 }).catch(() => {});
    }
    return { ...rpl, root: boot.root };
  } finally {
    await session.close().catch(() => {});
  }
}

export async function directFlash({
  device, packageEntries, plan: preparedPlan, loaders, template,
  usb = globalThis.navigator?.usb, signal, selectDevice,
  skipUda = true, coreOnly = false, selectedSlots, restartMode = "normal",
  backupRpl = false, rplBanks = ["CMT"], onRpl, onProgress = () => {},
} = {}) {
  if (!device || device.vendorId !== 0x0421 || device.productId !== 0x0106) {
    throw new FlashError("direct flash needs the phone in 0421:0106 boot mode", "DEVICE");
  }
  if (!template) throw new FlashError("boot loader template is required", "TEMPLATE");
  const plan = preparedPlan ?? await buildFlashPlan(packageEntries, {
    signal, onProgress: (row) => onProgress({ step: "plan", ...row }),
  });
  if (plan.warnings.length) throw new FlashError(plan.warnings.join("; "), "PLAN");
  let active;
  if (Array.isArray(selectedSlots)) {
    if (!selectedSlots.length) throw new FlashError("select at least one partition slot to flash", "PLAN");
    const chosen = new Set(selectedSlots);
    const available = new Set(plan.slots.map((row) => row.slot));
    const missing = [...chosen].filter((slot) => !available.has(slot));
    if (missing.length) throw new FlashError(`package is missing ${missing.join(", ")}`, "PLAN");
    active = { ...plan, slots: plan.slots.filter((slot) => chosen.has(slot.slot)) };
  } else {
    const required = coreOnly ? ["MCU"] : ["MCU", "PPM1", "PPM2"];
    const missing = required.filter((slot) => !plan.slots.some((row) => row.slot === slot));
    if (missing.length) throw new FlashError(`package is missing ${missing.join(", ")}`, "PLAN");
    active = coreOnly ? { ...plan, slots: plan.slots.filter((slot) => slot.slot === "MCU") } : plan;
  }
  if (!plan.images.length || plan.images.some((image) => !image.blob)) throw new FlashError("package images are not attached to the plan", "PLAN");
  const { boot, session, sessionDevice } = await openBootMediaAfterLoader({
    device, loaders, template, plan: active, usb, signal, selectDevice, onProgress,
  });
  const restartWatch = watchRestart(usb, { oldDevice: sessionDevice });
  let result;
  try {
    result = await runMediaFlash(active, session, {
      signal, onProgress, skipUda: Array.isArray(selectedSlots) ? false : skipUda,
      selectedSlots, restartMode, backupRpl, rplBanks, onRpl, root: boot.root,
    });
  } finally {
    await session.close().catch(() => {});
  }
  const restart = await restartWatch.wait({ signal, timeoutMs: 30000, settleMs: 15000 });
  const bootedDevice = restartWatch.bootedDevice();
  restartWatch.stop();
  let normalMode = null;
  if (restartMode === "normal" && restart.booted && bootedDevice) {
    normalMode = await switchBootedToNormal(bootedDevice, { usb, signal, onProgress }).catch((error) => ({
      attempted: true, ok: false, error: error.message,
    }));
  }
  const restartReport = { ...restart, normalModeSent: Boolean(normalMode?.ok), normalMode };
  onProgress({ step: "restart", ...restartReport });
  return { ...result, restart: restartReport, plan: active };
}
