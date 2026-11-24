import { inspectVariantPackage, readVariantPackingList } from "./variant-package.js";

const element = (name) => document.querySelector(`#variant-${name}`);
const manifest = element("manifest"), files = element("files"), model = element("model");
const check = element("check"), cancel = element("cancel"), status = element("status"), output = element("result");
let controller;

cancel.addEventListener("click", () => controller?.abort());
check.addEventListener("click", async () => {
  if (controller) return;
  controller = new AbortController();
  check.disabled = manifest.disabled = files.disabled = model.disabled = true;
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
    check.disabled = manifest.disabled = files.disabled = model.disabled = false;
    cancel.disabled = true;
  }
});
