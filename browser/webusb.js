const owners = new WeakMap();
const quarantinedDevices = new WeakSet();
const NOKIA_VID = 0x0421;

function isWindows() {
  const platform = globalThis.navigator?.userAgentData?.platform
    || globalThis.navigator?.platform
    || globalThis.navigator?.userAgent
    || "";
  return /^win|windows/i.test(platform);
}

export class UsbTransportError extends Error {
  constructor(message, code, cause) {
    super(message, { cause });
    this.name = "UsbTransportError";
    this.code = code;
  }
}

function integer(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) throw new TypeError(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function available(usb) {
  if (!usb) throw new UsbTransportError("WebUSB unavailable; use Chromium on HTTPS or localhost", "UNAVAILABLE");
  return usb;
}

export function clearQuarantine(device) {
  if (!device || owners.has(device) || device.opened) return false;
  return quarantinedDevices.delete(device);
}

export function requestNokiaDevice({ usb = globalThis.navigator?.usb, productId, productIds } = {}) {
  if (productIds !== undefined) {
    if (!Array.isArray(productIds) || !productIds.length) throw new TypeError("productIds must be a nonempty array");
    return available(usb).requestDevice({
      filters: productIds.map((id) => ({ vendorId: NOKIA_VID, productId: integer(id, 0, 65535, "productId") })),
    });
  }
  const filter = { vendorId: NOKIA_VID };
  if (productId !== undefined) filter.productId = integer(productId, 0, 65535, "productId");
  return available(usb).requestDevice({ filters: [filter] });
}

export function bulkRoutes(device) {
  const routes = [];
  for (const config of device.configurations) {
    for (const iface of config.interfaces) {
      for (const alt of iface.alternates) {
        const incoming = alt.endpoints.filter((ep) => ep.type === "bulk" && ep.direction === "in");
        const outgoing = alt.endpoints.filter((ep) => ep.type === "bulk" && ep.direction === "out");
        for (const input of incoming) for (const output of outgoing) {
          routes.push({
            configurationValue: config.configurationValue,
            interfaceNumber: iface.interfaceNumber,
            alternateSetting: alt.alternateSetting,
            inEndpoint: input.endpointNumber,
            outEndpoint: output.endpointNumber,
          });
        }
      }
    }
  }
  return routes;
}

export function interfaceRoutes(device) {
  return device.configurations.flatMap((config) => config.interfaces.flatMap((iface) =>
    iface.alternates.map((alt) => ({
      configurationValue: config.configurationValue,
      interfaceNumber: iface.interfaceNumber,
      alternateSetting: alt.alternateSetting,
    }))));
}

const routeKeys = ["configurationValue", "interfaceNumber", "alternateSetting", "inEndpoint", "outEndpoint"];

export class WebUsbTransport {
  #device;
  #usb;
  #state = "idle";
  #route;
  #timeout;
  #maxTransfer;
  #pending = 0;
  #active = new Map();
  #fault;
  #closed = false;
  #closePromise;
  #setupDone;
  #exclusive;
  #onDisconnect;

  constructor(device, { usb = globalThis.navigator?.usb, timeoutMs = 5000, maxTransferSize = 1048576 } = {}) {
    if (!device || device.vendorId !== NOKIA_VID) throw new TypeError("expected a selected Nokia USBDevice");
    this.#device = device;
    this.#usb = available(usb);
    this.#timeout = integer(timeoutMs, 1, 0x7fffffff, "timeoutMs");
    this.#maxTransfer = integer(maxTransferSize, 1, 0x7fffffff, "maxTransferSize");
    this.#onDisconnect = (event) => {
      if (event.device === device && this.#state !== "closed") {
        this.#poison(new UsbTransportError("USB device disconnected", "DISCONNECTED"));
        this.#state = "disconnected";
      }
    };
  }

  get snapshot() {
    return {
      state: this.#state, pendingOperations: this.#pending,
      vendorId: this.#device.vendorId, productId: this.#device.productId,
      quarantined: quarantinedDevices.has(this.#device),
      error: this.#fault?.message ?? null,
      hostResourcesReleasable: this.#closed && this.#pending === 0,
      wireEpochVerified: false, safeResyncVerified: false, flashVerified: false,
    };
  }

  #poison(error) {
    this.#fault ??= error;
    quarantinedDevices.add(this.#device);
    if (!["closed", "closing", "disconnected"].includes(this.#state)) this.#state = "quarantined";
    for (const reject of this.#active.values()) reject(error);
  }

  #releaseOwner() {
    if (this.#closed && this.#pending === 0 && owners.get(this.#device) === this) owners.delete(this.#device);
  }

  #operation(key, invoke, validate, { timeoutMs = this.#timeout, signal } = {}) {
    integer(timeoutMs, 1, 0x7fffffff, "timeoutMs");
    signal?.throwIfAborted();
    if (this.#active.has(key)) throw new UsbTransportError(`${key} operation already pending`, "BUSY");
    let resolveCaller, rejectCaller, timer, done = false;
    const result = new Promise((resolve, reject) => {
      resolveCaller = resolve;
      rejectCaller = reject;
    });
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) rejectCaller(error);
      else resolveCaller(value);
    };
    const abort = () => this.#poison(new UsbTransportError("USB operation aborted; native I/O may still be pending", "ABORTED", signal.reason));
    this.#active.set(key, (error) => finish(error));
    this.#pending++;
    signal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => this.#poison(new UsbTransportError("USB operation timed out; no automatic retry", "TIMEOUT")), timeoutMs);
    let native;
    try { native = Promise.resolve(invoke()); }
    catch (error) { native = Promise.reject(error); }
    const settled = () => {
      this.#pending--;
      this.#active.delete(key);
      this.#releaseOwner();
    };
    const completion = native.then((value) => {
      settled();
      if (done) return;
      try { finish(null, validate(value)); }
      catch (error) {
        finish(error);
        this.#poison(error);
      }
    }, (cause) => {
      settled();
      if (!done) {
        const error = cause instanceof UsbTransportError ? cause : new UsbTransportError(`WebUSB operation failed${cause?.message ? `: ${cause.message}` : ""}`, "IO", cause);
        finish(error);
        if (error.code !== "CLAIM") this.#poison(error);
      }
    });
    if (key === "setup") this.#setupDone = completion;
    return result;
  }

  async open(route, options) {
    if (this.#state !== "idle") throw new UsbTransportError("transport is single-use", "STATE");
    integer(options?.timeoutMs ?? this.#timeout, 1, 0x7fffffff, "timeoutMs");
    options?.signal?.throwIfAborted();
    if (quarantinedDevices.has(this.#device)) throw new UsbTransportError("device is quarantined; resynchronization is not implemented", "QUARANTINED");
    if (owners.has(this.#device) || this.#device.opened) throw new UsbTransportError("device already owned/open", "BUSY");
    const controlOnly = route && route.inEndpoint === undefined && route.outEndpoint === undefined;
    const candidates = controlOnly ? interfaceRoutes(this.#device) : bulkRoutes(this.#device);
    const selected = candidates.find((candidate) => route && routeKeys.every((key) => candidate[key] === route[key]));
    if (!selected) throw new UsbTransportError("select an explicit interface/bulk route from descriptors", "ROUTE");

    this.#route = selected;
    this.#state = "opening";
    owners.set(this.#device, this);
    this.#usb.addEventListener("disconnect", this.#onDisconnect);
    const guard = () => {
      if (this.#state !== "opening") throw new UsbTransportError("opening interrupted", "STATE");
    };
    try {
      return await this.#operation("setup", async () => {
        try { await this.#device.open(); }
        catch (cause) {
          if (isWindows() && (cause?.name === "SecurityError" || /access denied/i.test(cause?.message ?? ""))) {
            throw new UsbTransportError(
              `WebUSB operation failed: ${cause.message || "Access denied"}. On Windows, run winusb.ps1 in PowerShell as Administrator to pre-install WinUSB for both normal mode and the 3-second 0421:0106 boot mode. Nokia Connectivity Cable Drivers block WebUSB even when PC Suite or Phoenix is closed`,
              "IO", cause,
            );
          }
          throw cause;
        }
        guard();
        if (this.#device.configuration?.configurationValue !== selected.configurationValue) {
          await this.#device.selectConfiguration(selected.configurationValue);
          guard();
        }
        try { await this.#device.claimInterface(selected.interfaceNumber); }
        catch (cause) {
          throw new UsbTransportError(`Cannot claim interface ${selected.interfaceNumber}. Close other USB apps and check the interface's kernel driver; WebUSB cannot detach it`, "CLAIM", cause);
        }
        guard();
        const iface = this.#device.configuration.interfaces.find((entry) => entry.interfaceNumber === selected.interfaceNumber);
        if (iface.alternate.alternateSetting !== selected.alternateSetting) {
          await this.#device.selectAlternateInterface(selected.interfaceNumber, selected.alternateSetting);
        }
        guard();
      }, () => {
        this.#state = "open";
        return this.snapshot;
      }, options);
    } catch (error) {
      if (this.#state === "opening" && error.code !== "CLAIM") this.#poison(error);
      if (!this.#pending) {
        try { await this.close(); }
        catch (cause) { error.closeError = cause; }
      }
      throw error;
    }
  }

  #ready(exclusive = false) {
    if (this.#state !== "open") throw new UsbTransportError(`transport is ${this.#state}`, "STATE");
    if (this.#exclusive && !exclusive) throw new UsbTransportError("protocol transaction owns transport", "BUSY");
  }

  read(length, options) {
    this.#ready();
    if (this.#route.inEndpoint === undefined) throw new UsbTransportError("route has no bulk IN endpoint", "ROUTE");
    integer(length, 1, this.#maxTransfer, "length");
    return this.#operation("in", () => this.#device.transferIn(this.#route.inEndpoint, length), (result) => {
      if (result.status !== "ok" || !(result.data instanceof DataView) || result.data.byteLength > length) throw new UsbTransportError(`bulk IN failed (${result.status})`, "TRANSFER");
      // js sucks ass with this syntax
      return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength).slice();
    }, options);
  }

  write(data, options) {
    this.#ready();
    if (this.#route.outEndpoint === undefined) throw new UsbTransportError("route has no bulk OUT endpoint", "ROUTE");
    if (!(data instanceof Uint8Array)) throw new TypeError("write expects Uint8Array");
    integer(data.byteLength, 1, this.#maxTransfer, "data length");
    const copy = data.slice();
    return this.#operation("out", () => this.#device.transferOut(this.#route.outEndpoint, copy), (result) => {
      if (result.status !== "ok" || result.bytesWritten !== copy.length) throw new UsbTransportError(`bulk OUT failed or short (${result.status}, ${result.bytesWritten}/${copy.length})`, "TRANSFER");
      return { bytesWritten: result.bytesWritten, flashVerified: false };
    }, options);
  }

  #control(direction, setup, data, options) {
    this.#ready(true);
    if (!setup || !["standard", "class", "vendor"].includes(setup.requestType) || !["device", "interface", "endpoint", "other"].includes(setup.recipient)) throw new TypeError("invalid control requestType/recipient");
    const packet = {
      requestType: setup.requestType, recipient: setup.recipient,
      request: integer(setup.request, 0, 255, "request"),
      value: integer(setup.value, 0, 65535, "value"),
      index: integer(setup.index, 0, 65535, "index"),
    };
    const limit = Math.min(65535, this.#maxTransfer);
    if (direction === "in") {
      integer(data, 0, limit, "control length");
      const retries = Number.isInteger(options?.retries) ? options.retries : 0;
      const retryDelayMs = Number.isInteger(options?.retryDelayMs) ? options.retryDelayMs : 100;
      if (retries < 0 || retries > 8 || retryDelayMs < 0 || retryDelayMs > 5000) throw new TypeError("invalid control retry policy");
      const invoke = async () => {
        for (let attempt = 0; ; attempt++) {
          try { return await this.#device.controlTransferIn(packet, data); }
          catch (error) {
            if (attempt >= retries) throw error;
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          }
        }
      };
      return this.#operation("control", invoke, (result) => {
        if (result?.status !== "ok" || !(result.data instanceof DataView) || result.data.byteLength > data) throw new UsbTransportError(`control IN failed (${result?.status})`, "TRANSFER");
        return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength).slice();
      }, options);
    }
    if (!(data instanceof Uint8Array)) throw new TypeError("controlWrite expects Uint8Array");
    integer(data.length, 0, limit, "control data length");
    const copy = data.slice();
    return this.#operation("control", () => this.#device.controlTransferOut(packet, copy), (result) => {
      if (result?.status !== "ok" || result.bytesWritten !== copy.length) throw new UsbTransportError(`control OUT failed or short (${result?.status})`, "TRANSFER");
      return { bytesWritten: result.bytesWritten, flashVerified: false };
    }, options);
  }

  controlRead(setup, length, options) {
    this.#ready();
    return this.#control("in", setup, length, options);
  }

  controlWrite(setup, data = new Uint8Array(), options) {
    this.#ready();
    return this.#control("out", setup, data, options);
  }

  async withExclusiveControl(callback) {
    this.#ready();
    if (typeof callback !== "function") throw new TypeError("expected a transaction callback");
    if (this.#pending) throw new UsbTransportError("native operations still pending", "BUSY");
    const token = {};
    this.#exclusive = token;
    const guard = () => {
      if (this.#exclusive !== token) throw new UsbTransportError("transaction already ended", "STATE");
      this.#ready(true);
    };
    const io = Object.freeze({
      controlRead: (setup, length, options) => {
        guard();
        return this.#control("in", setup, length, options);
      },
      controlWrite: (setup, data = new Uint8Array(), options) => {
        guard();
        return this.#control("out", setup, data, options);
      },
    });
    try {
      const result = await callback(io);
      guard();
      if (this.#pending) throw new UsbTransportError("transaction left native I/O pending", "PENDING");
      return result;
    } catch (error) {
      this.#poison(error);
      throw error;
    } finally {
      this.#exclusive = undefined;
    }
  }

  async withExclusiveBulk(callback) {
    this.#ready();
    if (typeof callback !== "function") throw new TypeError("expected a transaction callback");
    if (this.#pending) throw new UsbTransportError("native operations still pending", "BUSY");
    const token = {};
    this.#exclusive = token;
    const guard = () => {
      if (this.#exclusive !== token) throw new UsbTransportError("transaction already ended", "STATE");
      this.#ready(true);
    };
    const io = Object.freeze({
      read: (length, options) => {
        guard();
        if (this.#route.inEndpoint === undefined) throw new UsbTransportError("route has no bulk in endpoint", "ROUTE");
        integer(length, 1, this.#maxTransfer, "length");
        return this.#operation("in", () => this.#device.transferIn(this.#route.inEndpoint, length), (result) => {
          if (result.status !== "ok" || !(result.data instanceof DataView) || result.data.byteLength > length) throw new UsbTransportError(`bulk in failed (${result.status})`, "TRANSFER");
          return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength).slice();
        }, options);
      },
      write: (data, options) => {
        guard();
        if (this.#route.outEndpoint === undefined) throw new UsbTransportError("route has no bulk out endpoint", "ROUTE");
        if (!(data instanceof Uint8Array)) throw new TypeError("write expects uint8array");
        integer(data.byteLength, 1, this.#maxTransfer, "data length");
        const copy = data.slice();
        return this.#operation("out", () => this.#device.transferOut(this.#route.outEndpoint, copy), (result) => {
          if (result.status !== "ok" || result.bytesWritten !== copy.length) throw new UsbTransportError(`bulk out failed or short (${result.status}, ${result.bytesWritten}/${copy.length})`, "TRANSFER");
          return { bytesWritten: result.bytesWritten, flashVerified: false };
        }, options);
      },
    });
    try {
      const result = await callback(io);
      guard();
      if (this.#pending) throw new UsbTransportError("transaction left native i/o pending", "PENDING");
      return result;
    } catch (error) {
      this.#poison(error);
      throw error;
    } finally {
      this.#exclusive = undefined;
    }
  }

  close({ timeoutMs = this.#timeout } = {}) {
    integer(timeoutMs, 1, 0x7fffffff, "timeoutMs");
    if (this.#closePromise) return this.#closePromise;
    this.#state = "closing";
    if (this.#pending) this.#poison(new UsbTransportError("closed with native operations pending", "CLOSED"));
    this.#usb.removeEventListener("disconnect", this.#onDisconnect);
    let timer;
    const native = Promise.resolve().then(async () => {
      await this.#setupDone;
      if (owners.get(this.#device) === this) return this.#device.close();
    }).then(() => {
      this.#closed = true;
      this.#state = "closed";
      this.#releaseOwner();
      return this.snapshot;
    }, (cause) => {
      const error = new UsbTransportError("WebUSB close failed", "CLOSE", cause);
      this.#poison(error);
      throw error;
    });
    this.#closePromise = Promise.race([native, new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new UsbTransportError("WebUSB close timed out; native close still pending", "TIMEOUT");
        this.#poison(error);
        reject(error);
      }, timeoutMs);
    })]).finally(() => clearTimeout(timer));
    return this.#closePromise;
  }
}
