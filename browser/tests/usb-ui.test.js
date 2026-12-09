import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { romIdentity, symbianUsb, modeReply } from "./fixtures/devices.js";

test("page has the e6 selector and keeps manual diagnostics hidden", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const selector = html.match(/<select id="phone-model">([\s\S]*?)<\/select>/);
  assert.ok(selector);
  assert.deepEqual([...selector[1].matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)]
    .map((match) => [match[1], match[2]]), [["e6", "Nokia E6"], ["e5", "Nokia E5"], ["e7", "Nokia E7"]]);
  assert.match(html, /<input id="manual-mode" type="checkbox">/);
  assert.match(html, /<fieldset id="manual-controls" hidden>/);
  assert.match(html, /<input id="dead-mode" type="checkbox"> Dead mode flashing/);
  assert.match(html, /<ol id="dead-instructions" hidden>/);
  for (const id of ["phone-connect", "phone-status", "phone-result", "file", "cancel", "status", "result",
    "usb-choose", "usb-route", "usb-open", "usb-close", "usb-read", "usb-write", "usb-consent",
    "usb-rom", "usb-rom-consent", "usb-length", "usb-hex", "usb-status", "usb-result",
    "normal-instructions", "dead-instructions"]) {
    assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
  }
  assert.doesNotMatch(html, /id="watch-(?:config|interface|alt|arm|pick|authorize)"/);
  assert.match(html, /id="direct-files" type="file" webkitdirectory/);
  assert.match(html, /id="direct-confirm" type="checkbox"/);
  assert.doesNotMatch(html, /id="helper-/i);
});

