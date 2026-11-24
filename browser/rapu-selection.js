import { sha256 } from "@noble/hashes/sha2.js";
import { parseRapuRomIdentity } from "./rapu-identity.js";
import { prepareRapuLoader, planRapuFirstStage } from "./rapu-loader.js";

const tables = [
  "0003192103002107000C1921030021070003192103012107000C192103012107000C1921030221070003192103022107400C1921030221074003192103022107",
  "000C1921030321080003192103032108400C19210303210840031921030321080003192103042108400C19210304210800031921030421084003192103042108",
  "4003192102001104400C1921020011046003192102001104600C1921020011046003192102011104600C1921020111046003192102021104600C1921020211046003192102031104600C192102031104",
];
export const RAPU_ASIC_SELECTION_IDS = Object.freeze(
  [...new Set(tables.flatMap((table) => table.toLowerCase().match(/.{16}/g)))].sort(),
);
const supported = new Set(RAPU_ASIC_SELECTION_IDS);
const v11 = new Set(tables[2].toLowerCase().match(/.{16}/g));

export function describeRapuLoaderCandidates(asicSelectionId) {
  if (!supported.has(asicSelectionId)) return null;
  const family = v11.has(asicSelectionId) ? "RAPUv11" : "RAPUv21";
  return {
    family, asicSelectionId,
    secondbootFile: `${family}_2nd.fg`, algorithmFile: `${family}_XSR17_alg.fg`,
    scope: "standard Flash directory; ASIC-only candidates",
    flashIdVerified: false, loaderSelectionVerified: false, uploadAuthorized: false,
  };
}

export const RAPU_FIRST_STAGE_SHA256 = "355bf6ee81fa1bd444be15be0e817acc9e6fe94ab4b86bddeec83aa7703ed218";
const hex = (data) => Array.from(data, (byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));

export class RapuSelectionError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "RapuSelectionError";
    this.code = code;
  }
}
const fail = (message, code) => { throw new RapuSelectionError(message, code); };

export function selectRapuFirstStage(rawIdentity, candidates) {
  const report = parseRapuRomIdentity(rawIdentity);
  if (!report.identityComplete || !report.nonzeroRootIdentifier) fail("incomplete ROM identity or all-zero root identifier", "IDENTITY");

  if (report.trailingHex || report.bytesConsumed !== report.iterationLimit || report.records.some((record) => !record.known)) fail("unsupported ROM envelope or unknown identity fields", "IDENTITY_PROFILE");
  const { asicSelectionId, rootIdentifier } = report.identity;
  if (!supported.has(asicSelectionId)) fail("ASIC is not in the recovered RAPU table", "UNSUPPORTED_ASIC");
  if (!Array.isArray(candidates)) throw new TypeError("candidates must be an array");
  const labels = new Set(), matches = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.id !== "string" || !candidate.id || !(candidate.data instanceof Uint8Array)) throw new TypeError("invalid loader candidate");
    if (labels.has(candidate.id)) fail("duplicate loader candidate label", "AMBIGUOUS");
    labels.add(candidate.id);

    const data = candidate.data.slice();
    if (hex(sha256(data)) === RAPU_FIRST_STAGE_SHA256) matches.push({ id: candidate.id, data });
  }
  if (!matches.length) fail("no recognized decrypted RAPU_1C reference", "LOADER_REFERENCE");
  if (matches.length !== 1) fail("multiple matching RAPU loaders", "AMBIGUOUS");
  const selected = matches[0];
  let prepared;
  try { prepared = prepareRapuLoader(selected.data, unhex(rootIdentifier)); }
  catch (error) { fail(`root-specific loader preparation failed: ${error.message}`, "ROOT_PATCH"); }
  return {
    candidateId: selected.id, family: "RAPU", asicSelectionId, rootIdentifier,
    referenceSha256: RAPU_FIRST_STAGE_SHA256,
    staticConstraintsSatisfied: true, identityReport: report, prepared,
    plan: planRapuFirstStage(prepared.body),
    standardLoaderCandidates: describeRapuLoaderCandidates(asicSelectionId),
    offlineOnly: true, hardwareVerified: false, romResponseVerified: false,
    loaderSelectionVerified: false, firmwareCompatibilityVerified: false,
    secureBootAcceptanceVerified: false, uploadAuthorized: false, flashVerified: false,
  };
}
