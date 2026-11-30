// Refuses deploy dispatches whose mode inputs contradict each other, before any approval, preflight or signer.
// `receipt_only` neither deploys nor publishes, so it cannot be combined with `apply` or `record_only`, and it
// needs the exact counterpart version. Every other combination keeps its documented meaning.
import { pathToFileURL } from 'node:url';

const flag = (value, name) => {
  if (value !== 'true' && value !== 'false') throw new Error(`Kitchen deploy mode: ${name} must be true or false`);
  return value === 'true';
};

export function requireDeployMode(env) {
  const apply = flag(env.APPLY, 'apply');
  const recordOnly = flag(env.RECORD_ONLY, 'record_only');
  const receiptOnly = flag(env.RECEIPT_ONLY, 'receipt_only');
  if (receiptOnly && apply) throw new Error('Kitchen deploy mode: receipt_only cannot be combined with apply');
  if (receiptOnly && recordOnly) throw new Error('Kitchen deploy mode: receipt_only cannot be combined with record_only');
  if (receiptOnly && !env.COUNTERPART_VERSION?.trim()) throw new Error('Kitchen deploy mode: receipt_only needs the exact engine_version');
  return receiptOnly ? 'receipt-only' : recordOnly ? 'record-recovery' : apply ? 'apply' : 'preflight';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(`Kitchen deploy mode: ${requireDeployMode(process.env)}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
