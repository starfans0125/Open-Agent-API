import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const [action, file, next] = process.argv.slice(2);
const hold = () => new Promise(() => setInterval(() => {}, 60000));
if (action === 'hold') {
  const db = new DatabaseSync(path.join(path.dirname(file), '.oaa-profile-writer'));
  db.exec('BEGIN IMMEDIATE');
  process.send('held');
  await hold();
} else {
  let lostAclReceipts = 0;
  if (action === 'acl-ack-lost') {
    const exec = childProcess.execFile;
    childProcess.execFile = (program, args, options, callback) => {
      if (
        path.basename(program).toLowerCase() !== 'icacls.exe' ||
        !String(args[0]).includes('.oaa-profile-edit-')
      )
        return exec(program, args, options, callback);
      return exec(program, args, options, (error, stdout, stderr) => {
        if (!error) {
          lostAclReceipts++;
          error = Object.assign(new Error('ACL acknowledgement unavailable'), {
            code: 'ETIMEDOUT',
          });
        }
        callback(error, stdout, stderr);
      });
    };
    syncBuiltinESMExports();
  }
  if (['before-rename', 'lost-ack', 'failed-rename'].includes(action)) {
    const rename = fs.rename;
    fs.rename = async (source, target) => {
      if (path.basename(target) === path.basename(file)) {
        if (action === 'before-rename') {
          process.send('held');
          await hold();
        }
        if (action === 'lost-ack') await rename(source, target);
        throw Object.assign(new Error('Publication acknowledgement unavailable'), { code: 'EIO' });
      }
      return rename(source, target);
    };
    syncBuiltinESMExports();
  }
  const { replaceProfileConfig } = await import(
    pathToFileURL(path.resolve('dist/src/config/profile-update.js')).href
  );
  try {
    await replaceProfileConfig(file, '{"rev":0}\n', next);
    if (action === 'acl-ack-lost' && lostAclReceipts !== 2)
      throw new Error('Both native ACL updates must have completed');
    console.log('published');
  } catch (error) {
    if (error.code !== 'profile_config_conflict') throw error;
    console.log('conflict');
  }
}
