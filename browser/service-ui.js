import { clearQuarantine, requestNokiaDevice } from "./webusb.js";
import { IsiSession, dumpPm, dumpPp, restorePm, restorePp } from "./isi.js";
import { backupFiles, mergeManifest, parsePm, parsePp } from "./backup.js";
import { isBootProductId, phonetRoute, profileForDevice, rebootFromSymbian } from "./symbian-reboot.js";
import { dumpRplBootMode, rebootFromDeadMode } from "./flash-engine.js";
import { loadRapuLoaders, saveFile } from "./direct-ui.js";

const $ = (selector) => document.querySelector(selector);
const encoder = new TextEncoder();

function hasPhonetRoute(device) {
  try {
    phonetRoute(device);
    return true;
  } catch {
    return false;
  }
}

async function pickServiceDevice(usb = navigator.usb, { allowBoot = false } = {}) {
  const granted = await usb.getDevices();
  const existing = granted.find((device) =>
    device.vendorId === 0x0421 && !isBootProductId(device.productId) && hasPhonetRoute(device))
    ?? (allowBoot ? granted.find((device) => device.vendorId === 0x0421 && device.productId === 0x0106) : null);
  const device = existing ?? await requestNokiaDevice({ usb });
  if (!allowBoot && isBootProductId(device.productId)) {
    const pid = device.productId.toString(16).padStart(4, "0");
    throw new Error(`phone is in boot/flash mode (0421:${pid}). Click Normal/Local/Test mode to reboot it, or use Backup RPL / Flash`);
  }
  return device;
}

async function openServiceIsi(usb = navigator.usb, { signal } = {}) {
  const device = await pickServiceDevice(usb);
  clearQuarantine(device);
  const profile = profileForDevice(device);
  const session = await IsiSession.open(device, { usb, profile, signal });
  return { device, profile, session };
}

