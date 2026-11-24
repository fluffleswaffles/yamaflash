import assert from "node:assert/strict";
import test from "node:test";
import {
  describeRapuLoaderCandidates, RAPU_ASIC_SELECTION_IDS, RAPU_FIRST_STAGE_SHA256, selectRapuFirstStage,
} from "../rapu-selection.js";

const decode = (text) => new Uint8Array(Buffer.from(text, "hex"));
function identity({ asic = RAPU_ASIC_SELECTION_IDS[0], root = "aa".repeat(16), asicSize = 16 } = {}) {
  const asicBytes = new Uint8Array(asicSize);
  asicBytes.set(decode(asic), asicSize - 8);
  const records = [[1, asicBytes], [0x12, new Uint8Array(20).fill(1)],
    [0x14, decode(root)], [0x15, new Uint8Array(8).fill(2)]];
  const raw = [0, records.length];
  for (const [tag, bytes] of records) raw.push(tag, bytes.length + 1, 0, ...bytes);
  raw[0] = raw.length;
  return Uint8Array.from(raw);
}
const candidate = (data, id = "explicit-local-candidate") => ({ id, data });

test("RAPU table uses exact eight-byte entries, unique and immutable", () => {
  assert.ok(Object.isFrozen(RAPU_ASIC_SELECTION_IDS));
  assert.ok(RAPU_ASIC_SELECTION_IDS.every((id) => /^[0-9a-f]{16}$/.test(id)));
  assert.equal(new Set(RAPU_ASIC_SELECTION_IDS).size, RAPU_ASIC_SELECTION_IDS.length);
  assert.equal(RAPU_ASIC_SELECTION_IDS.length, 25);
  assert.ok(RAPU_ASIC_SELECTION_IDS.includes("6003192102031104"));
  for (const asic of ["0203192102004000", "0003192101001203", "ffffffffffffffff", "0000000000000000"]) { assert.throws(() => selectRapuFirstStage(identity({ asic }), []), { code: "UNSUPPORTED_ASIC" }); }
});

test("standard candidates distinguish RAPU families without selecting a loader", () => {
  const e6 = describeRapuLoaderCandidates("600c192102031104");
  assert.equal(e6.secondbootFile, "RAPUv11_2nd.fg");
  assert.equal(e6.algorithmFile, "RAPUv11_XSR17_alg.fg");
  assert.equal(e6.loaderSelectionVerified, false);
  assert.equal(e6.uploadAuthorized, false);
  assert.equal(describeRapuLoaderCandidates("000c192103002107").algorithmFile, "RAPUv21_XSR17_alg.fg");
  assert.equal(describeRapuLoaderCandidates("0203192102004000"), null);
});

test("identity selection rejects incomplete, zero-root, ambiguous and unknown profiles", () => {
  assert.throws(() => selectRapuFirstStage(identity({ root: "00".repeat(16) }), []), { code: "IDENTITY" });
  const missing = identity(); missing[1] = 1;
  assert.throws(() => selectRapuFirstStage(missing, []), { code: "IDENTITY" });
  const trailing = Uint8Array.from([...identity(), 0]);
  assert.throws(() => selectRapuFirstStage(trailing, []), { code: "IDENTITY_PROFILE" });
  const limit = identity(); limit[0]--;
  assert.throws(() => selectRapuFirstStage(limit, []), { code: "IDENTITY_PROFILE" });
  const unknown = Uint8Array.from([...identity(), 0x99, 1, 0]);
  unknown[0] = unknown.length; unknown[1]++;
  assert.throws(() => selectRapuFirstStage(unknown, []), { code: "IDENTITY_PROFILE" });
});

test("a filename, caller-supplied hash or family flag cannot substitute for loader bytes", () => {
  const raw = identity();
  assert.throws(() => selectRapuFirstStage(raw, []), { code: "LOADER_REFERENCE" });
  assert.throws(() => selectRapuFirstStage(raw, [{id: "RAPU_1C.fg", data: new Uint8Array(100), sha256: RAPU_FIRST_STAGE_SHA256, family: "RAPU", verified: true,}]), { code: "LOADER_REFERENCE" });
  assert.throws(() => selectRapuFirstStage(raw, [candidate(new Uint8Array(1)), candidate(new Uint8Array(2))]), { code: "AMBIGUOUS" });
  assert.throws(() => selectRapuFirstStage(raw, [{}]), TypeError);
  assert.throws(() => selectRapuFirstStage(raw, null), TypeError);
});
