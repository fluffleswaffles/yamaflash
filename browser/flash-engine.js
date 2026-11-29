import { WebUsbTransport } from "./webusb.js";
import { RapuRomSession } from "./rapu-rom.js";
import { romRoute } from "./rom-watch.js";
import { buildBootLoader, executeBootLoader } from "./boot-loader.js";
import { AdlSession, adlBootMediaRoute } from "./adl.js";
import { buildFlashPlan } from "./flash-plan.js";
import { certificateNameTable, certificateNames, prepareFurMetadataCommand } from "./flash-metadata.js";
import { FpsxRecordPlanner } from "./fpsx-plan.js";
import { closeSession, mediaPoll, phoneStatus } from "./media.js";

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
  return image.firmware.flash_records
    .filter((record) => {
      if (record.marker === 0x54) return true;
      if (record.marker !== 0x5d) return false;
      return typeof record.identifier_hex === "string" && record.identifier_hex.startsWith(wanted);
    })
    .map((record) => ({
      file: image.blob, offset: record.offset,
      length: record.data_offset + record.size - record.offset,
    }));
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
  return { transport, report, root: report.identityReport.identity.rootIdentifier };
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

export function watchRestart(usb, { oldDevice } = {}) {
  const productIds = [];
  let disconnected = false, disconnectedAt = null;
  const onDisconnect = (event) => {
    if (oldDevice && event.device !== oldDevice) return;
    disconnected = true;
    disconnectedAt ??= Date.now();
  };
  const onConnect = (event) => {
    const device = event.device;
    if (device?.vendorId !== 0x0421 || productIds.includes(device.productId)) return;
    productIds.push(device.productId);
  };
  const attached = Boolean(usb && typeof usb.addEventListener === "function");
  if (attached) {
    usb.addEventListener("disconnect", onDisconnect);
    usb.addEventListener("connect", onConnect);
  }
  const snapshot = () => ({
    disconnected, productIds: [...productIds],
    booted: productIds.includes(0x032f), flashMode: productIds.includes(0x0106),
  });
  const note = (device) => {
    if (device?.vendorId !== 0x0421 || device === oldDevice) return;
    if (!productIds.includes(device.productId)) productIds.push(device.productId);
  };
  return {
    snapshot,
    async wait({ signal, timeoutMs = 30000, settleMs = 3000 } = {}) {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        signal?.throwIfAborted();
        if (typeof usb?.getDevices === "function") {
          const granted = await usb.getDevices().catch(() => []);
          for (const device of granted) note(device);
        }
        const state = snapshot();
        if (state.booted || state.flashMode) return { ...state, waitedMs: Date.now() - started };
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
  signal, onProgress = () => {}, skipUda = true, root,
} = {}) {
  if (!plan || plan.kind !== "flash-plan") throw new TypeError("a flash plan is required");
  const emit = (row) => { try { onProgress(row); } catch { /* progress must not abort a write */ } };
  const slots = plan.slots.filter((slot) => !skipUda || slot.slot !== "CNT1");
  const written = [];

  const poll = await session.exchangeFramed(mediaPoll(), { signal, timeoutMs: 15000 });
  emit({ step: "media-poll", bytes: poll.length });
  const info = await session.exchangeFramed(phoneStatus(), { signal, timeoutMs: 15000 });
  emit({ step: "phone-info", bytes: info.length });

  const names = new Set();
  for (const image of plan.images ?? []) {
    for (const name of certificateNames(image.firmware?.metadata ?? [])) names.add(name);
  }
  if (names.size) {
    const table = certificateNameTable([...names]);
    await session.sendMedia(table, { signal, timeoutMs: 15000 });
    emit({ step: "cert-names", names: [...names], frameBytes: table.length, acknowledged: true });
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
    const ack = await session.sendMedia(closeSession(), { signal, timeoutMs: 5000 });
    emit({ step: "restart-ack", ack: ack.rawHex });
  } catch (error) {
    emit({ step: "restart-ack", error: error.message });
  }
  return { written, slots: slots.map((slot) => slot.slot), flashVerified: false, hardwareVerified: false };
}

export async function directFlash({
  device, packageEntries, plan: preparedPlan, loaders, template,
  usb = globalThis.navigator?.usb, signal, selectDevice,
  skipUda = true, coreOnly = false, onProgress = () => {},
} = {}) {
  if (!device || device.vendorId !== 0x0421 || device.productId !== 0x0106) {
    throw new FlashError("direct flash needs the phone in 0421:0106 boot mode", "DEVICE");
  }
  if (!template) throw new FlashError("boot loader template is required", "TEMPLATE");
  const plan = preparedPlan ?? await buildFlashPlan(packageEntries, {
    signal, onProgress: (row) => onProgress({ step: "plan", ...row }),
  });
  const required = coreOnly ? ["MCU"] : ["MCU", "PPM1", "PPM2", "ENO"];
  const missing = required.filter((slot) => !plan.slots.some((row) => row.slot === slot));
  if (missing.length) throw new FlashError(`package is missing ${missing.join(", ")}`, "PLAN");
  if (plan.warnings.length) throw new FlashError(plan.warnings.join("; "), "PLAN");
  const active = coreOnly ? { ...plan, slots: plan.slots.filter((slot) => slot.slot === "MCU") } : plan;
  if (!plan.images.length || plan.images.some((image) => !image.blob)) throw new FlashError("package images are not attached to the plan", "PLAN");
  const boot = await openBootRom(device, { usb, signal });
  let transport = boot.transport;
  try {
    onProgress({ step: "boot-loader", root: boot.root });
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
  const restartWatch = watchRestart(usb, { oldDevice: sessionDevice });
  let result;
  try {
    result = await runMediaFlash(active, session, { signal, onProgress, skipUda, root: boot.root });
  } finally {
    await session.close().catch(() => {});
  }
  const restart = await restartWatch.wait({ signal, timeoutMs: 30000 });
  restartWatch.stop();
  onProgress({ step: "restart", ...restart });
  return { ...result, restart, plan: active };
}
