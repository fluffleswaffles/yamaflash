import { WebUsbTransport, UsbTransportError, bulkRoutes } from "./webusb.js";

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const fail = (message, code) => { throw new UsbTransportError(message, code); };
const byte = (value) => Number.isInteger(value) && value >= 0 && value <= 255;

export const deviceProfiles = Object.freeze({
  e6: Object.freeze({
    vendorId: 0x0421, normalProductId: 0x032f, romProductId: 0x0106,
    modeReplyId: 0x20, symbianState: 7,
    route: Object.freeze({
      configurationValue: 1, controlInterfaceNumber: 14, interfaceNumber: 15,
      alternateSetting: 1, inEndpoint: 11, outEndpoint: 8, packetSize: 512,
    }),
  }),
  e5: Object.freeze({
    vendorId: 0x0421, normalProductId: 0x0380, romProductId: 0x0106,
    modeReplyId: 0x20, symbianState: 7,
    route: null,
  }),
  e7: Object.freeze({
    vendorId: 0x0421, normalProductId: 0x0335, romProductId: 0x0106,
    modeReplyId: 0x20, symbianState: 7,
    route: null,
  }),
});

export function profileForDevice(device) {
  return Object.values(deviceProfiles).find((profile) =>
    device?.vendorId === profile.vendorId && device.productId === profile.normalProductId) ?? null;
}

export function normalProductIds() {
  return Object.values(deviceProfiles).map((profile) => profile.normalProductId);
}

function profileFor(device) {
  return profileForDevice(device) ?? undefined;
}

function requireDevice(device, profile) {
  if (!profile || device?.vendorId !== profile.vendorId || device.productId !== profile.normalProductId) {
    fail("phone does not match the selected symbian profile", "DEVICE");
  }
}

function request(transactionId, object, command) {
  if (!byte(transactionId)) throw new TypeError("transaction id must be a byte");
  return Uint8Array.of(0x1b, 0, 0x10, 0x6f, 0, 6, 0, object, transactionId, command, 0, 0);
}

export const encodeSymbianModeQuery = (transactionId) => request(transactionId, 0x17, 0);
export const encodeSymbianReboot = (transactionId) => request(transactionId, 0x14, 4);

function failModeReply(message, raw, transactionId) {
  fail(`${message}, query: ${hex(encodeSymbianModeQuery(transactionId))}, reply: ${hex(raw) || "empty"}`, "MODE_REPLY");
}

function isPhonetControl(iface) {
  return Boolean(iface?.alternates.some((alt) => alt.alternateSetting === 0 &&
    alt.interfaceClass === 2 && alt.interfaceSubclass === 0xfe && alt.interfaceProtocol === 0 &&
    alt.endpoints.length === 0));
}

