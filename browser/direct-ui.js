import { clearQuarantine, requestNokiaDevice } from "./webusb.js";
import { IsiSession, dumpPm, dumpPp } from "./isi.js";
import { AdlSession, adlMediaRoute, dumpRpl } from "./adl.js";
import { backupFiles, mergeManifest } from "./backup.js";
import { deviceProfiles, normalProductIds, profileForDevice, rebootFromSymbian, symbianRoute } from "./symbian-reboot.js";
import { directFlash } from "./flash-engine.js";
import { buildFlashPlan } from "./flash-plan.js";
import { cfwEntries } from "./cfw-ui.js";
import { sha256 } from "@noble/hashes/sha2.js";

const $ = (selector) => document.querySelector(selector);
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const encoder = new TextEncoder();

const DEFAULT_LOADER_BASE = "https://fluffywaffles.space:8443/yamaflash/resources/";
const INSECURE_LOADER_BASE = "http://31.77.241.92:8080/yamaflash/resources/";
const SAME_ORIGIN_LOADER_BASE = new URL("./loaders/", import.meta.url).href;
const LOCAL_LOADER_BASE = new URL("../loaders/", import.meta.url).href;
const loaderBase = (base) => (base.endsWith("/") ? base : `${base}/`);
const loaderUrl = (base, name) => new URL(name, loaderBase(base)).href;

const blockedMix = (base) => globalThis.location?.protocol === "https:" &&
  base.startsWith("http://") && !/^http:\/\/(localhost|127\.0\.0\.1)([:/]|$)/.test(base);
const LOADER_BASES = [...new Set([
  globalThis.YAMAFLASH_LOADERS_BASE,
  DEFAULT_LOADER_BASE,
  SAME_ORIGIN_LOADER_BASE,
  LOCAL_LOADER_BASE,
  INSECURE_LOADER_BASE,
].filter(Boolean).map(loaderBase).filter((base) => !blockedMix(base)))];
const LOADER_PATHS = {
  b0: LOADER_BASES.map((base) => loaderUrl(base, "RAPUv11_2nd.fg")),
  alg: LOADER_BASES.map((base) => loaderUrl(base, "RAPUv11_XSR17_alg.fg")),
};

const MEMORY_CARD_RE = /(?:emmc|memorycard|(?:^|[_-])mc\d{2,}(?:[_.-]|$)|(?:^|[_-])mmc(?:[_.-]|$)|sdcard)/i;

export async function selectFolderImages(fileList) {
  const all = [...fileList];
  const depthOf = (file) => (file.webkitRelativePath ? file.webkitRelativePath.split("/").length : 1);
  const vplExcluded = new Set();
  for (const file of all) {
    if (!/\.vpl$/i.test(file.name)) continue;
    try {
      const text = await file.text();
      for (const match of text.matchAll(/<File>[\s\S]*?<Name>([^<]+)<\/Name>[\s\S]*?<FileSubType>MemoryCardContent<\/FileSubType>[\s\S]*?<\/File>/gi)) {
        vplExcluded.add(match[1].trim().toLowerCase());
      }
    } catch { /* ignore unreadable vpl */ }
  }
  const candidates = all.filter((file) =>
    /\.(fpsx|fpx)$/i.test(file.name) &&
    !MEMORY_CARD_RE.test(file.name) &&
    !vplExcluded.has(file.name.toLowerCase()));
  if (!candidates.length) return [];
  const minDepth = Math.min(...candidates.map(depthOf));
  return candidates
    .filter((file) => depthOf(file) === minDepth)
    .map((file) => ({ name: file.name, blob: file }));
}

