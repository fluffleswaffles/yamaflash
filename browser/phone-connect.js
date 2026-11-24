import { requestNokiaDevice, UsbTransportError } from "./webusb.js";
import { RomWatch } from "./rom-watch.js";
import { deviceProfiles, rebootFromSymbian, symbianRoute } from "./symbian-reboot.js";

export async function connectPhone({
  model = "e6", profile = deviceProfiles[model],
  deadMode = false, usb = globalThis.navigator?.usb, signal,
  onStatus = () => {}, onRomAccessNeeded = () => {}, waitTimeoutMs = 35000,
  prepareRomAccess,
} = {}) {
  signal?.throwIfAborted();
  if (!profile) throw new UsbTransportError("unsupported phone model", "DEVICE");
  if (!Number.isInteger(waitTimeoutMs) || waitTimeoutMs < 1 || waitTimeoutMs > 0x7fffffff) throw new TypeError("invalid rom wait timeout");
  const selected = requestNokiaDevice({ usb, productId: deadMode ? profile.romProductId : profile.normalProductId });
  const device = await selected;
  signal?.throwIfAborted();
  if (deadMode) {
    onStatus("reading phone information");
    return new RomWatch({ usb }).arm(undefined, { device, signal });
  }

  const route = symbianRoute(device, profile);
  const existing = await usb.getDevices();
  if (existing.some((entry) => entry.vendorId === 0x0421 && entry.productId === 0x0106)) {
    throw new UsbTransportError("disconnect other phones in flashing mode first", "AMBIGUOUS");
  }
  signal?.throwIfAborted();
  const watcher = new RomWatch({ usb });
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const captured = watcher.arm(undefined, {
    signal: controller.signal, waitTimeoutMs, includeConnected: false,
  });
  captured.catch((error) => controller.abort(error));
  try {
    if (prepareRomAccess) {
      await Promise.race([Promise.resolve(prepareRomAccess(watcher)), captured]);
      controller.signal.throwIfAborted();
      if (watcher.state !== "waiting") throw new UsbTransportError("phone selected before reboot started", "STATE");
    }
    onStatus("restarting phone in flashing mode");
    const rebootReport = await rebootFromSymbian(device, route, { usb, signal: controller.signal, profile });
    if (watcher.state === "waiting" && !prepareRomAccess) {
      onStatus("waiting for phone, click connect phone again if access is needed");
      onRomAccessNeeded(watcher);
    }
    const report = await captured;
    return { ...report, rebootReport };
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    watcher.cancel();
    await captured.catch(() => {});
  }
}

export function initPhoneUi(onSessionChange) {
  const connect = document.querySelector("#phone-connect");
  const status = document.querySelector("#phone-status");
  const output = document.querySelector("#phone-result");
  const manualToggle = document.querySelector("#manual-mode");
  const manual = document.querySelector("#manual-controls");
  const deadMode = document.querySelector("#dead-mode");
  const model = document.querySelector("#phone-model");
  const normalInstructions = document.querySelector("#normal-instructions");
  const deadInstructions = document.querySelector("#dead-instructions");
  let connecting = false, choosingRom = false, manualBusy = false, pendingRom, hasReport = false;

  function refresh(busy = manualBusy) {
    manualBusy = busy;
    const active = connecting || choosingRom;
    connect.disabled = !globalThis.navigator?.usb || manualBusy || choosingRom ||
      (connecting && pendingRom?.watcher.state !== "waiting");
    manual.disabled = active;
    manualToggle.disabled = active || manualBusy;
    deadMode.disabled = active || manualBusy;
    model.disabled = active || manualBusy;
    onSessionChange(active || hasReport);
  }

  function refreshInstructions() {
    normalInstructions.hidden = deadMode.checked;
    deadInstructions.hidden = !deadMode.checked;
  }
  deadMode.addEventListener("change", refreshInstructions);
  manualToggle.addEventListener("change", () => { manual.hidden = !manualToggle.checked; });
  refreshInstructions();

  connect.addEventListener("click", async () => {
    if (pendingRom) {
      if (pendingRom.watcher.state !== "waiting" || choosingRom) return;
      choosingRom = true;
      refresh();
      const { watcher, startReboot } = pendingRom;
      try {
        const selected = requestNokiaDevice({ productId: deviceProfiles[model.value].romProductId });
        startReboot();
        watcher.accept(await selected);
      } catch (error) {
        watcher.cancel(error);
      } finally {
        choosingRom = false;
        refresh();
      }
      return;
    }
    connecting = true;
    hasReport = false;
    refresh();
    output.textContent = "";
    status.textContent = deadMode.checked ? "select the phone in the browser within 3 seconds of inserting the battery" : "select the connected phone in the browser";
    try {
      const { raw, ...report } = await connectPhone({
        model: model.value,
        deadMode: deadMode.checked,
        onStatus: (message) => { status.textContent = message; },
        prepareRomAccess: (watcher) => new Promise((startReboot) => {
          pendingRom = { watcher, startReboot };
          status.textContent = "click connect phone again to restart, then select the restarted phone";
          refresh();
        }),
      });
      output.textContent = JSON.stringify(report, null, 2);
      hasReport = true;
      status.textContent = report.identityParsed ? "phone detected" : "could not read phone information";
    } catch (error) {
      if (error.name === "NotFoundError") status.textContent = "connection cancelled";
      else {
        status.textContent = "could not connect to the phone";
        output.textContent = `${error.message}${error.cause?.message ? `: ${error.cause.message}` : ""}${error.closeError ? `, cleanup: ${error.closeError.message}` : ""}`;
      }
    } finally {
      connecting = false;
      pendingRom = undefined;
      refresh();
    }
  });
  if (!globalThis.navigator?.usb) status.textContent = "open this page in chromium to connect your phone";
  refresh();
  return { refresh };
}
