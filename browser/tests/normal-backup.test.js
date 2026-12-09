import assert from "node:assert/strict";
import test from "node:test";
import { backupNormalMode } from "../direct-ui.js";

const alternate = {
  alternateSetting: 0,
  endpoints: [
    { type: "bulk", direction: "out", endpointNumber: 1 },
    { type: "bulk", direction: "in", endpointNumber: 1 },
  ],
};
const config = {
  configurationValue: 1,
  interfaces: [{ interfaceNumber: 0, alternate, alternates: [alternate] }],
};
const normalDevice = { vendorId: 0x0421, productId: 0x032f, name: "E6", configurations: [config] };
const romDevice = { vendorId: 0x0421, productId: 0x0106, name: "E6 rom" };

function fakes(overrides = {}) {
  const saved = [];
  const deps = {
    openIsi: async () => ({ phoneName: "E6-00", close: async () => {} }),
    readPm: async () => ({ records: 3 }),
    readPp: async () => ({ items: [1, 2] }),
    toFiles: async (dump) => [{
      name: `${dump.records ?? dump.items?.length ?? 0}.txt`, text: "x",
      meta: { kind: "pm", sha256: "00", size: 1 },
    }],
    save: (name) => saved.push(name),
    openAdl: async () => ({ close: async () => {} }),
    readRpl: async () => ({ certs: { NPC: Uint8Array.of(1) } }),
    ...overrides,
  };
  return { deps, saved };
}

test("a failing certificate backup is reported and the reset of the backup still completes", async () => {
  const status = [];
  const { deps, saved } = fakes({
    readRpl: async () => { throw new Error("certificate interface 0x01/0x81 not found"); },
  });
  const result = await backupNormalMode({ getDevices: async () => [normalDevice] }, {
    onStatus: (line) => status.push(line),
    deps,
  });
  assert.ok(status.some((line) => line === "certificate backup skipped: certificate interface 0x01/0x81 not found"),
    `status was ${JSON.stringify(status)}`);
  assert.equal(result.files.length, 2);
  assert.ok(saved.includes("manifest.json"));
});

test("a successful certificate backup is added to the saved files and the manifest", async () => {
  const status = [];
  const { deps, saved } = fakes();
  const result = await backupNormalMode({ getDevices: async () => [normalDevice] }, {
    onStatus: (line) => status.push(line),
    deps,
  });
  assert.equal(result.files.length, 3);
  assert.ok(saved.includes("manifest.json"));
  assert.ok(status.includes("backup saved: 3 files"));
});

test("the backup refuses to run against a phone that is still in flash mode", async () => {
  const { deps } = fakes();
  await assert.rejects(backupNormalMode({ getDevices: async () => [romDevice] }, {
    onStatus: () => {}, deps,
  }), /flash mode/);
});

test("a phone in normal mode is selected when it is not already granted", async () => {
  const status = [];
  const { deps } = fakes({ requestDevice: async () => normalDevice });
  const result = await backupNormalMode({ getDevices: async () => [] }, {
    onStatus: (line) => status.push(line),
    deps,
  });
  assert.equal(result.device, normalDevice);
  assert.ok(status.includes("connect the phone in normal mode and select it in the browser dialog"));
});

test("backupNormalMode recognizes E5 (0421:0380) and E7 (0421:0335) phones in normal mode", async () => {
  for (const [name, productId] of [["E5-00", 0x0380], ["E7-00", 0x0335]]) {
    const dev = { vendorId: 0x0421, productId, name, configurations: [config] };
    let openedProfile = null;
    const { deps } = fakes({
      openIsi: async (_device, options) => {
        openedProfile = options.profile;
        return { phoneName: name, close: async () => {} };
      },
    });
    const result = await backupNormalMode({ getDevices: async () => [dev] }, {
      onStatus: () => {},
      deps,
    });
    assert.equal(result.device, dev);
    assert.equal(openedProfile.normalProductId, productId);
  }
});
