import { inspectVariantPackage, readVariantPackingList } from "./variant-package.js";
import { buildFlashPlan, planSummary } from "./flash-plan.js";

const element = (name) => document.querySelector(`#variant-${name}`);
const manifest = element("manifest"), files = element("files"), model = element("model");
const check = element("check"), plan = element("plan"), cancel = element("cancel");
const status = element("status"), output = element("result");
let controller;

cancel.addEventListener("click", () => controller?.abort());
plan.addEventListener("click", async () => {
  if (controller) return;
  controller = new AbortController();
  plan.disabled = check.disabled = manifest.disabled = files.disabled = model.disabled = true;
  cancel.disabled = false;
  status.textContent = "Building the flash plan from local images…";
  output.textContent = "";
  try {
    const entries = [...files.files].map((file) => ({ name: file.name, blob: file }));
    const report = await buildFlashPlan(entries, {
      signal: controller.signal,
      onProgress: ({ name, slot }) => { status.textContent = `${slot}: ${name}`; },
    });
    output.textContent = JSON.stringify({ ...planSummary(report), images: report.images.map(({ firmware, ...row }) => row) }, null, 2);
    status.textContent = report.missing.length
      ? `plan has missing slots: ${report.missing.join(", ")}. Nothing was written.`
      : `plan has MCU, PPM1, PPM2 and ENO. Nothing was written.`;
  } catch (error) {
    status.textContent = error.name === "AbortError" ? "plan cancelled" : `Error: ${error.message}`;
  } finally {
    controller = undefined;
    plan.disabled = check.disabled = manifest.disabled = files.disabled = model.disabled = false;
    cancel.disabled = true;
  }
});
check.addEventListener("click", async () => {
  if (controller) return;
  controller = new AbortController();
  plan.disabled = check.disabled = manifest.disabled = files.disabled = model.disabled = true;
  cancel.disabled = false;
  status.textContent = "Checking the local package…";
  output.textContent = "";
  try {
    const options = { signal: controller.signal, expectedModel: model.value.trim().toUpperCase() || undefined,
      onProgress: ({ name, filesChecked, fileCount }) => {
        status.textContent = `Checking ${filesChecked + 1}/${fileCount}: ${name}`;
      } };
    const report = await inspectVariantPackage(await readVariantPackingList(manifest.files[0], options), files.files, options);
    output.textContent = JSON.stringify(report, null, 2);
    status.textContent = `${report.typeDesignator} / ${report.productCode}: ${report.requiredImagesMatch ? "all required images match the VPL CRCs." : "required images missing or CRC mismatch."} No USB requests.`;
  } catch (error) {
    status.textContent = error.name === "AbortError" ? "package check cancelled" : `Error: ${error.message}`;
  } finally {
    controller = undefined;
    plan.disabled = check.disabled = manifest.disabled = files.disabled = model.disabled = false;
    cancel.disabled = true;
  }
});
