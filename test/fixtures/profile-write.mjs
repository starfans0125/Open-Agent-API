import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const [action, file, next] = process.argv.slice(2);
const hold = () => new Promise(() => setInterval(() => {}, 60000));
if (action === 'hold') {
  const db = new DatabaseSync(path.join(path.dirname(file), '.oaa-profile-writer'));
  db.exec('BEGIN IMMEDIATE');
  process.send('held');
  await hold();
} else {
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
    console.log('published');
  } catch (error) {
    if (error.code !== 'profile_config_conflict') throw error;
    console.log('conflict');
  }
}
