import assert from "node:assert/strict";
import test from "node:test";
import { WebUsbTransport, bulkRoutes, clearQuarantine } from "../webusb.js";

function fixture() {
  const calls = [], usb = new EventTarget();
  const alternate = { alternateSetting: 0, endpoints: [ { type: "bulk", direction: "in", endpointNumber: 1 }, { type: "bulk", direction: "out", endpointNumber: 2 }, ], };
  const config = {
    configurationValue: 1,
    interfaces: [{ interfaceNumber: 0, alternate, alternates: [alternate] }],
  };
  const device = {
    vendorId: 0x0421, productId: 0x032e, opened: false,
    configuration: config, configurations: [config],
    async open() { calls.push("open"); this.opened = true; },
    async close() { calls.push("close"); this.opened = false; },
    async claimInterface(number) { calls.push(["claim", number]); },
    async selectConfiguration(number) { calls.push(["configuration", number]); },
    async selectAlternateInterface(number, setting) { calls.push(["alternate", number, setting]); },
  };
  return { device, usb, calls, route: bulkRoutes(device)[0] };
}

test("claim failure closes the device and allows another explicit open", async () => {
  const { device, usb, calls, route } = fixture();
  const cause = new DOMException("Unable to claim interface", "NetworkError");
  device.claimInterface = async () => { throw cause; };
  const transport = new WebUsbTransport(device, { usb });
  await assert.rejects(transport.open(route), (error) => {
    assert.equal(error.code, "CLAIM");
    assert.equal(error.cause, cause);
    return true;
  });
  assert.deepEqual(calls, ["open", "close"]);
  assert.equal(device.opened, false);
  assert.equal(transport.snapshot.state, "closed");
  assert.equal(transport.snapshot.quarantined, false);
  assert.equal(transport.snapshot.hostResourcesReleasable, true);
  device.claimInterface = async () => {};
  const retry = new WebUsbTransport(device, { usb });
  await retry.open(route);
  await retry.close();
});

test("open leaves the active configuration and alternate unchanged", async () => {
  const { device, usb, calls, route } = fixture();
  const transport = new WebUsbTransport(device, { usb });
  await transport.open(route);
  assert.deepEqual(calls, ["open", ["claim", 0]]);
  await transport.close();
});

test("open selects a different alternate only when requested", async () => {
  const { device, usb, calls, route } = fixture();
  device.configuration.interfaces[0].alternate = { alternateSetting: 1 };
  const transport = new WebUsbTransport(device, { usb });
  await transport.open(route);
  assert.deepEqual(calls, ["open", ["claim", 0], ["alternate", 0, 0]]);
  await transport.close();
});

test("other setup failures are closed but remain quarantined", async () => {
  const { device, usb, route } = fixture();
  device.open = async () => { throw new DOMException("Access denied", "SecurityError"); };
  const transport = new WebUsbTransport(device, { usb });
  await assert.rejects(transport.open(route), (error) => {
    assert.equal(error.code, "IO");
    assert.match(error.message, /Access denied/i);
    assert.doesNotMatch(error.message, /Zadig/i);
    return true;
  });
  assert.equal(transport.snapshot.state, "closed");
  assert.equal(transport.snapshot.quarantined, true);
  assert.equal(clearQuarantine(device), true);
  assert.equal(transport.snapshot.quarantined, false);

  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", { value: { platform: "Darwin" }, configurable: true });
    const macTransport = new WebUsbTransport(device, { usb });
    await assert.rejects(macTransport.open(route), (error) => {
      assert.equal(error.code, "IO");
      assert.doesNotMatch(error.message, /winusb\.ps1/i);
      return true;
    });
    clearQuarantine(device);

    Object.defineProperty(globalThis, "navigator", { value: { platform: "Win32" }, configurable: true });
    const winTransport = new WebUsbTransport(device, { usb });
    await assert.rejects(winTransport.open(route), (error) => {
      assert.equal(error.code, "IO");
      assert.match(error.message, /winusb\.ps1.*WinUSB/i);
      return true;
    });
    clearQuarantine(device);
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
  }
});

test("failed cleanup is reported without hiding the claim error", async () => {
  const { device, usb, route } = fixture();
  device.claimInterface = async () => { throw new Error("Unable to claim interface"); };
  device.close = async () => { throw new Error("Unable to close device"); };
  const transport = new WebUsbTransport(device, { usb });
  await assert.rejects(transport.open(route), (error) => {
    assert.equal(error.code, "CLAIM");
    assert.equal(error.closeError.code, "CLOSE");
    return true;
  });
  assert.equal(transport.snapshot.hostResourcesReleasable, false);
});
