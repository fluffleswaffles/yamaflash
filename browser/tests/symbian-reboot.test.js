import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeSymbianModeQuery, encodeSymbianReboot, decodeSymbianModeReply, rebootFromSymbian,
  symbianRoute, phonetRoute, isBootProductId, deviceProfiles,
} from "../symbian-reboot.js";
import { IsiSession } from "../isi.js";
import { WebUsbTransport } from "../webusb.js";
import { captures, symbianUsb, modeReply } from "./fixtures/devices.js";

const unhex = (value) => Uint8Array.from(Buffer.from(value, "hex"));
const hex = (value) => Buffer.from(value).toString("hex");
const route = { configurationValue: 1, interfaceNumber: 5, alternateSetting: 0, inEndpoint: 2, outEndpoint: 1 };
const reply = (id = 1, state = 7) => {
  const raw = modeReply();
  raw[8] = id;
  raw[11] = state;
  return raw;
};

function fixture() {
  const usb = new EventTarget(), calls = [], writes = [];
  const alternate = {
    alternateSetting: 0,
    endpoints: [{ type: "bulk", direction: "in", endpointNumber: 2 }, { type: "bulk", direction: "out", endpointNumber: 1 }],
  };
  const config = { configurationValue: 1, interfaces: [{ interfaceNumber: 5, alternate, alternates: [alternate] }] };
  const device = {
    vendorId: 0x0421, productId: 0x032f, opened: false, configuration: config, configurations: [config],
    async open() { calls.push("open"); this.opened = true; },
    async claimInterface(number) { calls.push(["claim", number]); },
    async close() { calls.push("close"); this.opened = false; },
    async transferOut(endpoint, data) {
      calls.push(["out", endpoint]);
      writes.push(data.slice());
      if (data[9] === 4) queueMicrotask(disconnect);
      return { status: "ok", bytesWritten: data.length };
    },
    async transferIn(endpoint, length) {
      calls.push(["in", endpoint, length]);
      return { status: "ok", data: new DataView(reply(writes[0][8]).buffer) };
    },
  };
  const disconnect = (target = device) => {
    const event = new Event("disconnect");
    event.device = target;
    usb.dispatchEvent(event);
  };
  return { usb, device, calls, writes, disconnect };
}

test("request vectors match recovered best templates and never alias", () => {
  assert.equal(hex(encodeSymbianReboot(9)), "1b00106f0006001409040000");
  assert.equal(hex(encodeSymbianModeQuery(8)), "1b00106f0006001708000000");
  for (let id = 0; id < 256; id++) {
    assert.equal(encodeSymbianReboot(id)[8], id);
    assert.equal(encodeSymbianModeQuery(id)[8], id);
  }
  const first = encodeSymbianReboot(9);
  first.fill(0);
  assert.equal(hex(encodeSymbianReboot(9)), "1b00106f0006001409040000");
  for (const invalid of [-1, 256, true, "1", NaN, 1.5]) {
    assert.throws(() => encodeSymbianReboot(invalid), TypeError);
    assert.throws(() => encodeSymbianModeQuery(invalid), TypeError);
  }
});

test("captured e6 cdc union maps to bulk 8b/08 without interface names", () => {
  const device = symbianUsb();
  assert.equal(captures.e6.usbHex.length / 2, 566);
  assert.equal(device.configuration.interfaces.length, 18);
  assert.ok(captures.e6.usbHex.includes("0524060e0f"));
  assert.deepEqual(symbianRoute(device), {
    configurationValue: 1, interfaceNumber: 15, alternateSetting: 1, inEndpoint: 11, outEndpoint: 8,
  });
  for (const iface of device.configuration.interfaces) {
    for (const alt of iface.alternates) alt.interfaceName = "not phonet";
  }
  assert.equal(symbianRoute(device).interfaceNumber, 15);
});