test("manual controls stay hidden until checked and cannot race phone detection", async () => {
  const elements = new Map();
  const element = (selector) => {
    if (!elements.has(selector)) elements.set(selector, {
      disabled: false, hidden: selector === "#manual-controls", checked: false,
      textContent: "", value: selector === "#phone-model" ? "e6" : "", handlers: {},
      addEventListener(name, callback) { this.handlers[name] = callback; },
      replaceChildren() {},
    });
    return elements.get(selector);
  };
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const page = new EventTarget();
  const warnsBeforeUnload = () => {
    const event = new Event("beforeunload", { cancelable: true });
    Object.defineProperty(event, "returnValue", { writable: true });
    return !page.dispatchEvent(event);
  };
  let approve, filters;
  const usb = new EventTarget();
  usb.requestDevice = (options) => {
    filters = options.filters;
    return new Promise((resolve, reject) => { approve = { resolve, reject }; });
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { usb } });
  globalThis.document = { querySelector: element, createElement: () => ({}) };
  globalThis.window = page;
  try {
    await import("../usb-ui.js");
    const manual = element("#manual-controls"), toggle = element("#manual-mode");
    const connect = element("#phone-connect");
    const deadMode = element("#dead-mode");
    assert.equal(warnsBeforeUnload(), false);
    assert.equal(element("#normal-instructions").hidden, false);
    assert.equal(element("#dead-instructions").hidden, true);
    assert.equal(manual.hidden, true);
    toggle.checked = true;
    toggle.handlers.change();
    assert.equal(manual.hidden, false);
    toggle.checked = false;
    toggle.handlers.change();
    assert.equal(manual.hidden, true);
    const attempt = connect.handlers.click();
    assert.equal(warnsBeforeUnload(), true);
    assert.equal(manual.disabled, true);
    assert.equal(toggle.disabled, true);
    assert.equal(connect.disabled, true);
    assert.equal(deadMode.disabled, true);
    assert.equal(filters[0].productId, 0x032f);
    approve.reject(new DOMException("No device selected.", "NotFoundError"));
    await attempt;
    assert.equal(warnsBeforeUnload(), false);
    assert.equal(element("#phone-status").textContent, "connection cancelled");
    assert.equal(manual.disabled, false);
    assert.equal(toggle.disabled, false);
    assert.equal(connect.disabled, false);
    assert.equal(manual.hidden, true);
    deadMode.checked = true;
    deadMode.handlers.change();
    assert.equal(element("#normal-instructions").hidden, true);
    assert.equal(element("#dead-instructions").hidden, false);
    const deadAttempt = connect.handlers.click();
    assert.equal(filters[0].productId, 0x0106);
    approve.reject(new DOMException("No device selected.", "NotFoundError"));
    await deadAttempt;
    assert.equal(deadMode.disabled, false);

    deadMode.checked = false;
    deadMode.handlers.change();
    let reboots = 0;
    const config = (endpoints, interfaceName) => {
      const alt = { alternateSetting: 0, interfaceName, endpoints };
      return { configurationValue: 1, interfaces: [{ interfaceNumber: 0, alternate: alt, alternates: [alt] }] };
    };
    const device = (productId, configuration) => ({
      vendorId: 0x0421, productId, configuration, configurations: [configuration], opened: false,
      async open() { this.opened = true; },
      async close() { this.opened = false; },
      async claimInterface() {},
      async selectAlternateInterface(number, setting) {
        const iface = this.configuration.interfaces.find((entry) => entry.interfaceNumber === number);
        iface.alternate = iface.alternates.find((entry) => entry.alternateSetting === setting);
      },
    });
    const normal = device(0x032f, symbianUsb().configuration);
    const rom = device(0x0106, config([]));
    const manualChoice = element("#usb-choose").handlers.click();
    approve.resolve(rom);
    await manualChoice;
    assert.equal(warnsBeforeUnload(), false);
    const manualOpen = element("#usb-open").handlers.click();
    assert.equal(warnsBeforeUnload(), true);
    await manualOpen;
    assert.equal(warnsBeforeUnload(), true);
    await element("#usb-close").handlers.click();
    assert.equal(warnsBeforeUnload(), false);
    normal.close = async () => {
      throw new DOMException("The device was disconnected.", "NetworkError");
    };
    usb.getDevices = async () => [normal];
    normal.transferOut = async (_endpoint, data) => {
      if (data[9] === 4) {
        reboots++;
        queueMicrotask(() => {
          const event = new Event("disconnect");
          event.device = normal;
          usb.dispatchEvent(event);
        });
      }
      return { status: "ok", bytesWritten: 12 };
    };
    normal.transferIn = async () => ({
      status: "ok", data: new DataView(modeReply().buffer),
    });
    rom.controlTransferOut = async () => ({ status: "ok", bytesWritten: 0 });
    rom.controlTransferIn = async () => ({ status: "ok", data: new DataView(romIdentity().buffer) });
    const normalAttempt = connect.handlers.click();
    approve.resolve(normal);
    await new Promise(setImmediate);
    assert.equal(reboots, 0);
    assert.equal(connect.disabled, false);
    assert.equal(deadMode.disabled, true);
    assert.match(element("#phone-status").textContent, /click connect phone again to restart/);
    assert.equal(warnsBeforeUnload(), true);
    const permission = connect.handlers.click();
    assert.equal(filters[0].productId, 0x0106);
    await new Promise(setImmediate);
    assert.equal(reboots, 1);
    assert.doesNotMatch(element("#phone-status").textContent, /could not connect/);
    approve.resolve(rom);
    await permission;
    await normalAttempt;
    assert.equal(reboots, 1);
    assert.equal(element("#phone-status").textContent, "phone detected");
    assert.equal(warnsBeforeUnload(), true);
    assert.equal(JSON.parse(element("#phone-result").textContent).identityParsed, true);
    assert.equal(JSON.parse(element("#phone-result").textContent).standardLoaderCandidates.algorithmFile, "RAPUv11_XSR17_alg.fg");
    assert.match(JSON.parse(element("#phone-result").textContent).rebootReport.cleanupError, /WebUSB close failed: The device was disconnected\./);
    assert.equal(deadMode.disabled, false);
  } finally {
    if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
    else delete globalThis.navigator;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
