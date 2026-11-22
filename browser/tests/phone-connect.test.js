import assert from "node:assert/strict";
import test from "node:test";
import { connectPhone } from "../phone-connect.js";
import { romIdentity, symbianUsb, modeReply } from "./fixtures/devices.js";
import { RomWatch } from "../rom-watch.js";
import { deviceProfiles } from "../symbian-reboot.js";

function fixture({ autoAppear = true } = {}) {
  const usb = new EventTarget(), calls = [], filters = [];
  const configuration = (number, endpoints, name) => {
    const alternate = { alternateSetting: 0, interfaceName: name, endpoints };
    return { configurationValue: 1, interfaces: [{ interfaceNumber: number, alternate, alternates: [alternate] }] };
  };
  const normalConfig = symbianUsb().configuration;
  const romConfig = configuration(0, []);
  const makeDevice = (productId, config, name) => ({
    vendorId: 0x0421, productId, configurations: [config], configuration: config, opened: false,
    async open() { calls.push(`${name} open`); this.opened = true; },
    async claimInterface() { calls.push(`${name} claim`); },
    async selectAlternateInterface(number, setting) {
      const iface = this.configuration.interfaces.find((entry) => entry.interfaceNumber === number);
      iface.alternate = iface.alternates.find((entry) => entry.alternateSetting === setting);
      calls.push(`${name} alternate ${number} ${setting}`);
    },
    async close() { calls.push(`${name} close`); this.opened = false; },
  });
  const normal = makeDevice(0x032f, normalConfig, "symbian");
  const rom = makeDevice(0x0106, romConfig, "rom");
  const emit = (type, device) => {
    const event = new Event(type);
    event.device = device;
    usb.dispatchEvent(event);
  };
  usb.requestDevice = async (options) => {
    filters.push(options.filters);
    return options.filters[0].productId === 0x032f ? normal : rom;
  };
  usb.getDevices = async () => [normal];
  normal.transferOut = async (endpoint, data) => {
    assert.equal(endpoint, 8);
    calls.push(data[9] === 4 ? "reboot" : "mode query");
    if (data[9] === 4) {
      queueMicrotask(() => {
        emit("disconnect", normal);
        if (autoAppear) emit("connect", rom);
      });
    }
    return { status: "ok", bytesWritten: data.length };
  };
  normal.transferIn = async (endpoint) => {
    assert.equal(endpoint, 11);
    return {
      status: "ok", data: new DataView(modeReply().buffer),
    };
  };
  rom.controlTransferOut = async (setup) => {
    calls.push(`rom out ${setup.request}`);
    return { status: "ok", bytesWritten: 0 };
  };
  rom.controlTransferIn = async (setup) => {
    calls.push(`rom in ${setup.request}`);
    return { status: "ok", data: new DataView(romIdentity().buffer) };
  };
  return { usb, normal, rom, calls, filters, emit };
}

test("normal mode reboots symbian and captures authorized rom arrival without another click", async () => {
  const { usb, calls, filters } = fixture();
  const statuses = [];
  const result = connectPhone({
    usb, onStatus: (status) => statuses.push(status),
    onRomAccessNeeded: () => assert.fail("authorized arrival needs no second chooser"),
  });
  assert.equal(filters[0][0].productId, 0x032f);
  const report = await result;
  assert.equal(report.identityParsed, true);
  assert.equal(report.rebootReport.deviceDisconnected, true);
  assert.equal(report.flashVerified, false);
  assert.equal(calls.filter((call) => call === "reboot").length, 1);
  assert.ok(calls.indexOf("mode query") < calls.indexOf("reboot"));
  assert.ok(calls.includes("symbian alternate 15 1"));
  assert.ok(calls.includes("rom out 89"));
  assert.ok(calls.includes("rom in 86"));
  assert.equal(statuses[0], "restarting phone in flashing mode");
});

test("dead mode opens rom chooser immediately and never sends symbian commands", async () => {
  const { usb, calls, filters } = fixture();
  const result = connectPhone({ usb, deadMode: true });
  assert.equal(filters[0][0].productId, 0x0106);
  assert.equal((await result).identityParsed, true);
  assert.ok(!calls.includes("reboot"));
  assert.ok(!calls.includes("mode query"));
});