test("phonet names cannot replace the captured e6 class and endpoint layout", () => {
  for (const mutate of [
    (d) => { d.configuration.interfaces[14].alternates[0].interfaceSubclass = 2; },
    (d) => { d.configuration.interfaces[15].alternates[1].interfaceClass = 6; },
    (d) => { d.configuration.interfaces[15].alternates[1].endpoints[0].endpointNumber = 12; },
    (d) => { d.configuration.interfaces[15].alternates[1].endpoints[1].packetSize = 64; },
    (d) => { d.configuration.interfaces[15].alternates.pop(); },
  ]) {
    const device = symbianUsb();
    for (const iface of device.configuration.interfaces) {
      for (const alt of iface.alternates) alt.interfaceName = "Nokia USB Phonet";
    }
    mutate(device);
    assert.throws(() => symbianRoute(device), { code: "ROUTE" });
  }
  assert.throws(() => symbianRoute(fixture().device), { code: "ROUTE" });
});

test("route selection uses model data rather than fixed interface and endpoint numbers", () => {
  const device = symbianUsb();
  const profile = {
    ...deviceProfiles.e6, normalProductId: 0x1234,
    route: {
      configurationValue: 3, controlInterfaceNumber: 20, interfaceNumber: 21,
      alternateSetting: 2, inEndpoint: 10, outEndpoint: 7, packetSize: 64,
    },
  };
  device.productId = profile.normalProductId;
  device.configuration.configurationValue = 3;
  device.configuration.interfaces[14].interfaceNumber = 20;
  const data = device.configuration.interfaces[15];
  data.interfaceNumber = 21;
  data.alternates[1].alternateSetting = 2;
  for (const endpoint of data.alternates[1].endpoints) {
    endpoint.endpointNumber = endpoint.direction === "in" ? 10 : 7;
    endpoint.packetSize = 64;
  }
  assert.deepEqual(symbianRoute(device, profile), {
    configurationValue: 3, interfaceNumber: 21, alternateSetting: 2, inEndpoint: 10, outEndpoint: 7,
  });
  assert.throws(() => symbianRoute(device), { code: "DEVICE" });
});

test("the same reboot implementation accepts another supplied device profile", async () => {
  const { usb, device, writes } = fixture();
  const profile = { ...deviceProfiles.e6, normalProductId: 0x1234, modeReplyId: 0x21, symbianState: 9 };
  device.productId = profile.normalProductId;
  device.transferIn = async () => {
    const raw = reply(1, profile.symbianState);
    raw[9] = profile.modeReplyId;
    return { status: "ok", data: new DataView(raw.buffer) };
  };
  const report = await rebootFromSymbian(device, route, { usb, profile });
  assert.equal(report.modeReply.state, 9);
  assert.equal(report.modeReply.messageId, 0x21);
  assert.equal(writes.length, 2);
});

test("mode decoder matches route, transaction and length without inventing byte 10 semantics", () => {
  const data = reply();
  const decoded = decodeSymbianModeReply(data, 1);
  assert.equal(decoded.state, 7);
  assert.equal(decoded.messageId, 0x20);
  assert.equal(decoded.senderObject, 0x28);
  assert.equal(decoded.replyGrammarVerified, false);
  data.fill(0);
  assert.equal(decoded.rawHex, hex(reply()));
  const opaque = reply();
  opaque[10] = 0x55;
  assert.equal(decodeSymbianModeReply(opaque, 1).opaqueByte, 0x55);
  for (const offset of [0, 1, 2, 3, 4, 5, 6, 8, 9]) {
    const corrupt = reply();
    corrupt[offset] ^= 1;
    assert.throws(() => decodeSymbianModeReply(corrupt, 1), { code: "MODE_REPLY" });
  }
  const error = reply();
  error[9] = 0xf0;
  assert.throws(() => decodeSymbianModeReply(error, 1), { code: "MODE_REPLY" });
  for (let size = 0; size < 12; size++) assert.throws(() => decodeSymbianModeReply(reply().slice(0, size), 1));
  assert.throws(() => decodeSymbianModeReply(new Uint8Array(13), 1));
  const backing = new Uint8Array(20);
  backing.set(reply(), 5);
  assert.equal(decodeSymbianModeReply(backing.subarray(5, 17), 1).state, 7);
});

