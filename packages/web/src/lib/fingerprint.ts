/** `vpd_k3x9qm2a...` as `["vpd_k3x9", "qm2a", ...]`: the same grouping the server and the daemon print (wire 5.3). */
export function groupFingerprint(id: string): string[] {
  const i = id.indexOf("_");
  const prefix = i === -1 ? id : id.slice(0, i);
  const rest = i === -1 ? "" : id.slice(i + 1);
  const groups = rest.match(/.{1,4}/g) ?? [];
  return groups.length === 0 ? [id] : [`${prefix}_${groups[0]}`, ...groups.slice(1)];
}
