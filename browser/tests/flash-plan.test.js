import assert from "node:assert/strict";
import test from "node:test";
import { buildFlashPlan, classifyImage, planSummary } from "../flash-plan.js";
import { selectFolderImages } from "../direct-ui.js";

const record = (address, size, kind = 0x17, marker = 0x54) => ({
  marker, kind, address, size, asic: 0, memory_type: 3,
});
const firmware = (records) => ({
  sha256: "00", flash_records: records, metadata: [],
});

test("image names are classified by record kind and filename", () => {
  assert.equal(classifyImage("core.fpsx", firmware([record(0, 4, 0x28)])), "CORE");
  assert.equal(classifyImage("rofs2.fpsx", firmware([record(0, 4)])), "PPM1");
  assert.equal(classifyImage("rofs3.fpsx", firmware([record(0, 4)])), "PPM2");
  assert.equal(classifyImage("uda.fpsx", firmware([record(0, 4)])), "UDA");
  assert.equal(classifyImage("APEONLY_eno.fpsx", firmware([record(0, 4)])), "ENO");
  assert.equal(classifyImage("RM-609_111.140.0058_16G_emmc.fpsx", firmware([record(0, 4)])), "EMMC");
  assert.equal(classifyImage("Wall-E_SW_MC004_Eurasia_2G_3.0.fpsx", firmware([record(0, 4)])), "EMMC");
  assert.equal(classifyImage("image.fpsx", firmware([record(0, 4)])), "PPM");
});

test("emmc mass-memory images are ignored and do not collide with PPM slots", async () => {
  const blobs = {
    "core.fpsx": firmware([record(0, 0x100, 0x28)]),
    "rofs2.fpsx": firmware([record(0x1000, 0x200)]),
    "rofs3.fpsx": firmware([record(0x2000, 0x300)]),
    "RM-609_111.140.0058_emmc.fpsx": firmware([record(0x5000, 0x400)]),
  };
  const entries = Object.keys(blobs).map((name) => ({ name, blob: new Blob(["x"]) }));
  const plan = await buildFlashPlan(entries, {
    inspect: async (blob) => blobs[entries.find((entry) => entry.blob === blob).name],
  });
  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(plan.flashOrder, ["MCU", "PPM1", "PPM2"]);
});

test("plan groups package images into the flash slots in order", async () => {
  const blobs = {
    "core.fpsx": firmware([record(0, 0x100, 0x28)]),
    "rofs2.fpsx": firmware([record(0x1000, 0x200)]),
    "rofs3.fpsx": firmware([record(0x2000, 0x300)]),
    "uda.fpsx": firmware([record(0x3000, 0x400)]),
    "eno.fpsx": firmware([record(0x4000, 0x500)]),
  };
  const entries = Object.keys(blobs).map((name) => ({ name, blob: new Blob(["x"]) }));
  const progress = [];
  const plan = await buildFlashPlan(entries, {
    onProgress: (row) => progress.push(row),
    inspect: async (blob, { onProgress }) => {
      onProgress?.({ bytesRead: 1, fileSize: 1 });
      return blobs[entries.find((entry) => entry.blob === blob).name];
    },
  });
  assert.deepEqual(plan.flashOrder, ["MCU", "PPM1", "PPM2", "CNT1", "ENO"]);
  assert.deepEqual(plan.missing, []);
  assert.equal(plan.slots.find((slot) => slot.slot === "MCU").bytes, 0x100);
  assert.equal(plan.slots.find((slot) => slot.slot === "ENO").bytes, 0x500);
  assert.equal(plan.uploadAuthorized, false);
  assert.deepEqual(progress.find(({ slot }) => slot === "PPM1"), {
    name: "rofs2.fpsx", kind: "PPM1", slot: "PPM1", index: 1, total: 5,
    sha256: "00", size: 1, range: { start: 0x1000, end: 0x1200 },
  });
  assert.deepEqual(planSummary(plan).slots.map((slot) => slot.slot), plan.flashOrder);
});

test("missing ENO and duplicate slot images are reported", async () => {
  const entries = [
    { name: "core.fpsx", blob: new Blob(["x"]) },
    { name: "rofs2a.fpsx", blob: new Blob(["x"]) },
    { name: "rofs2b.fpsx", blob: new Blob(["x"]) },
  ];
  const data = {
    "core.fpsx": firmware([record(0, 1, 0x28)]),
    "rofs2a.fpsx": firmware([record(0, 1)]),
    "rofs2b.fpsx": firmware([record(0, 1)]),
  };
  const plan = await buildFlashPlan(entries, {
    inspect: async (blob) => data[entries.find((entry) => entry.blob === blob).name],
  });
  assert.deepEqual(plan.missing, ["PPM2", "ENO"]);
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /multiple images map to PPM1/);
});

