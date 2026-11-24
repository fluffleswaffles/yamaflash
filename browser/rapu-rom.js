import { UsbTransportError } from "./webusb.js";
import { parseRapuRomIdentity } from "./rapu-identity.js";
import { describeRapuLoaderCandidates } from "./rapu-selection.js";

const setup = (request) => Object.freeze({
  requestType: "vendor", recipient: "device", request, value: 0, index: 0,
});
const SYNC = setup(0x59);
const INFORMATION = setup(0x56);
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export class RapuRomSession {
  #transport;
  #state = "idle";

  constructor(transport) {
    this.#transport = transport;
  }

  get state() { return this.#state; }

  async identify({ signal, timeoutMs = 5000 } = {}) {
    if (this.#state !== "idle") throw new UsbTransportError("ROM session is single-use; no handshake retry", "STATE");
    signal?.throwIfAborted();
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff) throw new TypeError("invalid timeoutMs");
    const device = this.#transport.snapshot;
    if (device.vendorId !== 0x0421 || device.productId !== 0x0106) throw new UsbTransportError("initial exchange requires Nokia 0421:0106 ROM candidate, not normal mode", "ROM_DEVICE");
    this.#state = "synchronizing";
    try {
      const result = await this.#transport.withExclusiveControl(async (io) => {
        await io.controlWrite(SYNC, new Uint8Array(), { signal, timeoutMs });
        this.#state = "reading-information";
        const raw = await io.controlRead(INFORMATION, 0x300, { signal, timeoutMs });
        if (!raw.length) throw new UsbTransportError("empty ROM information reply", "ROM_REPLY");

        let identityReport = null, identityParseError = null;
        try { identityReport = parseRapuRomIdentity(raw); }
        catch (error) { identityParseError = error.message; }
        return {
          stage: "rom-information-received",
          raw, rawHex: hex(raw), bytesReceived: raw.length,
          usbRequestsSent: 2, stateChangingOperations: true,
          romResponseVerified: false, identityParsed: identityReport !== null,
          identityReport, identityParseError,
          standardLoaderCandidates: identityReport?.identityComplete ? describeRapuLoaderCandidates(identityReport.identity.asicSelectionId) : null,
          loaderSelectionVerified: false, firmwareCompatibilityVerified: false,
          flashVerified: false, safeResyncVerified: false,
        };
      });
      this.#state = "information-received";
      return result;
    } catch (error) {
      this.#state = "failed";
      throw error;
    }
  }
}