test("captured e6 reply matches query without requiring sender object zero", () => {
  assert.equal(hex(encodeSymbianModeQuery(1)), captures.e6.modeQueryHex);
  const decoded = decodeSymbianModeReply(modeReply(), 1);
  assert.equal(decoded.rawHex, captures.e6.modeReplyHex);
  assert.equal(decoded.state, 7);
  assert.equal(decoded.senderObject, 0x28);
  for (const object of [0, 0x28, 0xff]) {
    const raw = modeReply();
    raw[7] = object;
    assert.equal(decodeSymbianModeReply(raw, 1).senderObject, object);
  }
});

test("rejected mode reply includes exact query and received bytes", () => {
  const raw = reply(2);
  assert.throws(() => decodeSymbianModeReply(raw, 1), (error) => {
    assert.equal(error.code, "MODE_REPLY");
    assert.match(error.message, /query: 1b00106f0006001701000000/);
    assert.ok(error.message.includes(`reply: ${hex(raw)}`));
    assert.doesNotMatch(error.message, /[A-Z.;—]/);
    return true;
  });
});

test("oversized input is retained in diagnostics and still cannot trigger reboot", async () => {
  const { usb, device, writes } = fixture();
  const data = Uint8Array.from([...reply(), 0xde, 0xad]);
  device.transferIn = async () => ({ status: "ok", data: new DataView(data.buffer) });
  await assert.rejects(rebootFromSymbian(device, route, { usb }), (error) => {
    assert.ok(error.message.includes(`reply: ${hex(data)}`));
    return true;
  });
  assert.equal(writes.length, 1);
});

test("queries before reboot, sends once and reports disconnection without claiming flash mode", async () => {
  const { usb, device, writes, calls } = fixture();
  const report = await rebootFromSymbian(device, route, { usb });
  assert.deepEqual(writes.map(hex), ["1b00106f0006001701000000", "1b00106f0006001402040000"]);
  assert.equal(report.stage, "symbian-reboot-disconnected");
  assert.equal(report.deviceDisconnected, true);
  for (const flag of ["flashModeVerified", "bootRomObserved", "flashVerified", "hardwareVerified", "safeResyncVerified"]) {
    assert.equal(report[flag], false);
  }
  assert.equal(report.usbRequestsSent, 3);
  assert.equal(calls.at(-1), "close");
});

test("fragmented mode reply is assembled and transaction ids wrap at a byte", async () => {
  const { usb, device, writes } = fixture();
  let index = 0;
  device.transferIn = async () => {
    const chunk = reply(255).slice(index, ++index);
    return { status: "ok", data: new DataView(chunk.buffer) };
  };
  const report = await rebootFromSymbian(device, route, { usb, initialTransactionId: 254 });
  assert.equal(writes[0][8], 255);
  assert.equal(writes[1][8], 0);
  assert.equal(report.usbRequestsSent, 14);
});

test("wrong state or corrupt query replies never send reboot", async () => {
  for (const raw of [reply(1, 9), reply(2), new Uint8Array(), new Uint8Array(13), unhex("1b10006f0007170001010007")]) {
    const { usb, device, writes } = fixture();
    device.transferIn = async () => ({ status: "ok", data: new DataView(raw.buffer) });
    await assert.rejects(rebootFromSymbian(device, route, { usb }));
    assert.equal(writes.length, 1);
  }
});

test("failed or short query/reboot writes stop without replay", async () => {
  for (const command of [0, 4]) for (const status of ["stall", "ok"]) {
    const { usb, device, writes } = fixture();
    device.transferOut = async (_endpoint, data) => {
      writes.push(data.slice());
      return { status: data[9] === command ? status : "ok", bytesWritten: data[9] === command ? 11 : 12 };
    };
    await assert.rejects(rebootFromSymbian(device, route, { usb }), { code: "TRANSFER" });
    assert.equal(writes.length, command === 0 ? 1 : 2);
  }
});

test("disconnect during query is an error, not a successful reboot", async () => {
  const { usb, device, writes, disconnect } = fixture();
  device.transferIn = async () => {
    disconnect();
    return { status: "ok", data: new DataView(reply().buffer) };
  };
  await assert.rejects(rebootFromSymbian(device, route, { usb }), { code: "DISCONNECTED" });
  assert.equal(writes.length, 1);
});

