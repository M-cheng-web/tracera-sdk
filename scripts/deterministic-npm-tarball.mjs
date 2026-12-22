import { readFile, writeFile } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";

const tarBlockBytes = 512;
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
];

function readTarString(buffer, start, length) {
  const end = buffer.indexOf(0, start);
  return buffer
    .subarray(start, end === -1 || end > start + length ? start + length : end)
    .toString("utf8");
}

function readTarSize(header) {
  const value = readTarString(header, 124, 12).trim();
  if (!/^[0-7]+$/u.test(value)) {
    throw new Error("TRACERA_CANDIDATE_TAR_SIZE_INVALID");
  }
  return Number.parseInt(value, 8);
}

function findTarEntry(buffer, target) {
  for (let offset = 0; offset + tarBlockBytes <= buffer.length; ) {
    const header = buffer.subarray(offset, offset + tarBlockBytes);
    if (header.every((value) => value === 0)) break;
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const entry = prefix ? `${prefix}/${name}` : name;
    const size = readTarSize(header);
    const dataOffset = offset + tarBlockBytes;
    if (entry === target) return { dataOffset, size };
    offset =
      dataOffset + Math.ceil(size / tarBlockBytes) * tarBlockBytes;
  }
  throw new Error(`TRACERA_CANDIDATE_TAR_ENTRY_MISSING:${target}`);
}

function compareKeys(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sortRecord(value) {
  if (!value || Array.isArray(value) || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => compareKeys(left, right)),
  );
}

async function normalizeCandidateTarball(file) {
  const archive = await readFile(file);
  const tar = gunzipSync(archive);
  const entry = findTarEntry(tar, "package/package.json");
  const manifest = JSON.parse(
    tar.subarray(entry.dataOffset, entry.dataOffset + entry.size).toString("utf8"),
  );
  for (const field of dependencyFields) {
    if (field in manifest) manifest[field] = sortRecord(manifest[field]);
  }
  const normalizedManifest = Buffer.from(
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  if (normalizedManifest.length !== entry.size) {
    throw new Error(
      `TRACERA_CANDIDATE_MANIFEST_SIZE_CHANGED:${entry.size}:${normalizedManifest.length}:${file}`,
    );
  }
  normalizedManifest.copy(tar, entry.dataOffset);
  await writeFile(file, gzipSync(tar, { level: 9, mtime: 0 }), {
    mode: 0o644,
  });
}

export { normalizeCandidateTarball };
