import { readFileSync } from "node:fs";

const licenseStatuses = new Set(["verified", "pending", "restricted", "unknown"]);
const acquisitionStatuses = new Set(["acquired", "remote_verified", "not_acquired", "synthetic"]);

function licenseStatus(row) {
  if (row.licenseStatus && licenseStatuses.has(row.licenseStatus)) return row.licenseStatus;
  const text = String(row.license ?? "").toLowerCase();
  if (text.includes("pending") || text.includes("unverified")) return "pending";
  if (text.includes("restricted") || text.includes("noncommercial") || text.includes("nc"))
    return "restricted";
  if (
    (text.includes("cc0") || text.includes("cc-by") || text.includes("mit")) &&
    row.licenseEvidence
  )
    return "verified";
  return "unknown";
}

function acquisitionStatus(row) {
  if (row.acquisitionStatus && acquisitionStatuses.has(row.acquisitionStatus))
    return row.acquisitionStatus;
  const status = String(row.status ?? "").toLowerCase();
  if (status.includes("synthetic")) return "synthetic";
  if (status.includes("aggregate_committed") || status.includes("acquired")) return "acquired";
  if (
    status.includes("metadata") ||
    status.includes("not_downloaded") ||
    status.includes("license_verified")
  )
    return "remote_verified";
  return "not_acquired";
}

export function normalizeCatalog(catalog) {
  if (!catalog || !Array.isArray(catalog.datasets))
    throw new Error("catalog datasets array is required");
  const ids = new Set();
  const datasets = catalog.datasets.map((row) => {
    if (!row || typeof row !== "object") throw new Error("invalid dataset record");
    const sourceUrl = row.sourceUrl ?? row.source;
    if (typeof sourceUrl !== "string" || !sourceUrl.startsWith("https://")) {
      throw new Error(`dataset ${row.id ?? "(unknown)"} source must be HTTPS`);
    }
    if (typeof row.id !== "string" || !row.id || ids.has(row.id))
      throw new Error("dataset id must be unique");
    ids.add(row.id);
    const limitations = row.limitations ?? (row.scope ? [row.scope] : []);
    if (!Array.isArray(limitations) || limitations.length === 0) {
      throw new Error(`dataset ${row.id} must declare limitations`);
    }
    return {
      id: row.id,
      title: row.title ?? row.id,
      sourceUrl,
      license: row.license ?? "unknown",
      licenseStatus: licenseStatus(row),
      acquisitionStatus: acquisitionStatus(row),
      fields: Array.isArray(row.fields) ? row.fields : [],
      allowedUse: row.allowedUse ?? catalog.defaultPolicy ?? "offline research only",
      version: row.version ?? row.commit ?? row.doi ?? catalog.reviewed ?? "unknown",
      sha256: row.sha256 ?? null,
      limitations
    };
  });
  return { ...catalog, datasets };
}

function main() {
  const path = process.argv[2] ?? "docs/research/datasets/open-dataset-catalog-2026-11-28.json";
  const catalog = JSON.parse(readFileSync(path, "utf8"));
  const normalized = normalizeCatalog(catalog);
  console.log(
    JSON.stringify(
      {
        ok: true,
        datasetCount: normalized.datasets.length,
        acquired: normalized.datasets.filter((row) => row.acquisitionStatus === "acquired").length,
        remoteVerified: normalized.datasets.filter(
          (row) => row.acquisitionStatus === "remote_verified"
        ).length,
        pendingLicense: normalized.datasets.filter((row) => row.licenseStatus === "pending").length,
        unknownLicense: normalized.datasets.filter((row) => row.licenseStatus === "unknown").length
      },
      null,
      2
    )
  );
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1].replaceAll("\\", "/")}`).href
) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "catalog check failed");
    process.exitCode = 1;
  }
}