test("query failure remains fatal when cleanup also rejects", async () => {
  const { usb, device, writes } = fixture();
  device.transferIn = async () => ({ status: "stall" });
  device.close = async () => { throw new DOMException("Close unavailable.", "NetworkError"); };
  await assert.rejects(rebootFromSymbian(device, route, { usb }), (error) => {
    assert.equal(error.code, "TRANSFER");
    assert.equal(error.closeError.code, "CLOSE");
    return true;
  });
  assert.equal(writes.length, 1);
});

test("successful transfer can precede disconnect and another device cannot complete the wait", async () => {
  const { usb, device, writes, disconnect } = fixture();
  device.transferOut = async (_endpoint, data) => {
    writes.push(data.slice());
    if (data[9] === 4) setImmediate(() => {
      disconnect({ ...device });
      setImmediate(disconnect);
    });
    return { status: "ok", bytesWritten: 12 };
  };
  const report = await rebootFromSymbian(device, route, { usb });
  assert.equal(report.rebootTransferConfirmed, true);
  assert.equal(report.deviceDisconnected, true);
});

test("disconnect before native reboot write settles retains uncertain delivery and blocks reuse", async () => {
  const { usb, device, writes, disconnect } = fixture();
  let finish;
  device.transferOut = (_endpoint, data) => {
    writes.push(data.slice());
    if (data[9] === 0) return Promise.resolve({ status: "ok", bytesWritten: 12 });
    queueMicrotask(disconnect);
    return new Promise((resolve) => { finish = resolve; });
  };
  const report = await rebootFromSymbian(device, route, { usb });
  assert.equal(report.rebootTransferConfirmed, false);
  assert.equal(writes.length, 2);
  finish({ status: "ok", bytesWritten: 12 });
  await assert.rejects(rebootFromSymbian(device, route, { usb }), { code: "QUARANTINED" });
  assert.equal(writes.length, 2);
});

test("native IO failure after the reboot write is accepted when the phone disconnects", async () => {
  const { usb, device, writes, disconnect } = fixture();
  device.transferOut = async (_endpoint, data) => {
    writes.push(data.slice());
    if (data[9] === 0) return { status: "ok", bytesWritten: 12 };
    queueMicrotask(() => disconnect());
    throw new DOMException("device disconnected during transfer", "NetworkError");
  };
  const report = await rebootFromSymbian(device, route, { usb });
  assert.equal(report.rebootTransferConfirmed, false);
  assert.equal(report.deviceDisconnected, true);
  assert.equal(writes.length, 2);
});

test("timeout waiting for disconnect does not cause a second reboot write", async () => {
  const { usb, device, writes } = fixture();
  device.transferOut = async (_endpoint, data) => {
    writes.push(data.slice());
    return { status: "ok", bytesWritten: 12 };
  };
  await assert.rejects(rebootFromSymbian(device, route, { usb, disconnectTimeoutMs: 10 }), { name: "TimeoutError" });
  assert.equal(writes.length, 2);
});

test("shared exchange budget and external cancellation stop pending query", async () => {
  for (const external of [false, true]) {
    const { usb, device, writes } = fixture();
    const controller = new AbortController();
    let finish;
    device.transferIn = () => {
      if (external) queueMicrotask(() => controller.abort());
      return new Promise((resolve) => { finish = resolve; });
    };
    await assert.rejects(rebootFromSymbian(device, route, { usb, signal: controller.signal, timeoutMs: external ? 500 : 10 }), { code: "ABORTED" });
    finish({ status: "ok", data: new DataView(reply().buffer) });
    assert.equal(writes.length, 1);
  }
});

test("abort during disconnect wait and pre-aborted calls cannot replay", async () => {
  const { usb, device, writes } = fixture();
  const controller = new AbortController();
  device.transferOut = async (_endpoint, data) => {
    writes.push(data.slice());
    if (data[9] === 4) setImmediate(() => controller.abort());
    return { status: "ok", bytesWritten: 12 };
  };
  await assert.rejects(rebootFromSymbian(device, route, { usb, signal: controller.signal }), { name: "AbortError" });
  assert.equal(writes.length, 2);
  await assert.rejects(rebootFromSymbian(device, route, { usb, signal: controller.signal }), { name: "AbortError" });
  assert.equal(writes.length, 2);
});

