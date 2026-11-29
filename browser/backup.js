const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
const stamp = (date = new Date()) => date.toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
const sha256 = async (data) => {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

export function serializePm(dump) {
  if (!dump || dump.kind !== "pm") throw new TypeError("expected a PM dump");
  const lines = [];
  for (const field of dump.fields) {
    const rows = field.rows.filter((row) => !row.error);
    if (!rows.length) continue;
    lines.push(`[${field.field}]`);
    for (const row of rows) lines.push(`${row.record}=${hex(row.data ?? new Uint8Array())}`);
  }
  return `${lines.join("\n")}\n`;
}

export function serializePp(dump) {
  if (!dump || dump.kind !== "pp") throw new TypeError("expected a PP dump");
  const lines = [
    `[Product Profile ${dump.phone ?? "Nokia E6-00"}]`,
    "SETS 1",
    `ELEMENTS ${dump.items.length}`,
    "",
    "SET 1",
  ];
  for (const item of dump.items) lines.push(`${item.item} ${item.value}`);
  return `${lines.join("\n")}\n`;
}

export function parsePm(text) {
  if (typeof text !== "string") throw new TypeError("PM text must be a string");
  const fields = new Map();
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const header = /^\[(\d+)\]$/.exec(line);
    if (header) {
      current = Number(header[1]);
      if (!Number.isInteger(current) || current < 0 || current > 0xffff) throw new Error("PM field is outside uint16");
      fields.set(current, new Map());
      continue;
    }
    if (current === null) throw new Error("PM record appears before a field header");
    const match = /^(\d+)=(.*)$/.exec(line);
    if (!match) throw new Error(`invalid PM line: ${line}`);
    const record = Number(match[1]);
    if (!Number.isInteger(record) || record < 0 || record > 0xffff) throw new Error("PM record is outside uint16");
    if (match[2] === "ERROR") {
      fields.get(current).set(record, null);
      continue;
    }
    if (!/^(?:[0-9a-fA-F]{2})*$/.test(match[2])) throw new Error("PM record is not hexadecimal");
    fields.get(current).set(record, match[2] ? unhex(match[2]) : new Uint8Array());
  }
  return fields;
}

export function parsePp(text) {
  if (typeof text !== "string") throw new TypeError("PP text must be a string");
  const items = new Map();
  let inSet = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("[") || /^(SETS|ELEMENTS)\b/.test(trimmed)) continue;
    if (/^SET\s+\d+$/i.test(trimmed)) { inSet = true; continue; }
    const pair = /^(\d+)=(ERROR|\d+)$/.exec(trimmed);
    if (pair) {
      const item = Number(pair[1]);
      if (item < 0 || item > 254) throw new Error("PP item must be in the vendor range 0..254");
      if (pair[2] === "ERROR") { items.set(item, null); continue; }
      const value = Number(pair[2]);
      if (value > 0xff) throw new Error("PP value is outside a byte");
      items.set(item, value);
      continue;
    }
    const best = /^(\d+)\s+(\d+)$/.exec(trimmed);
    if (best) {
      const item = Number(best[1]), value = Number(best[2]);
      if (item < 0 || item > 254) throw new Error("PP item must be in the vendor range 0..254");
      if (value > 0xff) throw new Error("PP value is outside a byte");
      items.set(item, value);
      continue;
    }
    if (inSet && /^\d+\s+\d+$/.test(trimmed)) continue;
    throw new Error(`invalid PP line: ${line}`);
  }
  return items;
}

export function pmProblems(dump) {
  const problems = [];
  for (const field of dump.fields) {
    for (const row of field.rows) if (row.error) problems.push(`field ${field.field} record ${row.record}: ${row.error}`);
  }
  return problems;
}

export async function backupFiles(dump, { created = new Date() } = {}) {
  const time = stamp(created);
  if (dump.kind === "pm") {
    const text = serializePm(dump);
    const name = `${time}_pm.pm`;
    return [{
      name, text,
      meta: {
        kind: "pm", name, fields: dump.fields.length, records: dump.records,
        range: [dump.start, dump.stop], phone: dump.phone ?? null,
        complete: dump.complete ?? null, missing: dump.missing ?? [],
        coverage: dump.fields.map(({ field, count, captured, holes, errors, complete }) =>
          ({ field, count, captured, holes: holes.length, errors: errors.length, complete })),
        size: new TextEncoder().encode(text).length, sha256: await sha256(new TextEncoder().encode(text)),
        created: created.toISOString(),
      },
    }];
  }
  if (dump.kind === "pp") {
    const text = serializePp(dump);
    const name = `${time}_pp.pp`;
    return [{
      name, text,
      meta: {
        kind: "pp", name, items: dump.items.length, absent: dump.absent?.length ?? 0,
        errors: dump.errors?.length ?? 0, complete: dump.complete ?? null,
        range: [dump.first, dump.last], phone: dump.phone ?? null,
        size: new TextEncoder().encode(text).length, sha256: await sha256(new TextEncoder().encode(text)),
        created: created.toISOString(),
      },
    }];
  }
  if (dump.kind === "rpl") {
    const files = [];
    const certs = {};
    const stem = (key) => (key.replace(/_2nd$/, "").replace("R&D", "R_AND_D") + (key.endsWith("_2nd") ? "_2nd" : ""));
    for (const [key, data] of Object.entries(dump.certs)) {
      const name = `${stem(key)}.bin`;
      files.push({ name, data, meta: { key, size: data.length, sha256: await sha256(data) } });
      certs[key] = { file: name, size: data.length, sha256: await sha256(data) };
    }
    return [{
      name: `${time}_rpl.json`, text: `${JSON.stringify({ kind: "rpl", certs,
        empty: dump.empty ?? [], rows: dump.rows ?? null,
        created: created.toISOString(), phone: dump.phone ?? null }, null, 2)}\n`,
      meta: { kind: "rpl", certs, empty: dump.empty ?? [], rows: dump.rows ?? null,
        created: created.toISOString(), phone: dump.phone ?? null },
    }, ...files];
  }
  throw new TypeError("unknown backup kind");
}

export function mergeManifest(manifest, entries, created = new Date()) {
  const dumps = Array.isArray(manifest?.dumps) ? [...manifest.dumps] : [];
  for (const entry of entries) {
    if (!entry?.kind) continue;
    const exists = dumps.some((row) => row.kind === entry.kind && row.sha256 === entry.sha256);
    if (!exists) dumps.push(entry);
  }
  return { version: 1, updated: created.toISOString(), dumps };
}
