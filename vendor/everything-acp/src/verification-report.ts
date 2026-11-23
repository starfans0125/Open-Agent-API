import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, open, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { copyRecordedFile, readRegularJson } from './file-integrity.js';
import type { Verification } from './verify.js';

const hasCode = (error: unknown, code: string) => (error as NodeJS.ErrnoException)?.code === code;
async function requireVacant(path: string, message = 'Verification report already exists. No wrapper was started.') {
  try { await lstat(path); }
  catch (error) { if (hasCode(error,'ENOENT')) return; throw error; }
  throw new Error(message);
}

async function paths(path: string) {
  if (!path.trim()) throw new Error('Expected a non-empty report path.');
  const requested = resolve(path), parent = await realpath(dirname(requested));
  return {parent,final:join(parent,basename(requested)),claim:join(parent,`.${basename(requested)}.pending`)};
}

export async function withVerificationReport(path: string, run: (onLaunch: () => void) => Promise<Verification>): Promise<Verification> {
  const {final,claim} = await paths(path);
  await requireVacant(final);
  try { await mkdir(claim,{mode:0o700}); }
  catch (error) {
    if (hasCode(error,'EEXIST')) throw new Error(`Verification report is already reserved at ${claim}. No new wrapper was started.`);
    throw error;
  }
  const identity = await lstat(claim);
  async function confirmClaim() {
    const info = await lstat(claim);
    if (!info.isDirectory() || info.dev !== identity.dev || info.ino !== identity.ino) throw new Error('Verification report reservation changed.');
  }
  const partial = join(claim,'result.part'), ready = join(claim,'result.json'), metadata = join(claim,'complete.json');
  let launched = false, completed = false, saved = false;
  try {
    // Check no-replace publication support before allowing a potentially paid call.
    const probe = join(claim,'probe'), alias = join(claim,'probe.link');
    await writeFile(probe,'',{flag:'wx',mode:0o600});
    try { await link(probe,alias); await unlink(alias); } finally { await unlink(probe); }
    await requireVacant(final);
    const result = await run(() => { launched = true; });
    completed = true;
    await confirmClaim();
    const body = Buffer.from(JSON.stringify(result,null,2)+'\n');
    await writeFile(partial,body,{flag:'wx',mode:0o600,flush:true});
    await writeFile(metadata,JSON.stringify({formatVersion:1,bytes:body.length,sha256:createHash('sha256').update(body).digest('hex')})+'\n',
      {flag:'wx',mode:0o600,flush:true});
    await link(partial,ready); saved = true; await unlink(partial);
    await link(ready,final); // A concurrent file at the destination is never replaced.
    await unlink(ready).catch(() => {}); await unlink(metadata).catch(() => {}); await rmdir(claim).catch(() => {});
    return result;
  } catch (error) {
    if (completed) {
      throw new Error(saved ? `Could not publish the verification report. The complete result is at ${ready}. Do not repeat the task.`
        : `Verification returned but its report could not be saved. Inspect ${claim}; do not assume the task did not run.`,{cause:error});
    }
    if (launched) throw new Error(`Verification was interrupted after launch. Outcome unknown; reservation retained at ${claim}. No retry was attempted.`,{cause:error});
    await confirmClaim().then(() => rmdir(claim)).catch(() => {});
    throw error;
  }
}

const completion = z.object({formatVersion:z.literal(1),bytes:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  sha256:z.string().length(64).regex(/^[0-9a-f]+$/)}).strict();

/** Recover only a finished report, without removing the reservation or trusting executable code. */
export async function recoverVerificationReport(requested: string, destination: string) {
  const {claim} = await paths(requested), {final,parent} = await paths(destination);
  const rel = relative(claim,final);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+sep)) throw new Error('Choose a recovery destination outside the reservation.');
  await requireVacant(final,'Recovery destination already exists; no file was replaced.');
  const info = await lstat(claim).catch(() => undefined);
  if (!info?.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0)))
    throw new Error('Expected an owner-private verification report reservation.');
  let receipt;
  try { receipt = completion.parse(await readRegularJson(join(claim,'complete.json'),1024)); }
  catch { throw new Error('No valid completion record. Task outcome is not established by this reservation.'); }
  const staging = await mkdtemp(join(parent,'.eacp-report-recovery-')), copy = join(staging,'result');
  try {
    const handle = await open(copy,'wx',0o600);
    try { await copyRecordedFile(join(claim,'result.json'),handle,receipt); await handle.sync(); }
    finally { await handle.close(); }
    await link(copy,final);
    return {reportPath:final,bytes:receipt.bytes,sha256:receipt.sha256};
  } finally { await unlink(copy).catch(() => {}); await rmdir(staging).catch(() => {}); }
}