test("invalid device, control route and timeouts fail before opening", async () => {
  const { usb, device, calls } = fixture();
  for (const productId of [0x0106, 0x0103, 0x032e]) {
    await assert.rejects(rebootFromSymbian({ ...device, productId }, route, { usb }), { code: "DEVICE" });
  }
  await assert.rejects(rebootFromSymbian(device, { ...route, outEndpoint: undefined }, { usb }), { code: "ROUTE" });
  await assert.rejects(rebootFromSymbian(device, route, { usb, timeoutMs: 0 }), TypeError);
  await assert.rejects(rebootFromSymbian(device, route, { usb, disconnectTimeoutMs: -1 }), TypeError);
  assert.deepEqual(calls, []);
});

test("exclusive bulk exchange prevents unrelated bulk or control i/o", async () => {
  const { usb, device } = fixture();
  const transport = new WebUsbTransport(device, { usb });
  await transport.open(route);
  let saved;
  await transport.withExclusiveBulk(async (io) => {
    saved = io;
    assert.throws(() => transport.write(encodeSymbianModeQuery(1)), { code: "BUSY" });
    assert.throws(() => transport.read(12), { code: "BUSY" });
    assert.throws(() => transport.controlRead({ requestType: "vendor", recipient: "device", request: 0, value: 0, index: 0 }, 12), { code: "BUSY" });
    await io.write(encodeSymbianModeQuery(1));
    assert.equal((await io.read(512)).length, 12);
  });
  assert.throws(() => saved.write(encodeSymbianReboot(2)), { code: "STATE" });
  await transport.close();
});

test("e5 and e7 profiles discover CDC Phonet bulk route dynamically without fixed interface numbers", () => {
  for (const productId of [0x0380, 0x0335, 0x0302, 0x03cd, 0x0312, 0x05ab, 0x0223, 0x01d0, 0x05c0, 0x0531, 0x05d1]) {
    const dev = {
      vendorId: 0x0421, productId,
      configurations: [{
        configurationValue: 1,
        interfaces: [
          { interfaceNumber: 6, alternates: [{ alternateSetting: 0, interfaceClass: 2, interfaceSubclass: 0xfe, interfaceProtocol: 0, endpoints: [] }] },
          { interfaceNumber: 7, alternates: [
            { alternateSetting: 0, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [] },
            { alternateSetting: 1, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [
              { type: "bulk", direction: "in", endpointNumber: 5, packetSize: 512 },
              { type: "bulk", direction: "out", endpointNumber: 4, packetSize: 512 },
            ] },
          ] },
        ],
      }],
    };
    assert.deepEqual(symbianRoute(dev), {
      configurationValue: 1, interfaceNumber: 7, alternateSetting: 1, inEndpoint: 5, outEndpoint: 4,
    });
    dev.configurations[0].interfaces[0].alternates[0].interfaceSubclass = 0x02;
    assert.throws(() => symbianRoute(dev), { code: "ROUTE" });
  }
});

test("dynamic Phonet route handles multiple alternates on one data interface but rejects two interfaces", () => {
  const dev = {
    vendorId: 0x0421, productId: 0x0380,
    configurations: [{
      configurationValue: 1,
      interfaces: [
        { interfaceNumber: 10, alternates: [{ alternateSetting: 0, interfaceClass: 2, interfaceSubclass: 0xfe, interfaceProtocol: 0, endpoints: [] }] },
        { interfaceNumber: 11, alternates: [
          { alternateSetting: 0, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [] },
          { alternateSetting: 1, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [
            { type: "bulk", direction: "in", endpointNumber: 3, packetSize: 64 },
            { type: "bulk", direction: "out", endpointNumber: 2, packetSize: 64 },
          ] },
          { alternateSetting: 2, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [
            { type: "bulk", direction: "in", endpointNumber: 5, packetSize: 512 },
            { type: "bulk", direction: "out", endpointNumber: 4, packetSize: 512 },
          ] },
        ] },
      ],
    }],
  };
  assert.deepEqual(symbianRoute(dev), {
    configurationValue: 1, interfaceNumber: 11, alternateSetting: 2, inEndpoint: 5, outEndpoint: 4,
  });
  dev.configurations[0].interfaces.push(
    { interfaceNumber: 12, alternates: [{ alternateSetting: 0, interfaceClass: 2, interfaceSubclass: 0xfe, interfaceProtocol: 0, endpoints: [] }] },
    { interfaceNumber: 13, alternates: [
      { alternateSetting: 1, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [
        { type: "bulk", direction: "in", endpointNumber: 7, packetSize: 512 },
        { type: "bulk", direction: "out", endpointNumber: 6, packetSize: 512 },
      ] },
    ] },
  );
  assert.throws(() => symbianRoute(dev), { code: "ROUTE" });
});

