import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { buildBootLoader, encodeControlFrame } from "../boot-loader.js";
import { sha256 } from "@noble/hashes/sha2.js";

const hex = (value) => Buffer.from(value).toString("hex");
const unhex = (value) => Uint8Array.from(Buffer.from(value, "hex"));
const root = unhex("916f75217f32081248b15c38dfc8e81b");
const loadersDir = process.env.YAMAFLASH_LOADERS_DIR || "loaders";
const b0Path = `${loadersDir}/RAPUv11_2nd.fg`;
const algPath = `${loadersDir}/RAPUv11_XSR17_alg.fg`;
const haveLoaders = fs.existsSync(b0Path) && fs.existsSync(algPath);
const b0 = haveLoaders ? new Uint8Array(fs.readFileSync(b0Path)) : null;
const alg = haveLoaders ? new Uint8Array(fs.readFileSync(algPath)) : null;
const template = JSON.parse(fs.readFileSync("browser/loaders/rapu-boot-template.json", "utf8"));
const logPath = process.env.YAMAFLASH_CAPTURE_LOG;
const capturedFrames = logPath && fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").split("\n")
  .map((line) => /^OUT snd ch='m' len=\d+ bytes=([0-9a-f]+)/.exec(line))
  .filter(Boolean).map((match) => unhex(match[1])).slice(2, 95) : null;

test("the generated boot loader reproduces the captured writes and reads", {
  skip: !haveLoaders || !capturedFrames,
}, () => {
  const plan = buildBootLoader({ b0, alg, root, template });
  const writes = plan.steps.filter((step) => step.type === "write")
    .map((step) => encodeControlFrame(step.setup, step.data));
  const reads = plan.steps.filter((step) => step.type === "read")
    .map((step) => encodeControlFrame(step.setup, new Uint8Array()));
  const capturedWrites = capturedFrames.filter((frame) => frame[0] === 0x40);
  const capturedReads = capturedFrames.filter((frame) => frame[0] === 0xc0);
  assert.equal(writes.length, capturedWrites.length);
  assert.equal(reads.length, capturedReads.length);
  for (let index = 0; index < writes.length; index++) assert.equal(hex(writes[index]), hex(capturedWrites[index]));
  for (let index = 0; index < reads.length; index++) assert.equal(hex(reads[index]), hex(capturedReads[index]));
  assert.equal(hex(sha256(Uint8Array.from(writes.flatMap((frame) => [...frame])))),
    hex(sha256(Uint8Array.from(capturedWrites.flatMap((frame) => [...frame])))));
});

test("a modified loader or root is refused", { skip: !haveLoaders }, () => {
  assert.throws(() => buildBootLoader({ b0, alg, root: unhex("00".repeat(16)), template }), { code: "ROOT" });
  const bad = b0.slice();
  bad[bad.length - 1] ^= 1;
  assert.throws(() => buildBootLoader({ b0: bad, alg, root, template }), { code: "B0_HASH" });
});

test("builds boot loader steps for all RM-632 and RM-626 RAPUv11 root key hashes", { skip: !haveLoaders }, () => {
  const e6Plan = buildBootLoader({ b0, alg, root, template });
  const tplAlg = template.steps.filter((s) => s.type === "alg");
  const genAlg = e6Plan.steps.filter((s) => s.type === "write" && s.setup.request === 0x60 && s.offset !== undefined);
  assert.equal(genAlg.length, tplAlg.length);
  for (let i = 0; i < tplAlg.length; i++) {
    assert.equal(genAlg[i].setup.value, tplAlg[i].setup.value);
    assert.equal(hex(genAlg[i].data), hex(alg.subarray(tplAlg[i].offset, tplAlg[i].offset + tplAlg[i].setup.length)));
  }

  for (const deviceRoot of [
    // RM-632 (E5-00) & RM-626 (E7-00) RAPUv11 root key hashes
    "25b977a055be9b5dec0c38a2a279c695",
    "8e309b54da1adde27c2a035d63aacacd",
    "b1a9ceadb5ce9cf9fb4f442150aa8e09",
    "916f75217f32081248b15c38dfc8e81b",
    "38f312750f686f9fc9b1b3778774a195",
    "700370bcf8afbab25dd62dbd124fd9ce",
    "46802b476c93a05cbaf76a64752086a9",
    "da550b5baab517409088a3e4f3eb53ac",
  ]) {
    const plan = buildBootLoader({ b0, alg, root: unhex(deviceRoot), template });
    assert.equal(plan.rootHex, deviceRoot);
    assert.equal(plan.steps.length, e6Plan.steps.length);
    const certHeader = plan.steps.find((s) => s.type === "write" && s.setup.request === 0x60 && s.data.length === 50);
    assert.ok(certHeader, `missing PASUBTOC cert header for ${deviceRoot}`);
    assert.equal(hex(certHeader.data.subarray(4, 20)), deviceRoot);
  }
});
