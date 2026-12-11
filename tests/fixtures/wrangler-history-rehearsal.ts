export type DeploymentHistoryRow = {
  id: string;
  versions: { version_id: string; percentage: number }[];
};

/**
 * Test-only operator reconciliation for a Wrangler command with no structured
 * deployment acknowledgement. The direct API executor instead has a POST id.
 */
export function matchNewDeployment(
  before: readonly DeploymentHistoryRow[],
  after: readonly DeploymentHistoryRow[],
  approvedVersion: string,
): DeploymentHistoryRow | undefined {
  const prior = new Map(before.map(row => [row.id, row]));
  const current = new Map(after.map(row => [row.id, row]));
  if (prior.size !== before.length || current.size !== after.length) return undefined;
  for (const [id, row] of prior) {
    const observed = current.get(id);
    if (!observed || observed.versions.length !== row.versions.length ||
        !row.versions.every((version, i) => observed.versions[i]?.version_id === version.version_id &&
          observed.versions[i]?.percentage === version.percentage)) return undefined;
  }
  const added = after.filter(row => !prior.has(row.id));
  if (added.length !== 1 || added[0]?.versions.length !== 1) return undefined;
  const version = added[0].versions[0];
  return version?.version_id === approvedVersion && version.percentage === 100 ? added[0] : undefined;
}