test("connection selects the product id from the supplied model profile", async () => {
  const { usb, normal, calls } = fixture();
  const profile = { ...deviceProfiles.e6, normalProductId: 0x1234 };
  normal.productId = profile.normalProductId;
  usb.requestDevice = async ({ filters }) => {
    assert.equal(filters[0].productId, profile.normalProductId);
    return normal;
  };
  const report = await connectPhone({ usb, profile });
  assert.equal(report.identityParsed, true);
  assert.equal(calls.filter((call) => call === "reboot").length, 1);
});

test("unregistered models stop before requesting usb access", async () => {
  const { usb, filters } = fixture();
  await assert.rejects(connectPhone({ usb, model: "unsupported" }), { code: "DEVICE" });
  assert.deepEqual(filters, []);
});

test("new rom permission can be supplied after reboot without repeating it", async () => {
  const { usb, calls, rom } = fixture({ autoAppear: false });
  let asked = 0;
  const report = await connectPhone({
    usb,
    onRomAccessNeeded: (watcher) => {
      asked++;
      assert.equal(watcher.accept(rom), true);
      assert.equal(watcher.accept(rom), false);
    },
  });
  assert.equal(asked, 1);
  assert.equal(report.identityParsed, true);
  assert.equal(calls.filter((call) => call === "reboot").length, 1);
});

test("prepared chooser opens before reboot and capture waits for its selection", async () => {
  const { usb, calls, rom } = fixture({ autoAppear: false });
  let ready;
  const prepared = new Promise((resolve) => { ready = resolve; });
  const result = connectPhone({
    usb,
    prepareRomAccess: (watcher) => new Promise((start) => ready({ watcher, start })),
  });
  const { watcher, start } = await prepared;
  assert.ok(!calls.includes("mode query"));
  assert.ok(!calls.includes("reboot"));
  calls.push("rom chooser open");
  const selected = usb.requestDevice({ filters: [{ vendorId: 0x0421, productId: 0x0106 }] });
  start();
  await new Promise(setImmediate);
  assert.ok(calls.indexOf("rom chooser open") < calls.indexOf("reboot"));
  assert.ok(!calls.includes("rom open"));
  assert.equal(watcher.state, "waiting");
  assert.equal(await selected, rom);
  watcher.accept(rom);
  assert.equal((await result).identityParsed, true);
  assert.equal(calls.filter((call) => call === "reboot").length, 1);
});

test("old handle close rejection after reboot does not cancel pending rom selection", async () => {
  const { usb, normal, rom, calls } = fixture({ autoAppear: false });
  normal.close = async () => {
    calls.push("symbian close rejected");
    throw new DOMException("The device was disconnected.", "NetworkError");
  };
  let ready;
  const prepared = new Promise((resolve) => { ready = resolve; });
  const result = connectPhone({
    usb,
    prepareRomAccess: (watcher) => new Promise((start) => ready({ watcher, start })),
  });
  const { watcher, start } = await prepared;
  start();
  await new Promise(setImmediate);
  assert.ok(calls.includes("symbian close rejected"));
  assert.equal(watcher.state, "waiting");
  assert.equal(watcher.accept(rom), true);
  const report = await result;
  assert.equal(report.identityParsed, true);
  assert.match(report.rebootReport.cleanupError, /WebUSB close failed: The device was disconnected\./);
  assert.equal(report.rebootReport.hostResourcesReleasable, false);
  assert.equal(report.rebootReport.safeResyncVerified, false);
  assert.equal(calls.filter((call) => call === "reboot").length, 1);
});

test("old handle close rejection cannot cancel automatic authorized rom capture", async () => {
  const { usb, normal, rom, calls } = fixture();
  normal.close = async () => { throw new DOMException("Device unavailable.", "NetworkError"); };
  let watcher;
  const report = await connectPhone({
    usb, prepareRomAccess: (value) => { watcher = value; },
  });
  assert.equal(report.identityParsed, true);
  assert.match(report.rebootReport.cleanupError, /Device unavailable\./);
  assert.equal(watcher.accept(rom), false);
  assert.equal(calls.filter((call) => call === "rom open").length, 1);
  assert.equal(calls.filter((call) => call === "reboot").length, 1);
});

