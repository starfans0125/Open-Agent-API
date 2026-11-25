import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const link = fs.link;
async function boundary(point) {
  if (point !== process.env.OAA_TEST_INIT_CUT) return;
  process.send({ point });
  await new Promise(() => setInterval(() => {}, 60_000));
}
fs.link = async (src, dest) => {
  const name = path.basename(dest);
  if (!['admin.token', 'config.json'].includes(name)) return link(src, dest);
  if (process.env.OAA_TEST_INIT_NO_LINKS === '1')
    throw Object.assign(new Error('Test volume does not support links'), { code: 'ENOTSUP' });
  await boundary('before:' + name);
  await link(src, dest);
  await boundary('after:' + name);
};
syncBuiltinESMExports();
