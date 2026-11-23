import { createServer, type IncomingMessage } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { z } from 'zod';
import { compileManifest, inspectKernel } from './kernel.js';
import { LocalAssetsRequired, packageWebManifest } from './generate.js';

const assets = new Map<string, [string, string]>([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']],
]);
for (const name of ['download', 'file-input', 'play', 'package', 'file-json-2', 'activity']) {
  assets.set('/icons/' + name + '.svg', ['lucide/icons/' + name + '.svg', 'image/svg+xml']);
}
const limit = 1_048_576;
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function manifestBody(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new HttpError(415, 'Expected application/json.');
  const tooLarge = () => new HttpError(413, 'Manifest exceeds the 1 MiB workbench limit.');
  if (Number(req.headers['content-length']) > limit) throw tooLarge();
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    return compileManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
  } catch (error) {
    throw new HttpError(400, (error instanceof z.ZodError ? z.prettifyError(error) :
      error instanceof Error ? error.message : 'Invalid manifest.').slice(0, 2048));
  }
}

export async function startWorkbench(port: number, output: string) {
  const root = resolve(output), build = await inspectKernel();
  const pages = new Map(await Promise.all([...assets].map(async ([route, [file, mime]]) =>
    [route as string, { mime, body: await readFile(new URL('./web/' + file, import.meta.url)) }] as const)));
  let origin = '', generating = false;
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    try {
      if ('http://' + req.headers.host !== origin) throw new HttpError(403, 'Unexpected host.');
      const path = req.url ?? '', asset = pages.get(path);
      if (req.method === 'GET' && asset) {
        res.writeHead(200, { 'Content-Type': asset.mime }); res.end(asset.body); return;
      }
      if (req.method === 'GET' && path === '/api/kernel') {
        json(200, { version: build.packageVersion, grammar: build.grammarVersion, fingerprint: build.kernelFingerprint,
          files: build.files.length, outputRoot: root }); return;
      }
      if (!['/api/compile', '/api/generate'].includes(path)) throw new HttpError(404, 'Not found.');
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); throw new HttpError(405, 'Expected POST.'); }
      if (req.headers.origin !== origin) throw new HttpError(403, 'Same-origin browser request required.');
      const compiled = await manifestBody(req);
      if (path === '/api/compile') { json(200, compiled); return; }
      if (generating) throw new HttpError(409, 'Another package is being generated. Try again after it completes.');
      generating = true;
      try {
        const result = await packageWebManifest(compiled.manifest, root);
        json(201, { directory: result.directory, entry: result.entry, configFingerprint: compiled.configFingerprint, recordSha256: result.recordSha256 });
      } finally { generating = false; }
    } catch (error) {
      if (error instanceof HttpError) {
        // Drain without buffering. Closing during an upload can reset the
        // socket before the browser sees the structured 4xx response.
        if (!req.complete) req.resume();
        json(error.status, { error: error.message });
      } else if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        json(409, { error: 'A package with this ID already exists. Choose a new manifest ID.' });
      } else if (error instanceof LocalAssetsRequired) {
        json(422, { error: error.message });
      } else json(500, { error: 'Package generation failed. Check the output directory and runtime with the CLI.' });
    }
  });
  server.maxConnections = 32;
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing workbench address.');
  origin = 'http://127.0.0.1:' + address.port;
  return { url: origin, close: () => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())) };
}