test("phonetRoute discovers Test/Local mode Series 60 devices on unknown service PIDs and opens ISI", async () => {
  const usb = new EventTarget();
  const dataAlt = {
    alternateSetting: 1, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0,
    endpoints: [
      { type: "bulk", direction: "in", endpointNumber: 2, packetSize: 512 },
      { type: "bulk", direction: "out", endpointNumber: 1, packetSize: 512 },
    ],
  };
  const cfg = {
    configurationValue: 1,
    interfaces: [
      { interfaceNumber: 0, alternates: [{ alternateSetting: 0, interfaceClass: 2, interfaceSubclass: 2, interfaceProtocol: 1, endpoints: [] }] },
      { interfaceNumber: 1, alternates: [{ alternateSetting: 0, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [
        { type: "bulk", direction: "in", endpointNumber: 4, packetSize: 512 },
        { type: "bulk", direction: "out", endpointNumber: 3, packetSize: 512 },
      ] }] },
      { interfaceNumber: 2, alternates: [{ alternateSetting: 0, interfaceClass: 2, interfaceSubclass: 0xfe, interfaceProtocol: 0, endpoints: [] }] },
      { interfaceNumber: 3, alternate: dataAlt, alternates: [
        { alternateSetting: 0, interfaceClass: 0x0a, interfaceSubclass: 0, interfaceProtocol: 0, endpoints: [] },
        dataAlt,
      ] },
    ],
  };
  const serviceDevice = {
    vendorId: 0x0421, productId: 0x0500, productName: "Series 60 devices", opened: false,
    configuration: cfg, configurations: [cfg],
    async open() { this.opened = true; },
    async claimInterface() {},
    async selectAlternateInterface() {},
    async close() { this.opened = false; },
    async transferOut(_ep, data) { return { status: "ok", bytesWritten: data.length }; },
    async transferIn() {
      const raw = new Uint8Array(28);
      raw.set([0x1b, 0x10, 0, 0x1b, 0, 22, 0, 1, 0, 0x16, 0], 0);
      raw.set(Buffer.from("Nokia E6-00\0"), 16);
      return { status: "ok", data: new DataView(raw.buffer) };
    },
  };
  assert.deepEqual(phonetRoute(serviceDevice), {
    configurationValue: 1, interfaceNumber: 3, alternateSetting: 1, inEndpoint: 2, outEndpoint: 1,
  });
  const session = await IsiSession.open(serviceDevice, { usb });
  assert.equal(session.phoneName, "Nokia E6-00");
  await session.close();

  assert.equal(isBootProductId(0x0106), true);
  assert.equal(isBootProductId(0x0500), false);
  assert.throws(() => phonetRoute({ ...serviceDevice, productId: 0x0106 }), { code: "DEVICE" });
  const mtpOnly = {
    vendorId: 0x0421, productId: 0x032e, productName: "Nokia E6-00",
    configurations: [{
      configurationValue: 1,
      interfaces: [{
        interfaceNumber: 0,
        alternates: [{
          alternateSetting: 0, interfaceClass: 6, interfaceSubclass: 1, interfaceProtocol: 1,
          endpoints: [
            { type: "bulk", direction: "in", endpointNumber: 1, packetSize: 512 },
            { type: "bulk", direction: "out", endpointNumber: 1, packetSize: 512 },
          ],
        }],
      }],
    }],
  };
  assert.throws(() => phonetRoute(mtpOnly), { code: "ROUTE" });
});
