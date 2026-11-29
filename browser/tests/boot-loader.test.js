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