async function saveBackupSet(dumps) {
  const saved = [];
  let manifest = { dumps: [] };
  for (const dump of dumps) {
    const files = await backupFiles(dump);
    for (const file of files) saveFile(file.name, file.text ?? file.data);
    saved.push(...files);
    manifest = mergeManifest(manifest, files.map((file) => file.meta));
  }
  saveFile("manifest.json", encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`));
  return saved;
}

export function initServiceUi() {
  const serviceStatus = $("#service-status");
  const serviceResult = $("#service-result");
  const backupStatus = $("#backup-status");
  const backupLog = $("#backup-log");
  if (!serviceStatus || !backupStatus) return null;

  let controller = null;

  const busyButtons = [
    "#service-info", "#service-mode-normal", "#service-mode-local", "#service-mode-test", "#service-mode-flash",
    "#backup-full", "#backup-pm", "#backup-pp", "#backup-rpl-boot",
    "#restore-preview", "#restore-write",
  ];
  const restoreFile = $("#restore-file");
  const restoreConsent = $("#restore-consent");
  const cancelService = $("#service-cancel");
  const cancelBackup = $("#backup-cancel");
  const bootContinue = $("#backup-boot-continue");
  const serviceBootContinue = $("#service-boot-continue");

  function refresh() {
    const busy = Boolean(controller);
    for (const sel of busyButtons) {
      const el = $(sel);
      if (el) el.disabled = busy;
    }
    const hasFile = Boolean(restoreFile?.files?.length);
    if ($("#restore-preview")) $("#restore-preview").disabled = busy || !hasFile;
    if ($("#restore-write")) $("#restore-write").disabled = busy || !hasFile || !restoreConsent?.checked;
    if (restoreFile) restoreFile.disabled = busy;
    if (restoreConsent) restoreConsent.disabled = busy;
    if (cancelService) cancelService.disabled = !busy;
    if (cancelBackup) cancelBackup.disabled = !busy;
  }

  function logBackup(line) {
    if (!backupLog) return;
    backupLog.textContent = backupLog.textContent ? `${backupLog.textContent}\n${line}` : line;
  }

  async function withController(statusEl, fn) {
    if (controller) return;
    controller = new AbortController();
    refresh();
    try {
      await fn(controller.signal);
    } catch (error) {
      statusEl.textContent = error.name === "AbortError" ? "operation cancelled" : `error: ${error.message}`;
    } finally {
      controller = null;
      refresh();
    }
  }

  function selectBootPhone(prompt, signal, { statusEl = backupStatus, buttonEl = bootContinue } = {}) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        buttonEl.hidden = true;
        buttonEl.removeEventListener("click", onClick);
        signal.removeEventListener("abort", onAbort);
      };
      const onClick = async () => {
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
      statusEl.textContent = prompt;
      buttonEl.hidden = false;
      buttonEl.disabled = false;
      buttonEl.addEventListener("click", onClick);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  $("#service-info")?.addEventListener("click", () => withController(serviceStatus, async (signal) => {
    serviceStatus.textContent = "connecting to phone…";
    const { device, session } = await openServiceIsi(navigator.usb, { signal });
    try {
      serviceStatus.textContent = "reading phone info…";
      const info = await session.readInfo({ signal });
      const out = {
        usb: `0421:${device.productId.toString(16).padStart(4, "0")}`,
        productName: device.productName ?? null,
        ...info,
      };
      serviceResult.textContent = JSON.stringify(out, null, 2);
      serviceStatus.textContent = `${info.phoneName ?? device.productName ?? "Nokia"} (${info.mode ?? "unknown mode"})`;
    } finally {
      await session.close().catch(() => {});
    }
  }));

  async function runDeadModeReboot(initialDevice, mode, signal) {
    serviceStatus.textContent = "loading RAPU boot loaders…";
    const template = await fetch("./loaders/rapu-boot-template.json").then((r) => {
      if (!r.ok) throw new Error("cannot load RAPU boot template");
      return r.json();
    });
    const loaders = await loadRapuLoaders(template);
    const pickDead = (prompt) => selectBootPhone(prompt, signal, {
      statusEl: serviceStatus, buttonEl: serviceBootContinue,
    });
    let device = initialDevice ?? await pickDead(
      `put the phone into 0421:0106 dead/flash mode, click Continue, and select it to reboot into ${mode} mode`,
    );
    let report;
    for (let attempt = 0; ; attempt++) {
      try {
        report = await rebootFromDeadMode({
          device, mode, loaders, template, usb: navigator.usb, signal,
          selectDevice: () => pickDead("boot loader uploaded, click Continue and select the restarted 0421:0106 device"),
          onProgress: (row) => {
            if (row.step === "boot-loader") serviceStatus.textContent = "uploading RAPU boot loader…";
            else if (row.step === "media-poll") serviceStatus.textContent = "opening ADL media session…";
            else if (row.step === "restart-ack") serviceStatus.textContent = `sent ${mode} mode restart, waiting for phone…`;
          },
        });
        break;
      } catch (error) {
        if (error.code !== "OPEN" || attempt >= 3 || !/disconnected/i.test(error.message)) throw error;
        device = await pickDead("phone disconnected before opening 0421:0106, put it in dead mode, click Continue, and select it again");
      }
    }
    serviceResult.textContent = JSON.stringify(report, null, 2);
    const r = report.restart ?? {};
    if (r.flashMode) {
      serviceStatus.textContent = `sent ${mode} mode restart, but phone returned to 0421:0106 flash mode`;
    } else if (r.booted || r.serviceMode) {
      serviceStatus.textContent = `phone rebooted from dead mode into ${mode} mode`;
    } else if (r.disconnected) {
      serviceStatus.textContent = `sent ${mode} mode restart and phone disconnected to reboot. Check its screen`;
    } else {
      serviceStatus.textContent = `sent ${mode} mode restart command`;
    }
  }

  for (const [id, mode] of [
    ["#service-mode-normal", "normal"],
    ["#service-mode-local", "local"],
    ["#service-mode-test", "test"],
  ]) {
    $(id)?.addEventListener("click", () => withController(serviceStatus, async (signal) => {
      serviceStatus.textContent = `switching phone to ${mode} mode…`;
      const device = await pickServiceDevice(navigator.usb, { allowBoot: true });
      if (isBootProductId(device.productId)) {
        await runDeadModeReboot(device, mode, signal);
        return;
      }
      clearQuarantine(device);
      const profile = profileForDevice(device);
      const session = await IsiSession.open(device, { usb: navigator.usb, profile, signal });
      try {
        const reply = await session.setMode(mode, { signal });
        serviceResult.textContent = JSON.stringify({ requested: mode, ...reply }, null, 2);
        serviceStatus.textContent = reply.ok
          ? `phone accepted ${mode} mode. If USB reconnected, click a service button to select it`
          : `phone returned status ${reply.status} for ${mode} mode`;
      } finally {
        await session.close().catch(() => {});
      }
    }));
  }

  $("#service-mode-flash")?.addEventListener("click", () => withController(serviceStatus, async (signal) => {
    serviceStatus.textContent = "connecting to phone to reboot into flash mode…";
    const device = await pickServiceDevice(navigator.usb);
    clearQuarantine(device);
    const profile = profileForDevice(device) ?? {
      vendorId: 0x0421, normalProductId: device.productId, romProductId: 0x0106,
      modeReplyId: 0x20, symbianState: 7, route: null,
    };
    const route = phonetRoute(device, profile);
    const report = await rebootFromSymbian(device, route, { usb: navigator.usb, signal, profile });
    serviceResult.textContent = JSON.stringify(report, null, 2);
    serviceStatus.textContent = "reboot command sent, phone disconnected for 0421:0106 flash mode";
  }));

  function pmRange() {
    const start = Math.max(0, Math.min(0xffff, Number($("#backup-pm-start")?.value ?? 0) | 0));
    const stop = Math.max(start, Math.min(0xffff, Number($("#backup-pm-stop")?.value ?? 999) | 0));
    return { start, stop };
  }

  $("#backup-pm")?.addEventListener("click", () => withController(backupStatus, async (signal) => {
    backupLog.textContent = "";
    const { start, stop } = pmRange();
    backupStatus.textContent = `backing up PM fields ${start}..${stop}…`;
    const { session } = await openServiceIsi(navigator.usb, { signal });
    try {
      const pm = await dumpPm(session, {
        start, stop, signal,
        onProgress: ({ field, records }) => { backupStatus.textContent = `PM field ${field}/${stop} (${records} records)`; },
      });
      const files = await saveBackupSet([pm]);
      logBackup(`PM saved: ${pm.fields.length} fields, ${pm.records} records`);
      backupStatus.textContent = `PM backup saved (${files.length} files + manifest.json)`;
    } finally {
      await session.close().catch(() => {});
    }
  }));

  $("#backup-pp")?.addEventListener("click", () => withController(backupStatus, async (signal) => {
    backupLog.textContent = "";
    backupStatus.textContent = "backing up PP (0..254)…";
    const { session } = await openServiceIsi(navigator.usb, { signal });
    try {
      const pp = await dumpPp(session, {
        first: 0, last: 254, signal,
        onProgress: ({ item, items }) => { backupStatus.textContent = `PP item ${item}/254 (${items} present)`; },
      });
      const files = await saveBackupSet([pp]);
      logBackup(`PP saved: ${pp.items.length} items (${pp.absent.length} absent, ${pp.errors.length} errors)`);
      backupStatus.textContent = `PP backup saved (${files.length} files + manifest.json)`;
    } finally {
      await session.close().catch(() => {});
    }
  }));

  $("#backup-rpl-boot")?.addEventListener("click", () => withController(backupStatus, async (signal) => {
    backupLog.textContent = "";
    backupStatus.textContent = "loading RAPU boot loaders…";
    const template = await fetch("./loaders/rapu-boot-template.json").then((r) => {
      if (!r.ok) throw new Error("cannot load RAPU boot template");
      return r.json();
    });
    const loaders = await loadRapuLoaders(template);
    const device = await selectBootPhone("put the phone into 0421:0106 boot mode (dead mode or 'Reboot to flash mode'), click Continue, and select it", signal);
    const banks = $("#backup-rpl-ape")?.checked ? ["CMT", "APE"] : ["CMT"];
    const rpl = await dumpRplBootMode({
      device, loaders, template, usb: navigator.usb, signal, banks,
      selectDevice: () => selectBootPhone("boot loader uploaded; click Continue and select the restarted 0421:0106 device", signal),
      onProgress: (row) => {
        if (row.step === "boot-loader") backupStatus.textContent = "uploading RAPU boot loader…";
        else if (row.step === "rpl-cert") {
          const line = `${row.bank} ${row.key}: ${row.empty ? "absent" : `${row.size} bytes`}`;
          backupStatus.textContent = line;
          logBackup(line);
        }
      },
    });
    const files = await saveBackupSet([rpl]);
    backupStatus.textContent = `boot-mode RPL backup saved (${Object.keys(rpl.certs).length} certificates, ${files.length} files)`;
  }));

  $("#backup-full")?.addEventListener("click", () => withController(backupStatus, async (signal) => {
    backupLog.textContent = "";
    const { start, stop } = pmRange();
    const dumps = [];
    const { session } = await openServiceIsi(navigator.usb, { signal });
    try {
      backupStatus.textContent = `backup (1/2): PM ${start}..${stop}…`;
      const pm = await dumpPm(session, {
        start, stop, signal,
        onProgress: ({ field, records }) => { backupStatus.textContent = `PM ${field}/${stop} (${records} records)`; },
      });
      dumps.push(pm);
      logBackup(`PM: ${pm.fields.length} fields, ${pm.records} records`);

      backupStatus.textContent = "backup (2/2): PP 0..254…";
      const pp = await dumpPp(session, {
        first: 0, last: 254, signal,
        onProgress: ({ item, items }) => { backupStatus.textContent = `PP ${item}/254 (${items} present)`; },
      });
      dumps.push(pp);
      logBackup(`PP: ${pp.items.length} items (${pp.absent.length} absent, ${pp.errors.length} errors)`);
    } finally {
      await session.close().catch(() => {});
    }
    logBackup("RPL certificates require boot mode - use 'Backup RPL (boot mode)' for a read-only certificate backup");
    const files = await saveBackupSet(dumps);
    backupStatus.textContent = `PM + PP backup saved (${files.length} files + manifest.json)`;
  }));

  async function runRestore(dryRun, signal) {
    const file = restoreFile?.files?.[0];
    if (!file) throw new Error("choose a .pm or .pp backup file first");
    const text = await file.text();
    const isPp = /\.pp$/i.test(file.name) || /^\[Product Profile/m.test(text);
    const parsed = isPp ? parsePp(text) : parsePm(text);
    backupLog.textContent = "";
    if (dryRun) {
      const summary = isPp
        ? `dry-run PP: ${parsed.size} items parsed from ${file.name}`
        : `dry-run PM: ${parsed.size} fields (${[...parsed.values()].reduce((n, m) => n + m.size, 0)} records) parsed from ${file.name}`;
      logBackup(summary);
      backupStatus.textContent = `${summary}. Ready to write.`;
      return;
    }
    if (!window.confirm(`Write ${file.name} to the connected phone? Keep the cable connected.`)) {
      backupStatus.textContent = "restore cancelled";
      return;
    }
    const { session } = await openServiceIsi(navigator.usb, { signal });
    try {
      const res = isPp
        ? await restorePp(session, parsed, {
          signal, dryRun: false, readBack: true,
          onProgress: (row) => { backupStatus.textContent = `restoring PP item ${row.item}`; },
        })
        : await restorePm(session, parsed, {
          signal, dryRun: false, readBack: true,
          onProgress: (row) => { backupStatus.textContent = `restoring PM [${row.field}] #${row.record}`; },
        });
      logBackup(JSON.stringify(res));
      backupStatus.textContent = res.failed
        ? `restore stopped after error (${res.written} written, ${res.failed} failed)`
        : `restore complete (${res.written} written, ${res.skipped} skipped, read-back verified)`;
    } finally {
      await session.close().catch(() => {});
    }
  }

  $("#restore-preview")?.addEventListener("click", () => withController(backupStatus, (signal) => runRestore(true, signal)));
  $("#restore-write")?.addEventListener("click", () => withController(backupStatus, (signal) => runRestore(false, signal)));
  cancelService?.addEventListener("click", () => controller?.abort());
  cancelBackup?.addEventListener("click", () => controller?.abort());
  restoreFile?.addEventListener("change", refresh);
  restoreConsent?.addEventListener("change", refresh);
  refresh();
  return { refresh };
}

if (typeof document !== "undefined" && document.querySelector("#service-info")) initServiceUi();