export function symbianRoute(device, profile = profileFor(device)) {
  requireDevice(device, profile);
  const expected = profile.route;
  if (!expected) {
    const candidates = bulkRoutes(device).filter((route) => {
      const config = device.configurations.find((entry) => entry.configurationValue === route.configurationValue);
      const control = config?.interfaces.find((entry) => entry.interfaceNumber === route.interfaceNumber - 1);
      if (!isPhonetControl(control)) return false;
      const iface = config.interfaces.find((entry) => entry.interfaceNumber === route.interfaceNumber);
      const alt = iface?.alternates.find((entry) => entry.alternateSetting === route.alternateSetting);
      return alt?.interfaceClass === 0x0a && alt.interfaceSubclass === 0 && alt.interfaceProtocol === 0 &&
        alt.endpoints.length === 2 && alt.endpoints.every((ep) => ep.type === "bulk" && [64, 512].includes(ep.packetSize));
    });
    const interfaces = new Set(candidates.map((route) => `${route.configurationValue}:${route.interfaceNumber}`));
    if (interfaces.size !== 1) fail("phone usb descriptors do not match the selected phonet profile", "ROUTE");
    if (candidates.length === 1) return candidates[0];
    const packetOf = (route) => {
      const config = device.configurations.find((entry) => entry.configurationValue === route.configurationValue);
      const iface = config?.interfaces.find((entry) => entry.interfaceNumber === route.interfaceNumber);
      const alt = iface?.alternates.find((entry) => entry.alternateSetting === route.alternateSetting);
      return Math.max(0, ...(alt?.endpoints ?? []).map((ep) => ep.packetSize ?? 0));
    };
    candidates.sort((left, right) => packetOf(right) - packetOf(left) || left.alternateSetting - right.alternateSetting);
    return candidates[0];
  }
  const candidates = bulkRoutes(device).filter((route) => {
    if (["configurationValue", "interfaceNumber", "alternateSetting", "inEndpoint", "outEndpoint"]
      .some((key) => route[key] !== expected[key])) return false;
    const config = device.configurations.find((entry) => entry.configurationValue === route.configurationValue);
    const control = config.interfaces.find((entry) => entry.interfaceNumber === expected.controlInterfaceNumber);
    if (!isPhonetControl(control)) return false;
    const iface = config.interfaces.find((entry) => entry.interfaceNumber === route.interfaceNumber);
    const alt = iface.alternates.find((entry) => entry.alternateSetting === route.alternateSetting);
    return alt.interfaceClass === 0x0a && alt.interfaceSubclass === 0 && alt.interfaceProtocol === 0 &&
      alt.endpoints.length === 2 && alt.endpoints.every((ep) => ep.type === "bulk" && ep.packetSize === expected.packetSize);
  });
  if (candidates.length !== 1) fail("phone usb descriptors do not match the selected phonet profile", "ROUTE");
  return candidates[0];
}

export function decodeSymbianModeReply(raw, transactionId, replyMessageId = 0x20) {
  if (!(raw instanceof Uint8Array)) throw new TypeError("mode reply must be uint8array");
  if (!byte(transactionId)) throw new TypeError("transaction id must be a byte");
  if (!byte(replyMessageId)) throw new TypeError("reply message id must be a byte");
  if (raw.length !== 12 || raw[4] !== 0 || raw[5] !== 6) failModeReply("invalid mode reply length", raw, transactionId);
  if (raw[0] !== 0x1b || raw[1] !== 0x10 || raw[2] !== 0 || raw[3] !== 0x6f ||
      raw[6] !== 0x17 || raw[8] !== transactionId) failModeReply("mode reply does not match query", raw, transactionId);
  if (raw[9] === 0xf0) failModeReply("phone returned a common error response", raw, transactionId);
  if (raw[9] !== replyMessageId) failModeReply("unexpected mode reply message", raw, transactionId);
  return {
    state: raw[11], messageId: raw[9], senderObject: raw[7], opaqueByte: raw[10], rawHex: hex(raw),
    replyGrammarVerified: false,
  };
}

async function readModeReply(io, transactionId, options, onRead, replyMessageId) {
  const raw = new Uint8Array(12);
  let received = 0;
  while (received < raw.length) {
    onRead();
    const chunk = await io.read(512, options);
    if (!chunk.length || chunk.length > raw.length - received) {
      const captured = new Uint8Array(received + chunk.length);
      captured.set(raw.subarray(0, received));
      captured.set(chunk, received);
      failModeReply("empty or oversized mode reply", captured, transactionId);
    }
    raw.set(chunk, received);
    received += chunk.length;
    if (received >= 6 && (raw[4] !== 0 || raw[5] !== 6)) failModeReply("invalid mode reply length", raw.subarray(0, received), transactionId);
  }
  return decodeSymbianModeReply(raw, transactionId, replyMessageId);
}

