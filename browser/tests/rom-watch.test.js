import assert from "node:assert/strict";
import test from "node:test";
import { RomWatch, romRoute } from "../rom-watch.js";

const route = { configurationValue: 1, interfaceNumber: 0, alternateSetting: 0 };
function fixture() {
  const usb = new EventTarget(), calls = [];
  usb.getDevices = async () => [];
  const alternate = { alternateSetting: 0, endpoints: [] };
  const config = { configurationValue: 1, interfaces: [{ interfaceNumber: 0, alternate, alternates: [alternate] }] };
  const device = {
    vendorId: 0x0421, productId: 0x0106, opened: false,
    configuration: config, configurations: [config],
    async open() { calls.push("open"); this.opened = true; },
    async claimInterface() { calls.push("claim"); },
    async close() { calls.push("close"); this.opened = false; },
    async controlTransferOut(setup, data) {
      calls.push(["out", setup.request]);
      return { status: "ok", bytesWritten: data.length };
    },
    async controlTransferIn(setup) {
      calls.push(["in", setup.request]);
      return { status: "ok", data: new DataView(Uint8Array.of(1, 0).buffer) };
    },
  };
  const connect = (selected = device) => {
    const event = new Event("connect");
    event.device = selected;
    usb.dispatchEvent(event);
  };
  return { usb, device, calls, connect, watch: new RomWatch({ usb }) };
}

test("arm before appearance, ignore normal mode, capture once, close without loaders", async () => {
  const { watch, connect, device, calls } = fixture();
  const result = watch.arm(route);
  connect({ ...device, productId: 0x032f });
  assert.equal(watch.state, "waiting");
  assert.deepEqual(calls, []);
  connect();
  connect();
  const report = await result;
  assert.equal(watch.state, "completed");
  assert.deepEqual(calls, ["open", "claim", ["out", 0x59], ["in", 0x56], "close"]);
  assert.equal(report.flashVerified, false);
  assert.equal(report.romResponseVerified, false);
  assert.equal(report.usbRequestsSent, 2);
  assert.ok(report.elapsedMs >= 0);
  assert.throws(() => watch.arm(route), { code: "STATE" });
});

test("enumeration/connect race cannot start two attempts, route is snapshotted", async () => {
  const { watch, usb, device, connect, calls } = fixture();
  usb.getDevices = async () => [device];
  const input = { ...route };
  const result = watch.arm(input);
  input.interfaceNumber = 9;
  connect();
  await result;
  assert.equal(calls.filter((call) => call === "open").length, 1);
});

test("already authorized device starts without another chooser", async () => {
  const { watch, usb, device } = fixture();
  usb.getDevices = async () => [device];
  await watch.arm(route);
  assert.equal(watch.state, "completed");
});

test("cancellation while waiting removes listener and prevents later capture", async () => {
  const { watch, connect, calls } = fixture();
  const result = watch.arm(route);
  watch.cancel();
  await assert.rejects(result, { name: "AbortError" });
  connect();
  assert.deepEqual(calls, []);
  assert.equal(watch.state, "cancelled");
});

test("missing route fails without opening or falling back", async () => {
  const { watch, connect, calls } = fixture();
  const result = watch.arm({ ...route, interfaceNumber: 2 });
  connect();
  await assert.rejects(result, { code: "ROUTE" });
  assert.deepEqual(calls, []);
});

test("ambiguous enumeration and permission errors fail closed", async () => {
  for (const ambiguous of [true, false]) {
    const { watch, usb, device, connect, calls } = fixture();
    usb.getDevices = async () => {
      if (ambiguous) return [device, { ...device }];
      throw new Error("permission unavailable");
    };
    await assert.rejects(watch.arm(route));
    connect();
    assert.equal(watch.state, "failed");
    assert.deepEqual(calls, []);
  }
});

test("shared budget aborts pending native i/o, never retries late replies", async () => {
  const { watch, device, connect, calls } = fixture();
  let finish;
  device.controlTransferIn = () => new Promise((resolve) => { finish = resolve; });
  const result = watch.arm(route, { budgetMs: 20 });
  connect();
  await assert.rejects(result, { code: "ABORTED" });
  assert.equal(watch.state, "failed");
  finish({ status: "ok", data: new DataView(Uint8Array.of(1, 0).buffer) });
  connect();
  assert.deepEqual(calls, ["open", "claim", ["out", 0x59], "close"]);
});

test("invalid preparation leaves watch idle", () => {
  const { watch } = fixture();
  assert.throws(() => watch.arm({ ...route, interfaceNumber: -1 }), TypeError);
  assert.throws(() => watch.arm(route, { budgetMs: 3600 }), TypeError);
  assert.equal(watch.state, "idle");
});

test("selected phone starts immediately with automatic route and no enumeration", async () => {
  const { watch, device, usb, calls } = fixture();
  usb.getDevices = async () => { throw new Error("must not enumerate again"); };
  assert.deepEqual(romRoute(device), route);
  const report = await watch.arm(undefined, { device });
  assert.equal(report.bytesReceived, 2);
  assert.deepEqual(calls, ["open", "claim", ["out", 0x59], ["in", 0x56], "close"]);
});

test("automatic route uses active alternate but refuses multiple interfaces", () => {
  const { device } = fixture();
  const iface = device.configuration.interfaces[0];
  iface.alternates.push({ alternateSetting: 1, endpoints: [] });
  assert.deepEqual(romRoute(device), route);
  device.configuration.interfaces.push({ ...iface, interfaceNumber: 1 });
  assert.throws(() => romRoute(device), { code: "ROUTE" });
});

test("wrong phone mode is rejected before arming", () => {
  const { watch, device } = fixture();
  assert.throws(() => watch.arm(undefined, { device: { ...device, productId: 0x032f } }), { code: "ROM_DEVICE" });
  assert.equal(watch.state, "idle");
});

test("i/o failure stops after first command and cleans up", async () => {
  const { watch, device, connect, calls } = fixture();
  device.controlTransferOut = async () => {
    calls.push("stall");
    return { status: "stall" };
  };
  const result = watch.arm(route);
  connect();
  await assert.rejects(result, { code: "TRANSFER" });
  connect();
  assert.deepEqual(calls, ["open", "claim", "stall", "close"]);
});
