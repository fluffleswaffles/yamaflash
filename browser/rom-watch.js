import { WebUsbTransport, UsbTransportError, interfaceRoutes } from "./webusb.js";
import { RapuRomSession } from "./rapu-rom.js";

export function romRoute(device) {
  const routes = interfaceRoutes(device);
  const active = routes.filter((route) => {
    if (device.configuration?.configurationValue !== route.configurationValue) return false;
    const iface = device.configuration.interfaces.find((entry) => entry.interfaceNumber === route.interfaceNumber);
    return iface?.alternate?.alternateSetting === route.alternateSetting;
  });
  const candidates = active.length ? active : routes;
  if (candidates.length !== 1) throw new UsbTransportError("cannot determine phone connection settings", "ROUTE");
  return candidates[0];
}

export class RomWatch {
  #usb;
  #state = "idle";
  #listener;
  #controller = new AbortController();
  #resolve;
  #reject;
  #waitTimer;
  #signal;
  #onAbort;

  constructor({ usb = globalThis.navigator?.usb } = {}) {
    if (!usb) throw new UsbTransportError("webusb unavailable", "UNAVAILABLE");
    this.#usb = usb;
  }

  get state() { return this.#state; }

  arm(route, { budgetMs = 3000, device, signal, waitTimeoutMs, includeConnected = true, listenForArrival = true } = {}) {
    if (this.#state !== "idle") throw new UsbTransportError("watch is single-use, no automatic retry", "STATE");
    for (const [key, name] of route === undefined ? [] : [
      ["configurationValue", "configuration value"],
      ["interfaceNumber", "interface number"],
      ["alternateSetting", "alternate setting"],
    ]) {
      if (!Number.isInteger(route?.[key]) || route[key] < (key === "configurationValue" ? 1 : 0) || route[key] > 255) throw new TypeError(`invalid ${name}`);
    }
    if (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > 3000) throw new TypeError("budget must be between 1 and 3000 ms");
    if (waitTimeoutMs !== undefined && (!Number.isInteger(waitTimeoutMs) || waitTimeoutMs < 1 || waitTimeoutMs > 0x7fffffff)) throw new TypeError("invalid rom wait timeout");
    signal?.throwIfAborted();
    if (device && (device.vendorId !== 0x0421 || device.productId !== 0x0106)) throw new UsbTransportError("phone is not in flashing mode", "ROM_DEVICE");
    const selected = route === undefined ? undefined : {
      configurationValue: route.configurationValue,
      interfaceNumber: route.interfaceNumber,
      alternateSetting: route.alternateSetting,
    };
    this.#state = "waiting";
    const result = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    this.#listener = ({ device }) => {
      if (this.#state !== "waiting" || device.vendorId !== 0x0421 || device.productId !== 0x0106) return;
      this.#state = "running";
      this.#stopWaiting();
      this.#run(device, selected, budgetMs).then(this.#resolve, this.#reject);
    };
    if (listenForArrival) this.#usb.addEventListener("connect", this.#listener);
    this.#signal = signal;
    this.#onAbort = () => this.cancel(signal.reason);
    signal?.addEventListener("abort", this.#onAbort, { once: true });
    if (waitTimeoutMs !== undefined) {
      this.#waitTimer = setTimeout(() => this.cancel(new UsbTransportError("phone did not appear in flashing mode", "WAIT_TIMEOUT")), waitTimeoutMs);
    }
    if (device) {
      this.#listener({ device });
      return result;
    }
    if (!includeConnected) return result;
    Promise.resolve().then(() => this.#usb.getDevices()).then((devices) => {
      if (this.#state !== "waiting") return;
      const candidates = devices.filter((device) => device.vendorId === 0x0421 && device.productId === 0x0106);
      if (candidates.length > 1) throw new UsbTransportError("multiple rom devices, connect only one phone", "AMBIGUOUS");
      if (candidates.length) this.#listener({ device: candidates[0] });
    }).catch((error) => {
      if (this.#state !== "waiting") return;
      this.#state = "failed";
      this.#stopWaiting();
      this.#signal?.removeEventListener("abort", this.#onAbort);
      this.#reject(error);
    });
    return result;
  }

  #stopWaiting() {
    this.#usb.removeEventListener("connect", this.#listener);
    clearTimeout(this.#waitTimer);
  }

  accept(device) {
    if (!device || device.vendorId !== 0x0421 || device.productId !== 0x0106) throw new UsbTransportError("phone is not in flashing mode", "ROM_DEVICE");
    if (this.#state !== "waiting") return false;
    this.#listener({ device });
    return true;
  }

  cancel(reason = new DOMException("rom watch cancelled", "AbortError")) {
    if (this.#state === "waiting") {
      this.#state = "cancelled";
      this.#stopWaiting();
      this.#signal?.removeEventListener("abort", this.#onAbort);
      this.#reject(reason);
    }
    if (this.#state === "running") this.#controller.abort(reason);
  }

  async #run(device, route, budgetMs) {
    const started = performance.now();
    let transport, timer, failure;
    try {
      route ??= romRoute(device);
      if (!interfaceRoutes(device).some((entry) => Object.keys(route).every((key) => entry[key] === route[key]))) {
        throw new UsbTransportError("prepared interface route is absent, no fallback", "ROUTE");
      }
      timer = setTimeout(() => this.#controller.abort(new DOMException("rom attempt budget exceeded", "TimeoutError")), budgetMs);
      transport = new WebUsbTransport(device, { usb: this.#usb, timeoutMs: budgetMs });
      const options = { signal: this.#controller.signal, timeoutMs: budgetMs };
      await transport.open(route, options);
      const report = await new RapuRomSession(transport).identify(options);
      this.#controller.signal.throwIfAborted();
      this.#state = "completed";
      return {
        ...report, elapsedMs: performance.now() - started, budgetMs,
        timingBasis: "from device detection to rom reply",
      };
    } catch (error) {
      failure = error;
      this.#state = "failed";
      throw error;
    } finally {
      clearTimeout(timer);
      this.#signal?.removeEventListener("abort", this.#onAbort);
      if (transport) {
        try { await transport.close(); }
        catch (error) {
          if (failure) failure.closeError = error;
          else { this.#state = "failed"; throw error; }
        }
      }
    }
  }
}
