import assert from "node:assert/strict";
import test from "node:test";
import { inspectVariantPackage, parseVariantPackingList, readVariantPackingList } from "../variant-package.js";

const node = (localName, ...children) => ({ localName, children, namespaceURI: null, textContent: "" });
const text = (localName, textContent) => ({ ...node(localName), textContent });
const entry = (name, role, crc, optional = false) => node("File",
  text("Name", name), text("FileSubType", role), text("FileType", role === "Dcp" ? "Dcp" : "Binary"),
  text("Crc", crc), text("Optional", String(optional)));
const core = () => entry("Core.fpsx", "Mcu", "352441C2");
const manifest = (model, ...items) => ({ documentElement: node("VariantPackingList",
  node("Variant", node("VariantIdentification", text("TypeDesignator", model), text("ProductCode", "059H8N0")),
    text("SwVersion", "1.0"), node("FileList", ...items))) });

test("VPL supports distinct RM models, optional image and DCP checks without an upload flag", async () => {
  for (const model of ["RM-609", "RM-632"]) {
    const parsed = parseVariantPackingList(manifest(model, core(),
      entry("variant.dcp", "Dcp", "00000000"), entry("card.fpsx", "MemoryCardContent", "12345678", true)));
    const report = await inspectVariantPackage(parsed, [
      new File(["abc"], "core.FPSX"), new File([], "variant.dcp"), new File([], "extra.fpsx"),
    ], { expectedModel: model });
    assert.equal(report.typeDesignator, model);
    assert.equal(report.requiredImagesMatch, true);
    assert.equal(report.requiredListedFilesMatch, true);
    assert.deepEqual(report.files.map(({ state }) => state), ["match", "match", "missing"]);
    assert.deepEqual(report.unusedSelectedFiles, ["extra.fpsx"]);
    assert.equal(report.wireOrderVerified, false);
    assert.equal(report.uploadAuthorized, false);
    assert.equal(report.usbRequestsSent, 0);
  }
});

test("missing, corrupt, and wrong-model packages cannot pass offline checks", async () => {
  const parsed = parseVariantPackingList(manifest("RM-632", core(), entry("lang.fpsx", "Ppm", "352441c2")));
  const report = await inspectVariantPackage(parsed, [new File(["BAD"], "Core.fpsx")]);
  assert.equal(report.requiredImagesMatch, false);
  assert.deepEqual(report.files.map(({ state }) => state), ["mismatch", "missing"]);
  await assert.rejects(inspectVariantPackage(parsed, [], { expectedModel: "RM-609" }), /RM-632, not RM-609/);
  await assert.rejects(inspectVariantPackage(parsed, [new File([], "A.fpsx"), new File([], "a.fpsx")]), /ambiguous selected filename/);
});

test("rejects duplicate manifest filenames, paths, bad CRCs, and malformed manifests", () => {
  for (const item of [
    entry("core.FPSX", "Content", "352441c2"),
    entry("../lang.fpsx", "Ppm", "352441c2"),
    entry("lang.fpsx", "Ppm", "xyz"),
  ]) assert.throws(() => parseVariantPackingList(manifest("RM-609", core(), item)));
  assert.throws(() => parseVariantPackingList({ ...manifest("RM-609", core()), doctype: {} }), /DTD/);
  assert.throws(() => parseVariantPackingList(manifest("invalid", core())), /designator/);
  assert.throws(() => parseVariantPackingList(manifest("RM-609")), /no MCU/);
});

test("interval CRC is bounded and cancellation stops without a completed report", async () => {
  class TrackedFile extends File {
    ranges = [];
    slice(start, end) { this.ranges.push([start, end]); return super.slice(start, end); }
  }
  const file = new TrackedFile([new Uint8Array(140000)], "Core.fpsx");
  const parsed = parseVariantPackingList(manifest("RM-609", core()));
  await inspectVariantPackage(parsed, [file]);
  assert.deepEqual(file.ranges, [[0, 65536], [65536, 131072], [131072, 140000]]);
  const controller = new AbortController();
  await assert.rejects(inspectVariantPackage(parsed, [file], {
    signal: controller.signal, onProgress: () => controller.abort(),
  }), { name: "AbortError" });
  assert.equal(file.ranges.length, 3);
  await assert.rejects(readVariantPackingList(new File(["<!DOCTYPE anything>"], "x.vpl")), /DTD/);
});
