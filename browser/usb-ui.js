import { requestNokiaDevice, bulkRoutes, interfaceRoutes, WebUsbTransport } from "./webusb.js";
import { RapuRomSession } from "./rapu-rom.js";
import { initPhoneUi } from "./phone-connect.js";

const element = (name) => document.querySelector(`#usb-${name}`);
const choose = element("choose"), route = element("route"), open = element("open");
const close = element("close"), read = element("read"), write = element("write");
const consent = element("consent"), status = element("status"), output = element("result");
const rom = element("rom"), romConsent = element("rom-consent");
let device, routes = [], transport, romSession;
let reading = false, writing = false, opening = false, closing = false, identifying = false;

let phoneUi;
let phoneSession = false, guardingUnload = false;

function warnBeforeUnload(event) {
  event.preventDefault();
  event.returnValue = true;
}

function refreshUnloadGuard() {
  const state = transport?.snapshot.state;
  const needed = phoneSession || opening || closing || state === "open" ||
    (state === "quarantined" && device?.opened === true);
  if (needed === guardingUnload) return;
  guardingUnload = needed;
  if (needed) window.addEventListener("beforeunload", warnBeforeUnload);
  else window.removeEventListener("beforeunload", warnBeforeUnload);
}

function refresh() {
  const state = transport?.snapshot.state;
  choose.disabled = opening || closing || (transport && state !== "closed");
  route.disabled = !routes.length || opening || (transport && state !== "closed");
  open.disabled = !routes.length || opening || closing || (transport && state !== "closed");
  close.disabled = !transport || closing || state === "closed";
  const selected = routes[Number(route.value)];
  read.disabled = state !== "open" || reading || closing || identifying || selected?.inEndpoint === undefined;
  write.disabled = state !== "open" || writing || closing || identifying || !consent.checked || selected?.outEndpoint === undefined;
  rom.disabled = state !== "open" || reading || writing || closing || identifying || !romConsent.checked || device?.productId !== 0x0106 || romSession?.state !== "idle";
  phoneUi?.refresh(Boolean(opening || closing || reading || writing || identifying || (transport && state !== "closed")));
}

function showError(error) {
  status.textContent = `${error.message}${error.cause?.message ? `: ${error.cause.message}` : ""}`;
  if (error.closeError) status.textContent += `; ${error.closeError.message}`;
  if (transport) output.textContent = JSON.stringify(transport.snapshot, null, 2);
}

choose.addEventListener("click", async () => {
  choose.disabled = true;
  try {
    // genuinely fuck me if this works
    const selected = await requestNokiaDevice();
    device = selected;
    transport = undefined;
    routes = [...bulkRoutes(device), ...interfaceRoutes(device)];
    route.replaceChildren(...routes.map((entry, index) => {
      const option = document.createElement("option");
      option.value = index;
      option.textContent = `config ${entry.configurationValue}, interface ${entry.interfaceNumber}, alt ${entry.alternateSetting}, ${
        entry.inEndpoint === undefined ? "EP0 control only" : `IN ${entry.inEndpoint}, OUT ${entry.outEndpoint}`}`;
      return option;
    }));
    consent.checked = false;
    romConsent.checked = false;
    status.textContent = `${device.productName || "Nokia"}: ${routes.length} routes. Select an interface.`;
    output.textContent = JSON.stringify({
      vendorId: device.vendorId, productId: device.productId, routes,
    }, null, 2);
  } catch (error) { showError(error); }
  finally { refresh(); }
});
open.addEventListener("click", async () => {
  opening = true;
  try {
    transport = new WebUsbTransport(device);
    refresh();
    await transport.open(routes[Number(route.value)]);
    romSession = new RapuRomSession(transport);
    status.textContent = "Interface open. No commands were sent automatically.";
    output.textContent = JSON.stringify(transport.snapshot, null, 2);
  } catch (error) { showError(error); }
  finally {
    opening = false;
    refresh();
  }
});
close.addEventListener("click", async () => {
  closing = true;
  refresh();
  try {
    const snapshot = await transport.close();
    output.textContent = JSON.stringify(snapshot, null, 2);
    status.textContent = "USB close completed. Resync and flash programming are not verified.";
  } catch (error) { showError(error); }
  finally {
    closing = false;
    refresh();
  }
});
read.addEventListener("click", async () => {
  reading = true;
  refresh();
  try {
    const bytes = await transport.read(Number(element("length").value));
    output.textContent = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(" ");
    status.textContent = `Received ${bytes.length} bytes; flash programming is not verified.`;
  } catch (error) { showError(error); }
  finally {
    reading = false;
    refresh();
  }
});
write.addEventListener("click", async () => {
  writing = true;
  refresh();
  try {
    const hex = element("hex").value.replace(/\s/g, "");
    if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) throw new Error("Enter complete hex bytes.");
    const bytes = Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
    const result = await transport.write(bytes);
    output.textContent = JSON.stringify(result, null, 2);
    status.textContent = `Sent ${result.bytesWritten} bytes; device response was not interpreted.`;
  } catch (error) { showError(error); }
  finally {
    writing = false;
    refresh();
  }
});
consent.addEventListener("change", refresh);
romConsent.addEventListener("change", refresh);
rom.addEventListener("click", async () => {
  identifying = true;
  refresh();
  try {
    status.textContent = "Synchronizing ROM and reading information…";
    const result = await romSession.identify();
    const { raw, ...report } = result;
    output.textContent = JSON.stringify(report, null, 2);
    status.textContent = `ROM replied: ${raw.length} bytes. ${
      result.identityParsed ? "Identity decoded using research format, not verified" : "Identity format not recognized"
    }; no loader was sent.`;
  } catch (error) { showError(error); }
  finally {
    identifying = false;
    refresh();
  }
});
globalThis.navigator?.usb?.addEventListener("disconnect", (event) => {
  if (event.device === device) {
    status.textContent = "USB disconnected. No automatic reconnect.";
    queueMicrotask(() => {
      refresh();
      if (transport) output.textContent = JSON.stringify(transport.snapshot, null, 2);
    });
  }
});
if (!globalThis.navigator?.usb) {
  choose.disabled = true;
  status.textContent = "WebUSB unavailable. Use Chromium on HTTPS or localhost.";
}

phoneUi = initPhoneUi((active) => {
  phoneSession = active;
  refreshUnloadGuard();
});
refresh();
