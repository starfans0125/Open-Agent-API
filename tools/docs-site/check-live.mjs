// Cloudflare Pages uses extensionless URLs and serves index.html at directory roots.
import { readFile } from 'node:fs/promises';
import { buildSite } from './site.mjs';

export async function checkPublished(expected, request = fetch) {
  const problems = [];
  const entries = expected.entries();
  async function worker() {
    for (const [file, content] of entries) {
      const route = file.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '');
      const url = new URL(route, 'https://openagentapi.pages.dev/');
      try {
        const response = await request(url, { signal: AbortSignal.timeout(20000) });
        if (!response.ok) {
          await response.body?.cancel();
          problems.push(`${file}: HTTP ${response.status}`);
        } else if ((await response.text()) !== content) {
          problems.push(`${file}: content differs`);
        }
      } catch (error) {
        problems.push(`${file}: ${error.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return problems;
}

if (import.meta.main) {
  const { files, copies } = await buildSite();
  for (const { from, to } of copies) {
    if (/\.(html|js|css|txt)$/.test(to)) files.set(to, await readFile(from, 'utf8'));
  }
  const problems = await checkPublished(files);
  console.log(`Checked ${files.size} live site files. Problems: ${problems.length}`);
  for (const problem of problems.sort()) console.error(problem);
  if (problems.length) process.exitCode = 1;
}