test("rom close rejection remains fatal instead of being treated as old handle cleanup", async () => {
  const { usb, rom } = fixture();
  rom.close = async () => { throw new DOMException("Cannot close.", "NetworkError"); };
  await assert.rejects(connectPhone({ usb }), { code: "CLOSE" });
});

test("chooser cancellation aborts a pending mode query before reboot", async () => {
  const { usb, normal, calls } = fixture();
  let watcher, finish;
  const cancelled = new DOMException("device selection cancelled", "NotFoundError");
  normal.transferIn = () => {
    queueMicrotask(() => watcher.cancel(cancelled));
    return new Promise((resolve) => { finish = resolve; });
  };
  await assert.rejects(connectPhone({
    usb, prepareRomAccess: (value) => { watcher = value; },
  }), { name: "NotFoundError" });
  assert.ok(!calls.includes("reboot"));
  finish({ status: "ok", data: new DataView(modeReply().buffer) });
});

test("preparation timeout settles even when no second click arrives", async () => {
  const { usb, calls } = fixture();
  await assert.rejects(connectPhone({
    usb, waitTimeoutMs: 10, prepareRomAccess: () => new Promise(() => {}),
  }), { code: "WAIT_TIMEOUT" });
  assert.deepEqual(calls, []);
});

test("unsupported normal descriptor layout stops without probing other routes", async () => {
  const { usb, normal, calls } = fixture();
  normal.configuration.interfaces[14].alternate.interfaceSubclass = 2;
  await assert.rejects(connectPhone({ usb }), { code: "ROUTE" });
  assert.deepEqual(calls, []);
});

test("another connected rom phone prevents reboot", async () => {
  const { usb, normal, rom, calls } = fixture();
  usb.getDevices = async () => [normal, rom];
  await assert.rejects(connectPhone({ usb }), { code: "AMBIGUOUS" });
  assert.deepEqual(calls, []);
});

test("failed symbian query removes rom listener and never reboots", async () => {
  const { usb, normal, rom, calls, emit } = fixture();
  normal.transferIn = async () => ({ status: "stall" });
  await assert.rejects(connectPhone({ usb }), { code: "TRANSFER" });
  emit("connect", rom);
  assert.ok(!calls.includes("reboot"));
  assert.ok(!calls.includes("rom open"));
});

test("missing rom arrival times out without replay", async () => {
  const { usb, calls, rom, emit } = fixture({ autoAppear: false });
  await assert.rejects(connectPhone({ usb, waitTimeoutMs: 20 }), { code: "WAIT_TIMEOUT" });
  emit("connect", rom);
  assert.equal(calls.filter((call) => call === "reboot").length, 1);
  assert.ok(!calls.includes("rom open"));
});

test("abort while awaiting rom stops observation without resending", async () => {
  const { usb, calls, rom, emit } = fixture({ autoAppear: false });
  const controller = new AbortController();
  await assert.rejects(connectPhone({
    usb, signal: controller.signal, onRomAccessNeeded: () => controller.abort(),
  }), { name: "AbortError" });
  emit("connect", rom);
  assert.equal(calls.filter((call) => call === "reboot").length, 1);
  assert.ok(!calls.includes("rom open"));
});

test("rom watch accepts no wrong device and can wait without enumerating old devices", async () => {
  const { usb, normal, rom, calls } = fixture();
  usb.getDevices = () => assert.fail("must not enumerate old devices");
  const watcher = new RomWatch({ usb });
  const result = watcher.arm(undefined, { includeConnected: false, waitTimeoutMs: 1000 });
  assert.throws(() => watcher.accept(normal), { code: "ROM_DEVICE" });
  assert.equal(watcher.state, "waiting");
  watcher.accept(rom);
  assert.equal((await result).identityParsed, true);
  assert.ok(!calls.includes("reboot"));
});