test("selectFolderImages keeps shallowest folder images and skips VPL MemoryCardContent", async () => {
  const mk = (name, rel, content = "x") => Object.assign(new File([content], name), { webkitRelativePath: rel });
  const vpl = `<VariantPackingList><FileList><File><Name>custom_sd_image.fpsx</Name><FileSubType>MemoryCardContent</FileSubType></File></FileList></VariantPackingList>`;
  const files = [
    mk("RM632.vpl", "Firmware/RM632.vpl", vpl),
    mk("rm632_101.003_prd.core.fpsx", "Firmware/rm632_101.003_prd.core.fpsx"),
    mk("rm632_101.003_20.01_Russian_QW1_prd.rofs2.fpsx", "Firmware/rm632_101.003_20.01_Russian_QW1_prd.rofs2.fpsx"),
    mk("Wall-E_SW_MC004_Eurasia_2G_3.0.fpsx", "Firmware/Wall-E_SW_MC004_Eurasia_2G_3.0.fpsx"),
    mk("custom_sd_image.fpsx", "Firmware/custom_sd_image.fpsx"),
    mk("rm632_101.003_07.01_German_QW3_prd.rofs2.fpsx", "Firmware/Turkish German/rm632_101.003_07.01_German_QW3_prd.rofs2.fpsx"),
  ];
  const picked = await selectFolderImages(files);
  assert.deepEqual(picked.map((e) => e.name), [
    "rm632_101.003_prd.core.fpsx",
    "rm632_101.003_20.01_Russian_QW1_prd.rofs2.fpsx",
  ]);
});

test("classifyImage avoids region/operator substring collisions and catches memory card naming variants", () => {
  const fw = firmware([record(0, 4)]);
  assert.equal(classifyImage("RM-609_111.140.0058_25.01_Sudan_QW_79_prd.rofs2.fpsx", fw), "PPM1");
  assert.equal(classifyImage("RM-609_111.140.0058_10.01_Telenor_79_prd.rofs2.fpsx", fw), "PPM1");
  assert.equal(classifyImage("RM-609_111.140.0058_C01.01_Budapest_prd.rofs3.fpsx", fw), "PPM2");
  assert.equal(classifyImage("rm707_APEONLYENO_11w44v0.003.fpsx", fw), "ENO");
  assert.equal(classifyImage("RM491ENO_A_10w20v0.010.fpsx", fw), "ENO");
  assert.equal(classifyImage("RM-750_v0.017_APEONLY_prd.fpsx", fw), "ENO");
  assert.equal(classifyImage("5800_SW_0634467_CentralEurope_8G_3.0.fpsx", fw), "EMMC");
  assert.equal(classifyImage("RM505_RM507_103_000_M010_32G.fpsx", fw), "EMMC");
  assert.equal(classifyImage("RM-707_MC008.17_8GB.mcard.fpsx", fw), "EMMC");
  assert.equal(classifyImage("C6_MC01_SD_G2_5.0.fpsx", fw), "EMMC");
  const enoByName = firmware([
    { ...record(0x4e0400, 4, 0x27, 0x5d), name_hex: Buffer.from("SOS*ENO\0\0\0\0\0").toString("hex") },
    record(0x4e0400, 4),
  ]);
  assert.equal(classifyImage("rm424_A_09w23v0.050.fpsx", enoByName), "ENO");
});

test("selectFolderImages parses each VPL <File> block independently and never excludes core before MemoryCardContent", async () => {
  const mk = (name, rel, content = "x") => Object.assign(new File([content], name), { webkitRelativePath: rel });
  const vpl = `<VariantPackingList><FileList>
    <File><Name>rm745_101.003_prd.core.fpsx</Name><FileSubType>Mcu</FileSubType></File>
    <File><Name>rm745_101.003_06.01_Euro3_prd.rofs2.fpsx</Name><FileSubType>Ppm</FileSubType></File>
    <File><Name>custom_card_image.fpsx</Name><FileSubType>MemoryCardContent</FileSubType></File>
  </FileList></VariantPackingList>`;
  const files = [
    mk("RM745.vpl", "059K916/RM745.vpl", vpl),
    mk("rm745_101.003_prd.core.fpsx", "059K916/rm745_101.003_prd.core.fpsx"),
    mk("rm745_101.003_06.01_Euro3_prd.rofs2.fpsx", "059K916/rm745_101.003_06.01_Euro3_prd.rofs2.fpsx"),
    mk("custom_card_image.fpsx", "059K916/custom_card_image.fpsx"),
  ];
  const picked = await selectFolderImages(files);
  assert.deepEqual(picked.map((e) => e.name), [
    "rm745_101.003_prd.core.fpsx",
    "rm745_101.003_06.01_Euro3_prd.rofs2.fpsx",
  ]);
});