export function saveFile(name, data) {
  const url = URL.createObjectURL(new Blob([data]));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function fetchFirst(paths) {
  const errors = [];
  for (const path of paths) {
    try {
      const response = await fetch(path, { cache: "no-store" });
      if (response.ok) return { data: new Uint8Array(await response.arrayBuffer()), path };
      errors.push(`${path}: HTTP ${response.status}`);
    } catch (error) {
      errors.push(`${path}: ${error.message}`);
    }
  }
  return { error: errors.join("; ") || "no loader sources configured" };
}

export async function loadRapuLoaders(template) {
  const b0 = await fetchFirst(LOADER_PATHS.b0);
  const alg = await fetchFirst(LOADER_PATHS.alg);
  if (!b0.data || !alg.data) {
    throw new Error(`RAPU loader files are missing (${b0.error ?? alg.error})`);
  }
  if (hex(sha256(b0.data)) !== template.b0Sha256) throw new Error(`RAPU B0 loader hash mismatch (${b0.path})`);
  if (hex(sha256(alg.data)) !== template.algSha256) throw new Error(`RAPU algorithm loader hash mismatch (${alg.path})`);
  return { b0: b0.data, alg: alg.data, sources: { b0: b0.path, alg: alg.path } };
}

export async function backupNormalMode(usb, {
  signal, onStatus, profile,
  deps: {
    requestDevice = requestNokiaDevice,
    openIsi = (device, options) => IsiSession.open(device, options),
    readPm = dumpPm,
    readPp = dumpPp,
    toFiles = backupFiles,
    save = saveFile,
    openAdl = (device, options) => AdlSession.open(device, options),
    readRpl = dumpRpl,
  } = {},
} = {}) {
  const granted = await usb.getDevices();
  if (granted.some((device) => device.vendorId === 0x0421 && device.productId === 0x0106)) {
    throw new Error("the phone is in 0421:0106 flash mode");
  }
  const allowedPids = profile ? [profile.normalProductId] : normalProductIds();
  const existing = granted.find((device) => device.vendorId === 0x0421 &&
    allowedPids.includes(device.productId));
  onStatus(existing ? "opening the normal-mode phone" : "connect the phone in normal mode and select it in the browser dialog");
  const device = existing ?? await requestDevice(profile
    ? { productId: profile.normalProductId }
    : { productIds: allowedPids });
  clearQuarantine(device);
  const activeProfile = profile ?? profileForDevice(device) ?? deviceProfiles.e6;
  let isi;
  try {
    isi = await openIsi(device, { profile: activeProfile, signal });
  } catch (error) {
    throw new Error(`cannot open the normal-mode phone pipe: ${error.message}`);
  }
  const files = [];
  let manifest = { dumps: [] };
  try {
    onStatus("saving phone backup, part 1 of 2");
    const pm = await readPm(isi, {
      start: 0, stop: 999, signal,
      onProgress: ({ field, records }) => onStatus(`backup part 1: ${field}, ${records}`),
    });
    if (!pm.records) throw new Error("PM backup returned no records, refusing to flash");
    const pmFiles = await toFiles(pm);
    for (const file of pmFiles) save(file.name, file.text ?? file.data);
    files.push(...pmFiles);
    manifest = mergeManifest(manifest, pmFiles.map((file) => file.meta));

    onStatus("saving phone backup, part 2 of 2");
    const pp = await readPp(isi, {
      first: 0, last: 254, signal,
      onProgress: ({ item, items }) => onStatus(`backup part 2: ${item}, ${items}`),
    });
    if (!pp.items.length) throw new Error("PP backup returned no values, refusing to flash");
    const ppFiles = await toFiles(pp);
    for (const file of ppFiles) save(file.name, file.text ?? file.data);
    files.push(...ppFiles);
    manifest = mergeManifest(manifest, ppFiles.map((file) => file.meta));
  } finally {
    await isi.close().catch(() => {});
  }
  try {
    const route = adlMediaRoute(device);
    if (!route) throw new Error("certificate interface 0x01/0x81 not found in normal mode");
    const adl = await openAdl(device, { route, signal });
    try {
      const rpl = await readRpl(adl, {
        signal, onProgress: ({ key, bank, size, empty }) =>
          onStatus(`certificate ${key} ${bank}: ${empty ? "absent" : `${size} bytes`}`),
      });
      rpl.phone = isi.phoneName;
      const rplFiles = await toFiles(rpl);
      for (const file of rplFiles) save(file.name, file.text ?? file.data);
      files.push(...rplFiles);
      manifest = mergeManifest(manifest, rplFiles.map((file) => file.meta));
    } finally {
      await adl.close().catch(() => {});
    }
  } catch (error) {
    clearQuarantine(device);
    onStatus(`certificate backup skipped: ${error.message}`);
  }
  save("manifest.json", encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`));
  onStatus(`backup saved: ${files.length} files`);
  return { device, files };
}

export function initDirectUi() {
  const flash = $("#direct-flash");
  const cancel = $("#direct-cancel");
  const continueButton = $("#direct-continue");
  const confirm = $("#direct-confirm");
  const status = $("#direct-status");
  const progress = $("#direct-progress");
  const log = $("#direct-log");
  const backupStatus = $("#backup-status");
  const loadersStatus = $("#direct-loaders");
  const deadMode = $("#direct-dead-mode");
  const coreOnly = $("#direct-core-only");
  const checkButton = $("#direct-check");
  const includeUda = $("#direct-include-uda");
  const deadSteps = $("#direct-dead-steps");
  const preset = $("#direct-preset");
  const restartMode = $("#direct-restart-mode");
  const bootRpl = $("#direct-boot-rpl");
  const skipBackup = $("#direct-skip-backup");
  const cfwEnable = $("#cfw-enable");
  const slotChecks = {
    MCU: $("#slot-mcu"),
    PPM1: $("#slot-ppm1"),
    PPM2: $("#slot-ppm2"),
    CNT1: $("#slot-cnt1"),
    ENO: $("#slot-eno"),
  };
  let controller = null, lines = [], prepared = null;

  function applyPreset(name) {
    if (!slotChecks.MCU) return;
    if (name === "standard") {
      slotChecks.MCU.checked = true;
      slotChecks.PPM1.checked = true;
      slotChecks.PPM2.checked = true;
      slotChecks.CNT1.checked = includeUda.checked;
      slotChecks.ENO.checked = true;
      coreOnly.checked = false;
    } else if (name === "stock-revert") {
      slotChecks.MCU.checked = true;
      slotChecks.PPM1.checked = true;
      slotChecks.PPM2.checked = true;
      slotChecks.CNT1.checked = true;
      slotChecks.ENO.checked = true;
      includeUda.checked = true;
      coreOnly.checked = false;
      if (cfwEnable?.checked) {
        cfwEnable.checked = false;
        cfwEnable.dispatchEvent(new Event("change"));
      }
    } else if (name === "rofs2-only") {
      slotChecks.MCU.checked = false;
      slotChecks.PPM1.checked = true;
      slotChecks.PPM2.checked = false;
      slotChecks.CNT1.checked = false;
      slotChecks.ENO.checked = false;
      includeUda.checked = false;
      coreOnly.checked = false;
    } else if (name === "core-only") {
      slotChecks.MCU.checked = true;
      slotChecks.PPM1.checked = false;
      slotChecks.PPM2.checked = false;
      slotChecks.CNT1.checked = false;
      slotChecks.ENO.checked = false;
      includeUda.checked = false;
      coreOnly.checked = true;
    }
  }

  function chosenSlots(plan) {
    if (!slotChecks.MCU) return null;
    const present = new Set(plan.slots.map((row) => row.slot));
    const list = Object.entries(slotChecks)
      .filter(([slot, el]) => el?.checked && (slot !== "ENO" || present.has("ENO")))
      .map(([slot]) => slot);
    return list;
  }

  function stringify(value) {
    return JSON.stringify(value, (_, item) => typeof item === "bigint" ? item.toString() : item);
  }

  function append(line) {
    lines.push(line);
    if (lines.length > 800) lines = lines.slice(-800);
    log.textContent = lines.join("\n");
  }

  function setStatus(text) { status.textContent = text; append(`[status] ${text}`); }

  function refresh() {
    flash.disabled = Boolean(controller) || !prepared || !confirm.checked || !$("#direct-files").files.length;
    cancel.disabled = !controller;
    $("#direct-files").disabled = Boolean(controller);
    confirm.disabled = Boolean(controller);
    deadMode.disabled = Boolean(controller);
    coreOnly.disabled = Boolean(controller);
    checkButton.disabled = Boolean(controller);
    includeUda.disabled = Boolean(controller);
    if (preset) preset.disabled = Boolean(controller);
    if (restartMode) restartMode.disabled = Boolean(controller);
    if (bootRpl) bootRpl.disabled = Boolean(controller);
    if (skipBackup) skipBackup.disabled = Boolean(controller);
    for (const el of Object.values(slotChecks)) if (el) el.disabled = Boolean(controller);
    deadSteps.hidden = !deadMode.checked;
  }

  async function preflight() {
    try {
      const template = await fetch("./loaders/rapu-boot-template.json").then((response) => {
        if (!response.ok) throw new Error("cannot load the RAPU boot template");
        return response.json();
      });
      const loaders = await loadRapuLoaders(template);
      prepared = { template, loaders };
      loadersStatus.textContent = `RAPU loader files ready from ${loaders.sources.b0}`;
    } catch (error) {
      prepared = null;
      loadersStatus.textContent = `RAPU loader files unavailable: ${error.message}`;
    }
    refresh();
  }

  function delay(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      const abort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException("cancelled", "AbortError")); };
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  function selectPhone(prompt, signal, { onSelect } = {}) {
    return new Promise((resolve, reject) => {
      let triggered = false;
      const cleanup = () => {
        continueButton.hidden = true;
        continueButton.removeEventListener("click", onClick);
        signal.removeEventListener("abort", onAbort);
      };
      const onClick = async () => {
        if (onSelect && !triggered) {
          triggered = true;
          Promise.resolve().then(() => onSelect()).catch(() => {});
        }
        try {
          const device = await requestNokiaDevice({ productId: 0x0106 });
          cleanup();
          resolve(device);
        } catch (error) {
          if (error.name === "NotFoundError") return;
          cleanup();
          reject(error);
        }
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason ?? new DOMException("cancelled", "AbortError"));
      };
      signal.throwIfAborted();
      setStatus(prompt);
      continueButton.textContent = "Select phone";
      continueButton.hidden = false;
      continueButton.disabled = false;
      continueButton.addEventListener("click", onClick);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  function watchUsb() {
    const logEvent = (name) => (event) => append(stringify({
      step: name, vendorId: event.device.vendorId, productId: event.device.productId,
    }));
    navigator.usb.addEventListener("connect", logEvent("usb-connect"));
    navigator.usb.addEventListener("disconnect", logEvent("usb-disconnect"));
  }

  async function run() {
    controller = new AbortController();
    const signal = controller.signal;
    checkButton.hidden = true;
    let phase = "template";
    lines = [];
    progress.hidden = false;
    progress.value = 0;
    refresh();
    try {
      if (!prepared) throw new Error("RAPU loader files are not ready");
      const { template, loaders } = prepared;
      let entries = await selectFolderImages($("#direct-files").files);
      phase = "package";
      if (!entries.length) throw new Error("the selected folder has no .fpsx files");
      entries = await cfwEntries(entries, { signal, onStatus: setStatus });
      setStatus("checking the firmware package");
      const plan = await buildFlashPlan(entries, {
        signal,
        onProgress: (row) => append(stringify({ step: "plan", ...row })),
      });
      const selectedSlots = chosenSlots(plan);
      if (selectedSlots) {
        if (!selectedSlots.length) throw new Error("select at least one partition slot to flash");
        const missing = selectedSlots.filter((slot) => !plan.slots.some((row) => row.slot === slot));
        if (missing.length) throw new Error(`package is missing ${missing.join(", ")}`);
      } else {
        const required = coreOnly.checked ? ["MCU"] : ["MCU", "PPM1", "PPM2"];
        const missing = required.filter((slot) => !plan.slots.some((row) => row.slot === slot));
        if (missing.length) throw new Error(`package is missing ${missing.join(", ")}`);
      }
      const targetRestart = restartMode?.value === "local" ? "local" : "normal";
      const wantBootRpl = Boolean(bootRpl?.checked);
      append(stringify({
        step: "flash-selection", preset: preset?.value ?? null,
        selectedSlots, coreOnly: coreOnly.checked,
        includeUda: !coreOnly.checked && includeUda.checked,
        restartMode: targetRestart, bootRpl: wantBootRpl,
      }));

      let device;
      if (deadMode.checked) {
        phase = "dead-mode";
        progress.value = 35;
        device = await selectPhone("click Select phone, then put the phone into dead mode and choose it", signal);
        setStatus(wantBootRpl
          ? "dead mode selected: PM/PP backup skipped, RPL certificates will be backed up before erase"
          : "dead mode selected: PM/PP and certificate backup are skipped");
      } else {
        let normalDevice;
        if (skipBackup?.checked) {
          phase = "normal-select";
          const allowed = normalProductIds();
          const granted = await navigator.usb.getDevices();
          normalDevice = granted.find((d) => d.vendorId === 0x0421 && allowed.includes(d.productId))
            ?? await requestNokiaDevice({ productIds: allowed });
          setStatus("normal-mode PM/PP backup skipped by user");
        } else {
          phase = "backup";
          setStatus("saving phone backup");
          progress.value = 5;
          const backup = await backupNormalMode(navigator.usb, {
            signal, onStatus: (line) => { status.textContent = line; append(line); },
          });
          backupStatus.textContent = "backup saved to the browser download folder";
          normalDevice = backup.device;
        }
        progress.value = 35;
        phase = "reboot";
        const restartPrompt = skipBackup?.checked
          ? "click Select phone to restart the phone into 0421:0106 flash mode and choose it when it appears"
          : "save your backup files first, then click Select phone to restart the phone into 0421:0106 flash mode and choose it when it appears";
        device = await selectPhone(restartPrompt, signal, {
          onSelect: async () => {
            setStatus("restarting the phone into flash mode");
            try {
              clearQuarantine(normalDevice);
              await rebootFromSymbian(normalDevice, symbianRoute(normalDevice), { usb: navigator.usb, signal });
            } catch (error) {
              if (error.name === "AbortError") return;
              append(stringify({ step: "auto-restart-failed", code: error.code ?? null, message: error.message }));
              setStatus("automatic restart failed — put the phone into dead mode, click Select phone and choose it");
            }
          },
        });
      }
      progress.value = 45;

      phase = "flash";
      setStatus("flashing");
      let report;
      for (let attempt = 0; ; attempt++) {
        try {
          report = await directFlash({
            device, plan, packageEntries: entries, loaders, template,
            usb: navigator.usb, signal,
            selectDevice: () => selectPhone("boot loader uploaded. Click Select phone and choose the restarted device", signal),
            skipUda: !includeUda.checked, coreOnly: coreOnly.checked,
            selectedSlots: selectedSlots ?? undefined,
            restartMode: targetRestart,
            backupRpl: wantBootRpl,
            onRpl: async (rpl) => {
              const files = await backupFiles(rpl);
              for (const file of files) saveFile(file.name, file.text ?? file.data);
              backupStatus.textContent = `pre-erase RPL saved (${Object.keys(rpl.certs).length} certificates)`;
            },
            onProgress: (row) => {
              append(stringify(row));
              if (row.step === "boot-loader") setStatus("uploading the boot loader");
              else if (row.step === "rpl-backup-start") setStatus("backing up RPL certificates before erase");
              else if (row.step === "rpl-cert") setStatus(`RPL ${row.bank} ${row.key}: ${row.empty ? "absent" : `${row.size} bytes`}`);
              else if (row.step === "record") setStatus(`writing ${row.slot} at ${row.address}: ${row.frameBytes} bytes`);
              else if (row.step === "program") setStatus(`written ${row.slot} at ${row.address}`);
              else if (row.step === "status") setStatus(`checking ${row.slot}`);
              else if (row.step === "restart") {
                if (row.booted) setStatus(`the phone rebooted into ${targetRestart} mode`);
                else if (row.flashMode) setStatus("the phone came back in flash mode; restart it by hand");
                else if (row.disconnected) setStatus("the phone disconnected to reboot; check its screen");
                else setStatus("the phone did not leave flash mode");
              }
              progress.value = Math.min(99, progress.value + 1);
            },
          });
          break;
        } catch (error) {
          if (error.code !== "OPEN" || attempt >= 5 || !/disconnected/i.test(error.message)) throw error;
          append(stringify({ step: "open-retry", attempt: attempt + 1, message: error.message }));
          setStatus("phone disconnected while opening flash mode, waiting for it again");
          await delay(1000, signal);
          device = await selectPhone("click Select phone and choose the phone in 0421:0106 mode", signal);
        }
      }
      progress.value = 100;
      if (report.restart?.booted) setStatus("flash completed and the phone is back in normal mode");
      else if (report.restart?.flashMode) setStatus("flash completed but the phone stayed in flash mode; restart it by hand");
      else if (report.restart?.disconnected) setStatus("flash completed; the phone disconnected to reboot. Check its screen.");
      else setStatus("flash commands completed, but the phone did not leave flash mode");
      append(stringify({ step: "done", slots: report.slots, written: report.written.length, restart: report.restart }));
      checkButton.hidden = false;
    } catch (error) {
      status.textContent = error.name === "AbortError" ? "flash cancelled" : `error: ${error.message}`;
      append(stringify({
        step: "failed", phase, name: error.name, code: error.code ?? null,
        message: error.message, cause: error.cause?.message ?? null,
      }));
      append(String(error.stack ?? error));
    } finally {
      controller = undefined;
      refresh();
    }
  }

  async function checkPhone() {
    try {
      const device = await requestNokiaDevice({});
      const id = device.productId;
      const name = profileForDevice(device) ? "normal mode" : id === 0x0106 ? "flash mode" : "unknown mode";
      setStatus(`the phone answers at 0421:${id.toString(16).padStart(4, "0")} (${name})`);
      append(stringify({ step: "check", vendorId: device.vendorId, productId: id }));
    } catch (error) {
      setStatus(`phone check cancelled or failed: ${error.message}`);
    }
  }

  flash.addEventListener("click", run);
  checkButton.addEventListener("click", checkPhone);
  cancel.addEventListener("click", () => controller?.abort());
  confirm.addEventListener("change", refresh);
  deadMode.addEventListener("change", refresh);
  coreOnly.addEventListener("change", () => {
    if (preset) preset.value = coreOnly.checked ? "core-only" : "standard";
    applyPreset(coreOnly.checked ? "core-only" : "standard");
    refresh();
  });
  includeUda.addEventListener("change", () => {
    if (slotChecks.CNT1) slotChecks.CNT1.checked = includeUda.checked;
    refresh();
  });
  preset?.addEventListener("change", () => { applyPreset(preset.value); refresh(); });
  for (const [slot, el] of Object.entries(slotChecks)) {
    el?.addEventListener("change", () => {
      if (slot === "CNT1") includeUda.checked = el.checked;
      if (preset) preset.value = "custom";
      coreOnly.checked = Boolean(slotChecks.MCU?.checked && !slotChecks.PPM1?.checked && !slotChecks.PPM2?.checked && !slotChecks.CNT1?.checked && !slotChecks.ENO?.checked);
      refresh();
    });
  }
  $("#direct-files").addEventListener("change", refresh);
  refresh();
  preflight();
  if (navigator.usb) watchUsb();
  return { refresh, preflight };
}

if (typeof document !== "undefined" && document.querySelector("#direct-flash")) initDirectUi();
