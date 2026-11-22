import { inspectFirmware } from "./firmware.js";

const picker = document.querySelector("#file");
const cancel = document.querySelector("#cancel");
const status = document.querySelector("#status");
const output = document.querySelector("#result");
let controller;

cancel.addEventListener("click", () => controller?.abort());
picker.addEventListener("change", async () => {
  const file = picker.files[0];
  if (!file) return;
  controller = new AbortController();
  picker.disabled = true;
  cancel.disabled = false;
  output.textContent = "";
  status.textContent = "Checking…";
  let lastUpdate = 0;
  try {
    const result = await inspectFirmware(file, {
      signal: controller.signal,
      onProgress({ bytesRead, fileSize }) {
        const now = performance.now();
        if (now - lastUpdate > 100) {
          status.textContent = `Checking: ${Math.floor(bytesRead / fileSize * 100)}%`;
          lastUpdate = now;
        }
      },
    });
    output.textContent = JSON.stringify(result, null, 2);
    status.textContent = `Records checked: ${result.record_count}. No data was written to the phone.`;
  } catch (error) {
    status.textContent = error.name === "AbortError" ? "Check cancelled." : `Error: ${error.message}`;
  } finally {
    picker.disabled = false;
    picker.value = "";
    cancel.disabled = true;
    controller = undefined;
  }
});
