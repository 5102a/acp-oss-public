import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

export function assetEncoding(header: string | undefined): 'br' | 'gzip' | null {
  const weights = new Map((header ?? '').split(',').map(item => {
    const [name, ...parameters] = item.trim().toLowerCase().split(';');
    const quality = parameters.find(value => value.trim().startsWith('q='));
    const weight = quality === undefined ? 1 : Number(quality.trim().slice(2));
    return [name!, Number.isFinite(weight) && weight >= 0 && weight <= 1 ? weight : 0] as const;
  }));
  const br = weights.get('br') ?? weights.get('*') ?? 0, gzip = weights.get('gzip') ?? weights.get('*') ?? 0;
  return br > 0 && br >= gzip ? 'br' : gzip > 0 ? 'gzip' : null;
}

/** Only generated, versioned scripts and styles; HTML, credentials and API responses never enter this cache. */
export async function serveCompressedAsset(root: string, req: IncomingMessage, res: ServerResponse, next: () => void) {
  if (!['GET','HEAD'].includes(req.method ?? '') || req.headers.range) return next();
  let path: string;
  try { path = decodeURIComponent((req.url ?? '').split('?')[0]!); } catch { return next(); }
  if (!/^\/assets\/[\w.-]+-[\w-]{8}\.(js|css)$/.test(path)) return next();
  const encoding = assetEncoding(req.headers['accept-encoding']); if (!encoding) return next();
  const file = resolve(root, '.' + path + (encoding === 'br' ? '.br' : '.gz'));
  let size: number;
  try { size = (await stat(file)).size; } catch { return next(); }
  const etag = `"${path.slice(8)}-${encoding}"`;
  res.setHeader('Vary', 'Accept-Encoding'); res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');
  res.setHeader('Content-Encoding', encoding); res.setHeader('ETag', etag);
  if (req.headers['if-none-match'] === etag) { res.statusCode = 304; res.end(); return; }
  res.setHeader('Content-Length', size);
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = createReadStream(file); stream.on('error', error => res.destroy(error)); res.on('close', () => stream.destroy()); stream.pipe(res);
}

export function compressedAssets(): Plugin {
  let output = '';
  return {
    name: 'acp-compressed-assets',
    configResolved(config) { output = resolve(config.root, config.build.outDir); },
    async writeBundle(_options, bundle) {
      // Vite rewrites preload references during generateBundle; compress only the final bytes written to disk.
      await Promise.all(Object.values(bundle).filter(item => /\.(js|css)$/.test(item.fileName)).map(async item => {
        const file = resolve(output, item.fileName), bytes = await readFile(file); if (bytes.length < 1024) return;
        await Promise.all([
          writeFile(file + '.gz', gzipSync(bytes)),
          writeFile(file + '.br', brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })),
        ]);
      }));
    },
    configurePreviewServer(server) { server.middlewares.use((req, res, next) => { void serveCompressedAsset(output, req, res, next).catch(next); }); },
  };
}
