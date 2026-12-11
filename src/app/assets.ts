/** 附件导入及内部资源协议，校验资源位置并交给 worker 登记。 */
import { t } from '../core/i18n';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { webImageUrl } from '../core/web-image';
import type { Asset } from '../core/model';

type RequestDatabase = <T>(action: string, payload: unknown) => Promise<T>;
export type IncomingAttachment = { path?: string; name: string; bytes?: Uint8Array };

export async function importAttachments(
  dataDir: string,
  files: IncomingAttachment[],
  call: RequestDatabase,
): Promise<Asset[]> {
  const imported: Asset[] = [];
  for (const file of files) {
    if (file.path) {
      imported.push(await call<Asset>('importAsset', { path: file.path }));
      continue;
    }
    if (!file.bytes || file.bytes.byteLength > 200 * 1024 * 1024) throw Error(t('附件过大。'));
    const incoming = resolve(dataDir, '.incoming');
    await mkdir(incoming, { recursive: true });
    const temporary = await mkdtemp(join(incoming, 'asset-'));
    const path = join(temporary, basename(file.name) || 'attachment');
    try {
      await writeFile(path, file.bytes);
      imported.push(await call<Asset>('importAsset', { path }));
    } finally {
      if (dirname(temporary) === incoming) await rm(temporary, { recursive: true, force: true });
    }
  }
  return imported;
}

const maxWebImageBytes = 20 * 1024 * 1024;
let webImageProxy: unknown;

function fetchWebImage(url: URL, options: RequestInit) {
  const proxy = process.env.KASANERI_WEB_IMAGE_PROXY;
  if (!proxy) return fetch(url, options);
  const undici = createRequire(__filename)('undici') as {
    ProxyAgent: new (uri: string) => unknown;
    fetch: (u: URL, o: unknown) => Promise<Response>;
  };
  webImageProxy ??= new undici.ProxyAgent(proxy);
  return undici.fetch(url, { ...options, dispatcher: webImageProxy });
}

export async function readWebImage(source: unknown): Promise<IncomingAttachment> {
  try {
    if (typeof source !== 'string') throw Error();
    let bytes: Buffer;
    if (source.startsWith('data:')) {
      if (source.length > Math.ceil(maxWebImageBytes / 3) * 4 + 64) throw Error();
      const match = /^data:image\/(?:png|jpeg|webp|gif|avif);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(source);
      if (!match) throw Error();
      bytes = Buffer.from(match[1], 'base64');
    } else {
      if (source.length > 16384) throw Error();
      const url = webImageUrl(source);
      if (!url) throw Error();

      let currentUrl = url;
      let response: Response | null = null;
      for (let hop = 0; hop < 5; hop++) {
        response = await fetchWebImage(currentUrl, {
          redirect: 'manual',
          credentials: 'omit',
          headers: {
            'User-Agent': 'Kasaneri (desktop image attachment)',
            Accept: 'image/*,*/*;q=0.8',
          },
          signal: AbortSignal.timeout(15000),
        });
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          await response.body?.cancel();
          if (!location) throw Error();
          const nextUrl = webImageUrl(new URL(location, currentUrl).toString());
          if (!nextUrl) throw Error();
          currentUrl = nextUrl;
          continue;
        }
        break;
      }
      if (!response || !response.body) throw Error();
      if (
        !response.ok ||
        !/^image\//i.test(response.headers.get('content-type') || '') ||
        Number(response.headers.get('content-length')) > maxWebImageBytes
      ) {
        await response.body.cancel();
        throw Error();
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])) {
        size += chunk.length;
        if (size > maxWebImageBytes) throw Error();
        chunks.push(chunk);
      }
      bytes = Buffer.concat(chunks, size);
    }
    if (!bytes.length || bytes.length > maxWebImageBytes) throw Error();
    const image = sharp(bytes, { limitInputPixels: 40_000_000 });
    const { format } = await image.metadata();

    if (format === 'svg' && typeof source === 'string' && webImageUrl(source)?.hostname.endsWith('.wikimedia.org')) {
      const png = await image.resize(2048, 2048, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
      if (png.length > maxWebImageBytes) throw Error();
      return { name: 'web-image.png', bytes: png };
    }
    const extension = format === 'heif' ? 'avif' : format;
    if (!extension || !['png', 'jpeg', 'webp', 'gif', 'avif'].includes(extension)) throw Error();
    return { name: 'web-image.' + extension, bytes };
  } catch {
    throw Error(t('无法读取网页图片，请下载后拖入或复制图片后粘贴。'));
  }
}

export function assetHandler(getLibraryDir: string | (() => string), call: RequestDatabase) {
  const resolveDir = typeof getLibraryDir === 'function' ? getLibraryDir : () => getLibraryDir;
  return async (request: Request): Promise<Response> => {
    try {
      const libraryDir = resolveDir();
      const url = new URL(request.url),
        id = url.pathname.slice(1);
      if (!/^[a-f0-9]{64}$/.test(id)) return new Response('Invalid attachment', { status: 404 });
      const asset = await call<Asset | undefined>('asset', { id });
      if (!asset) return new Response('Attachment missing', { status: 404 });
      let file = join(libraryDir, 'assets', asset.relativePath),
        mime = asset.mime;
      if (url.searchParams.has('preview') && asset.mime.startsWith('image/')) {
        try {
          const preview = await call<{ relativePath: string; mime: string }>('preview', {
            id,
            bound: Number(url.searchParams.get('preview')),
          });

          const candidate = join(libraryDir, preview.relativePath);
          if (existsSync(candidate)) {
            file = candidate;
            mime = preview.mime;
          }
        } catch {}
      }
      const size = (await stat(file)).size;
      const headers: Record<string, string> = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=86400',
      };
      const range = request.headers.get('range')?.match(/^bytes=(\d*)-(\d*)$/);
      let start = 0,
        end = size - 1,
        status = 200;
      if (range && size) {
        if (!range[1]) {
          start = Math.max(0, size - Number(range[2]));
        } else {
          start = Number(range[1]);
          end = range[2] ? Math.min(end, Number(range[2])) : end;
        }
        if (start > end || start >= size)
          return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      }
      headers['Content-Length'] = String(size ? end - start + 1 : 0);
      const body = size ? (Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream<Uint8Array>) : null;
      return new Response(body, { status, headers });
    } catch {
      return new Response('Attachment unavailable', { status: 404 });
    }
  };
}