export async function rebootFromSymbian(device, route, {
  usb = globalThis.navigator?.usb, signal, initialTransactionId = 0,
  timeoutMs = 5000, disconnectTimeoutMs = 35000,
  profile = profileFor(device),
} = {}) {
  requireDevice(device, profile);
  if (!usb) fail("webusb unavailable", "UNAVAILABLE");
  if (!route || !Number.isInteger(route.inEndpoint) || !Number.isInteger(route.outEndpoint)) fail("explicit normal-mode bulk route required", "ROUTE");
  if (!byte(initialTransactionId)) throw new TypeError("initial transaction id must be a byte");
  for (const value of [timeoutMs, disconnectTimeoutMs]) {
    if (!Number.isInteger(value) || value < 1 || value > 0x7fffffff) throw new TypeError("invalid reboot timeout");
  }
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const transport = new WebUsbTransport(device, { usb, timeoutMs });
  const options = { signal: controller.signal, timeoutMs };
  let phase = "opening", disconnected = false, sendConfirmed = false, requests = 0;
  let resolveDisconnect, disconnectTimer, failure, modeReply, report;
  const disconnect = new Promise((resolve) => { resolveDisconnect = resolve; });
  const onDisconnect = (event) => {
    if (event.device !== device) return;
    disconnected = true;
    resolveDisconnect();
  };
  usb.addEventListener("disconnect", onDisconnect);
  const timer = setTimeout(() => controller.abort(new DOMException("reboot exchange timed out", "TimeoutError")), timeoutMs);
  const queryId = (initialTransactionId + 1) & 255;
  const rebootId = (queryId + 1) & 255;
  try {
    await transport.open(route, options);
    try {
      await transport.withExclusiveBulk(async (io) => {
        phase = "querying";
        requests++;
        await io.write(encodeSymbianModeQuery(queryId), options);
        modeReply = await readModeReply(io, queryId, options, () => { requests++; }, profile.modeReplyId);
        if (modeReply.state !== profile.symbianState) fail(`phone is not in the required symbian state, state: ${modeReply.state}, query: ${hex(encodeSymbianModeQuery(queryId))}, reply: ${modeReply.rawHex}`, "MODE");
        controller.signal.throwIfAborted();
        phase = "sending-reboot";
        requests++;
        await io.write(encodeSymbianReboot(rebootId), options);
        sendConfirmed = true;
        phase = "waiting-disconnect";
      });
    } catch (error) {
      const rebootPhase = phase === "sending-reboot" || phase === "waiting-disconnect";
      if (!rebootPhase) throw error;
      if (!disconnected && (error.code === "IO" || error.code === "DISCONNECTED")) {
        await Promise.race([disconnect, new Promise((resolve) => setTimeout(resolve, 1000))]);
      }
      if (!disconnected && error.code !== "DISCONNECTED") throw error;
    }
    controller.signal.throwIfAborted();
    clearTimeout(timer);
    if (!disconnected) {
      const abortWait = () => resolveDisconnect();
      controller.signal.addEventListener("abort", abortWait, { once: true });
      disconnectTimer = setTimeout(() => controller.abort(new DOMException("phone did not disconnect", "TimeoutError")), disconnectTimeoutMs);
      try {
        await disconnect;
        controller.signal.throwIfAborted();
      } finally {
        controller.signal.removeEventListener("abort", abortWait);
      }
    }
    report = {
      stage: "symbian-reboot-disconnected", modeReply,
      queryTransactionId: queryId, rebootTransactionId: rebootId,
      rebootRequestHex: hex(encodeSymbianReboot(rebootId)),
      rebootTransferConfirmed: sendConfirmed, deviceDisconnected: true,
      usbRequestsSent: requests, stateChangingOperations: true,
      bootRomObserved: false, flashModeVerified: false, hardwareVerified: false,
      flashVerified: false, safeResyncVerified: false,
    };
    return report;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(disconnectTimer);
    signal?.removeEventListener("abort", abort);
    usb.removeEventListener("disconnect", onDisconnect);
    try {
      const cleanup = await transport.close();
      if (report) report.hostResourcesReleasable = cleanup.hostResourcesReleasable;
    }
    catch (error) {
      if (failure) failure.closeError = error;
      else if (report?.deviceDisconnected) {
        report.cleanupError = `${error.message}${error.cause?.message ? `: ${error.cause.message}` : ""}`;
        report.hostResourcesReleasable = false;
      }
      else throw error;
    }
  }
}
