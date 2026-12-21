// What the page makes of the audit head it kept: pure, so a test can run it.
// `seen` is the record kept in IndexedDB ({first, seq, hash}), `chain` the
// check `/o/audit` returned, and `entryAt(seq)` fetches the entry at that seq.
// Returns the warning text, or "" when the head is consistent with the one kept.
async function auditHeadWarning(seen, chain, entryAt) {
  const head = chain && chain.head;
  if (!head || !seen) return "";
  if (seen.first && chain.first && seen.first !== chain.first) {
    return "The audit log starts with a different first entry than the one this browser read before.";
  }
  if (seen.seq > head.seq) {
    return `The audit log is shorter than when this browser last read it (entry ${seen.seq}, now ${head.seq}).`;
  }
  if (seen.seq === head.seq) {
    return seen.hash !== head.hash ? `The audit log's last entry (${seen.seq}) differs from the one this browser read before.` : "";
  }
  const then = await entryAt(seen.seq);
  return !then || then.hash !== seen.hash ? `Audit entry ${seen.seq} differs from the one this browser read before.` : "";
}
if (typeof module !== "undefined") module.exports = { auditHeadWarning };
