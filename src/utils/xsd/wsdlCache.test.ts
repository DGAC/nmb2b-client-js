import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { constants, gunzipSync, gzipSync } from 'node:zlib';

import { delay, http, HttpResponse } from 'msw';
import { create as createTar, Header } from 'tar';
import { afterAll, assert, describe, expect, test, vi } from 'vitest';

import { TEST_B2B_OPTIONS } from '../../../tests/options.ts';
import { server } from '../../../tests/utils/msw.ts';
import { withTempDirectory } from '../../../tests/utils/withTempDirectory.ts';
import { B2B_VERSION } from '../../constants.ts';
import { createB2BClient, NMB2BTransportError } from '../../index.ts';
import { download, type DownloadOptions } from './index.ts';
import { getServiceWSDLFilePath, getXSDCacheDirectory } from './paths.ts';

const ARCHIVE_URL = 'https://fake-b2b.test/wsdl/archive.tar.gz';
const wsdlName = (service: string) =>
  path.basename(
    getServiceWSDLFilePath({ service, flavour: TEST_B2B_OPTIONS.flavour, XSD_PATH: '/' }),
  );
const DOMAIN_WSDLS = [
  'AirspaceServices',
  'FlightServices',
  'FlowServices',
  'GeneralinformationServices',
].map(wsdlName);
const FLOW_WSDL = wsdlName('FlowServices');
const GI_WSDL = wsdlName('GeneralinformationServices');
const FLOW_XSD = `FlowServices_${B2B_VERSION}.xsd`;
/** Only in some archives: tells whether files of an earlier extraction survive. */
const OBSOLETE = 'Obsolete_previous_release.xsd';

// The real files, which `ensureWSDLPresence` guarantees.
const REAL_CACHE = getXSDCacheDirectory(TEST_B2B_OPTIONS);
const REAL_FILES = await listFiles(REAL_CACHE);

const stage = await mkdtemp(path.join(os.tmpdir(), 'b2b-client-test-stage-'));
await cp(REAL_CACHE, path.join(stage, B2B_VERSION), { recursive: true, dereference: true });
await writeFile(path.join(stage, B2B_VERSION, OBSOLETE), '<!-- previous release -->');
afterAll(() => rm(stage, { recursive: true, force: true }));

async function listFiles(directory: string): Promise<Array<string>> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)));
}

async function buildTar(files: Array<string>): Promise<Buffer> {
  const chunks: Array<Buffer> = [];
  const entries = files.map((file) => `${B2B_VERSION}/${file}`);
  for await (const chunk of createTar({ cwd: stage, portable: true }, entries)) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function ordered({ first = [], last = [] }: { first?: Array<string>; last?: Array<string> }) {
  const placed = new Set([...first, ...last]);
  return [...first, ...REAL_FILES.filter((file) => !placed.has(file)), ...last];
}

function locate(tar: Buffer, file: string) {
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = new Header(tar, offset);
    const size = header.size ?? 0;
    const end = offset + 512 + Math.ceil(size / 512) * 512;
    if (header.path === `${B2B_VERSION}/${file}`) {
      return { bodyStart: offset + 512, middle: offset + 512 + Math.floor(size / 2), end };
    }
    offset = end;
  }
  throw new Error(`${file} is not in the archive`);
}

/** The shortest prefix of `gz` that inflates to at least `tarOffset` bytes. */
function gzipPrefix(gz: Buffer, tarOffset: number): Buffer {
  let [low, high] = [20, gz.length];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const inflated = gunzipSync(gz.subarray(0, middle), { finishFlush: constants.Z_SYNC_FLUSH });
    if (inflated.length >= tarOffset) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return gz.subarray(0, low);
}

const respondWith = (body: Buffer, contentType = 'application/gzip') =>
  new HttpResponse(new Uint8Array(body), { headers: { 'content-type': contentType } });

/** Sends `chunks` with a pause after each, then fails the stream or ends it. */
const respondInChunks = (chunks: Array<Buffer>, ending: 'lost connection' | 'end') => {
  const remaining = [...chunks];
  const body = new ReadableStream({
    async pull(controller) {
      const chunk = remaining.shift();
      if (chunk) {
        controller.enqueue(new Uint8Array(chunk));
        await delay(100);
      } else if (ending === 'end') {
        controller.close();
      } else {
        controller.error(new Error('Connection lost'));
      }
    },
  });
  return new HttpResponse(body, { headers: { 'content-type': 'application/gzip' } });
};

/** Archive with `first` then the other files, then `last`, gzipped. */
async function archive(order: { first?: Array<string>; last?: Array<string> }) {
  const tar = await buildTar(ordered(order));
  return { tar, gz: gzipSync(tar) };
}

const GOOD_ARCHIVE = gzipSync(await buildTar(REAL_FILES));

function createClient(XSD_PATH: string, options: { ignoreWSDLCache?: boolean } = {}) {
  return createB2BClient({
    ...TEST_B2B_OPTIONS,
    XSD_PATH,
    xsdEndpoint: ARCHIVE_URL,
    ...options,
  });
}

/** Resolves to the error of a client creation, or `'ok'`. */
async function attempt(XSD_PATH: string, options: { ignoreWSDLCache?: boolean } = {}) {
  try {
    await createClient(XSD_PATH, options);
    return 'ok';
  } catch (err) {
    assert.instanceOf(err, Error);
    return `${err.constructor.name}: ${err.message}`;
  }
}

function serve(respond: () => Response | Promise<Response>) {
  const counter = { requests: 0 };
  server.use(
    http.get(ARCHIVE_URL, () => {
      counter.requests += 1;
      return respond();
    }),
  );
  return counter;
}

/** The files of the WSDL cache of `XSD_PATH` whose content differs from the real ones. */
async function findDamagedFiles(XSD_PATH: string) {
  const directory = getXSDCacheDirectory({ XSD_PATH, xsdEndpoint: ARCHIVE_URL });
  const damaged: Array<string> = [];
  for (const file of REAL_FILES) {
    const [content, expected] = await Promise.all([
      readFile(path.join(directory, file)).catch(() => null),
      readFile(path.join(REAL_CACHE, file)),
    ]);
    if (!content?.equals(expected)) {
      damaged.push(file);
    }
  }
  return damaged;
}

/**
 * Serves part of an archive over a real socket, and never ends the response, so
 * that a client hangs in the middle of its download.
 */
async function withStalledArchiveServer() {
  const stalled = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'application/gzip' });
    res.write(GOOD_ARCHIVE.subarray(0, 1024));
  });
  stalled.listen(0, '127.0.0.1');
  await once(stalled, 'listening');
  const { port } = stalled.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/archive.tar.gz`,
    [Symbol.asyncDispose]: async () => {
      stalled.closeAllConnections();
      stalled.close();
      await once(stalled, 'close');
    },
  };
}

/**
 * Runs `download()` in a process of its own, and sends it `SIGKILL` once its
 * download has started writing to the disk, on top of the files already there.
 */
async function killDuringDownload(options: DownloadOptions) {
  const filesBefore = await listFiles(options.XSD_PATH);
  const module = pathToFileURL(path.join(import.meta.dirname, 'index.ts')).href;
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      '--input-type=module',
      '--eval',
      `import { download } from ${JSON.stringify(module)};
       await download(${JSON.stringify(options)});`,
    ],
    { stdio: 'inherit' },
  );
  const exited = once(child, 'exit');

  await vi.waitFor(
    async () => {
      const filesNow = await listFiles(options.XSD_PATH);
      assert.isAbove(filesNow.length, filesBefore.length);
    },
    { timeout: 20_000, interval: 50 },
  );

  child.kill('SIGKILL');
  await exited;
}

const LOST = 'NMB2BTransportError: Unable to download WSDL: aborted';

const FAILED_DOWNLOADS = [
  {
    name: 'A1 connection lost after one complete WSDL',
    respond: async () => {
      const { tar, gz } = await archive({ first: [OBSOLETE, GI_WSDL] });
      const prefix = gzipPrefix(gz, locate(tar, GI_WSDL).end);
      return () => respondInChunks([prefix], 'lost connection');
    },
    error: LOST,
    kind: 'network',
  },
  {
    name: 'A2 connection lost after the four WSDL, without any XSD',
    respond: async () => {
      const { tar, gz } = await archive({ first: [OBSOLETE, ...DOMAIN_WSDLS] });
      const prefix = gzipPrefix(gz, locate(tar, GI_WSDL).end);
      return () => respondInChunks([prefix], 'lost connection');
    },
    error: LOST,
    kind: 'network',
  },
  {
    name: 'B1 connection lost in the middle of a WSDL',
    respond: async () => {
      const { tar, gz } = await archive({ first: [OBSOLETE], last: [FLOW_WSDL] });
      const prefix = gzipPrefix(gz, locate(tar, FLOW_WSDL).middle);
      return () => respondInChunks([prefix], 'lost connection');
    },
    error: LOST,
    kind: 'network',
  },
  {
    name: 'B2 connection lost in the middle of an imported XSD',
    respond: async () => {
      const { tar, gz } = await archive({ first: [OBSOLETE], last: [FLOW_XSD] });
      const prefix = gzipPrefix(gz, locate(tar, FLOW_XSD).middle);
      return () => respondInChunks([prefix], 'lost connection');
    },
    error: LOST,
    kind: 'network',
  },
  {
    name: 'B3 connection lost right after the header of a WSDL',
    respond: async () => {
      const { tar, gz } = await archive({ first: [OBSOLETE], last: [FLOW_WSDL] });
      const prefix = gzipPrefix(gz, locate(tar, FLOW_WSDL).bodyStart);
      return () => respondInChunks([prefix], 'lost connection');
    },
    error: LOST,
    kind: 'network',
  },
  {
    name: 'C1 gzip corrupt, delivered at once',
    respond: () => {
      const corrupt = Buffer.concat([GOOD_ARCHIVE.subarray(0, 4096), Buffer.alloc(4096, 0xff)]);
      return Promise.resolve(() => respondWith(corrupt));
    },
    error: /^NMB2BTransportError: Unable to download WSDL: .*invalid/,
    kind: 'parse',
  },
  {
    name: 'C1b gzip corrupt after valid entries, delivered in two steps',
    respond: async () => {
      const { tar, gz } = await archive({ first: [OBSOLETE, ...DOMAIN_WSDLS] });
      const prefix = gzipPrefix(gz, locate(tar, GI_WSDL).end);
      const garbage = Buffer.alloc(gz.length - prefix.length, 0xff);
      return () => respondInChunks([prefix, garbage], 'end');
    },
    error: 'NMB2BTransportError: Unable to download WSDL: zlib: invalid block type',
    kind: 'parse',
  },
  {
    name: 'C2 valid gzip, unreadable tar blocks after valid entries',
    respond: async () => {
      const { tar } = await archive({ first: [OBSOLETE, ...DOMAIN_WSDLS] });
      const end = locate(tar, GI_WSDL).end;
      const corrupt = gzipSync(Buffer.concat([tar.subarray(0, end), randomBytes(64 * 512)]));
      return () => respondWith(corrupt);
    },
    error: /^NMB2BTransportError: Unable to download WSDL: /,
    kind: 'parse',
  },
  {
    name: 'C3 gzip cut with a clean end of stream',
    respond: async () => {
      const { tar, gz } = await archive({ first: [OBSOLETE], last: [FLOW_WSDL] });
      const prefix = gzipPrefix(gz, locate(tar, FLOW_WSDL).middle);
      return () => respondWith(prefix);
    },
    error: 'NMB2BTransportError: Unable to download WSDL: zlib: unexpected end of file',
    kind: 'parse',
  },
  {
    name: 'C4 uncompressed tar cut in the middle of a file',
    respond: async () => {
      const { tar } = await archive({ first: [OBSOLETE], last: [FLOW_WSDL] });
      const cut = tar.subarray(0, locate(tar, FLOW_WSDL).middle);
      return () => respondWith(cut, 'application/x-tar');
    },
    error: /^NMB2BTransportError: Unable to download WSDL: TAR_BAD_ARCHIVE: Truncated input/,
    kind: 'parse',
  },
  {
    name: 'C5 uncompressed tar cut between two entries, with a clean end of stream',
    respond: async () => {
      const { tar } = await archive({ first: [OBSOLETE, ...DOMAIN_WSDLS] });
      const cut = tar.subarray(0, locate(tar, GI_WSDL).end);
      return () => respondWith(cut, 'application/x-tar');
    },
    error: 'NMB2BTransportError: Unable to download WSDL: The archive is truncated',
    kind: 'parse',
  },
  {
    name: 'D1 short text',
    respond: () => Promise.resolve(() => respondWith(Buffer.from('definitely not a tarball'))),
    error: /^NMB2BTransportError: Unable to download WSDL: /,
    kind: 'parse',
  },
  {
    name: 'D2 gzip header, then random bytes',
    respond: () => {
      const header = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]);
      const corrupt = Buffer.concat([header, randomBytes(64 * 1024)]);
      return Promise.resolve(() => respondWith(corrupt));
    },
    error: /^NMB2BTransportError: Unable to download WSDL: /,
    kind: 'parse',
  },
  {
    name: 'D3 random bytes',
    respond: () => {
      const corrupt = Buffer.concat([Buffer.from([0, 0]), randomBytes(64 * 1024)]);
      return Promise.resolve(() => respondWith(corrupt));
    },
    error: /^NMB2BTransportError: Unable to download WSDL: /,
    kind: 'parse',
  },
];

describe('the WSDL cache', () => {
  describe.each(FAILED_DOWNLOADS.map((row) => [row.name, row] as const))(
    'after a failed download: %s',
    (_, row) => {
      test(`should reject with the failure of the download, kind "${row.kind}"`, async () => {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        serve(await row.respond());

        const error = await createClient(xsd.path).then(
          () => expect.unreachable('the client creation should have rejected'),
          (err: unknown) => err,
        );

        assert.instanceOf(error, NMB2BTransportError);
        expect(`${error.constructor.name}: ${error.message}`).toMatch(row.error);
        expect(error.kind).toBe(row.kind);
      });

      test('should leave no file behind, even once the failure has settled', async () => {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        serve(await row.respond());

        await attempt(xsd.path);
        await delay(300);

        expect(await listFiles(xsd.path)).toEqual([]);
      });

      test('should download again at the next creation, and succeed', async () => {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        serve(await row.respond());
        await attempt(xsd.path);

        const healthy = serve(() => respondWith(GOOD_ARCHIVE));

        expect(await attempt(xsd.path)).toBe('ok');
        expect(healthy.requests).toBe(1);
      });
    },
  );

  describe('with a healthy cache', () => {
    test('should download once, then send no request', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const healthy = serve(() => respondWith(GOOD_ARCHIVE));

      expect(await attempt(xsd.path)).toBe('ok');
      expect(await attempt(xsd.path)).toBe('ok');
      expect(healthy.requests).toBe(1);
    });

    test('should keep working with no network access', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      serve(() => respondWith(GOOD_ARCHIVE));
      await attempt(xsd.path);

      const unreachable = serve(() => HttpResponse.error());

      expect(await attempt(xsd.path)).toBe('ok');
      expect(unreachable.requests).toBe(0);
    });
  });

  describe('with a cache damaged by an earlier version, at its earlier location', () => {
    test('should download again and succeed', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const endpointHash = createHash('sha256').update(ARCHIVE_URL).digest('hex').slice(0, 8);
      const earlierCache = path.join(xsd.path, `${B2B_VERSION}-${endpointHash}`);
      await mkdir(earlierCache);
      await writeFile(path.join(earlierCache, FLOW_WSDL), '<wsdl:definitions');
      const healthy = serve(() => respondWith(GOOD_ARCHIVE));

      expect(await attempt(xsd.path)).toBe('ok');
      expect(healthy.requests).toBe(1);
    });
  });

  describe('when refreshing with ignoreWSDLCache', () => {
    test('should leave a healthy cache usable when the refresh fails', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      serve(() => respondWith(GOOD_ARCHIVE));
      await attempt(xsd.path);

      const { tar, gz } = await archive({ first: [OBSOLETE], last: [FLOW_WSDL] });
      const prefix = gzipPrefix(gz, locate(tar, FLOW_WSDL).middle);
      serve(() => respondInChunks([prefix], 'lost connection'));
      assert.equal(await attempt(xsd.path, { ignoreWSDLCache: true }), LOST);

      const unreachable = serve(() => HttpResponse.error());
      expect(await attempt(xsd.path)).toBe('ok');
      expect(unreachable.requests).toBe(0);
      expect(await findDamagedFiles(xsd.path)).toEqual([]);
    });

    test('should leave a healthy cache usable when the archive holds no file', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      serve(() => respondWith(GOOD_ARCHIVE));
      await attempt(xsd.path);

      serve(() => respondWith(Buffer.alloc(0)));
      assert.match(
        await attempt(xsd.path, { ignoreWSDLCache: true }),
        /^NMB2BTransportError: Unable to download WSDL: /,
      );

      expect(await findDamagedFiles(xsd.path)).toEqual([]);
    });

    test('should not keep files absent from the new archive', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const withObsolete = gzipSync(await buildTar([OBSOLETE, ...REAL_FILES]));
      serve(() => respondWith(withObsolete));
      assert.equal(await attempt(xsd.path), 'ok');

      serve(() => respondWith(GOOD_ARCHIVE));
      assert.equal(await attempt(xsd.path, { ignoreWSDLCache: true }), 'ok');

      const directory = getXSDCacheDirectory({ XSD_PATH: xsd.path, xsdEndpoint: ARCHIVE_URL });
      expect(await listFiles(directory)).not.toContain(OBSOLETE);
    });
  });

  describe('when the cache directory is a symlink', () => {
    /** Creates a WSDL cache directory that links to an empty directory, returns both. */
    async function linkCacheDirectory(XSD_PATH: string) {
      const target = path.join(XSD_PATH, 'provisioned', 'wsdl');
      const link = getXSDCacheDirectory({ XSD_PATH, xsdEndpoint: ARCHIVE_URL });
      await mkdir(target, { recursive: true });
      await mkdir(path.dirname(link), { recursive: true });
      await symlink(target, link, 'dir');
      return { target, link };
    }

    test('should use the files the link points to, without any request', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const { target } = await linkCacheDirectory(xsd.path);
      await cp(REAL_CACHE, target, { recursive: true, dereference: true });
      const unreachable = serve(() => HttpResponse.error());

      expect(await attempt(xsd.path)).toBe('ok');
      expect(unreachable.requests).toBe(0);
    });

    test('should still be a link to the refreshed files after a refresh', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const { target, link } = await linkCacheDirectory(xsd.path);
      await writeFile(path.join(target, OBSOLETE), '<!-- previous release -->');
      serve(() => respondWith(GOOD_ARCHIVE));

      assert.equal(await attempt(xsd.path, { ignoreWSDLCache: true }), 'ok');

      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect((await listFiles(target)).toSorted()).toEqual(REAL_FILES.toSorted());
    });
  });

  describe('with concurrent creations against a failing download', () => {
    test('should have each of them fail on the download, not on what the other left', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const { tar, gz } = await archive({ first: [OBSOLETE, ...DOMAIN_WSDLS] });
      const prefix = gzipPrefix(gz, locate(tar, GI_WSDL).end);
      const counter = serve(() => respondInChunks([prefix], 'lost connection'));

      const results = await Promise.all([attempt(xsd.path), attempt(xsd.path)]);

      expect(results).toEqual([LOST, LOST]);
      expect(counter.requests).toBe(2);
    });
  });

  describe('after a process was killed during a download', () => {
    test('should download, and remove what it left behind', { timeout: 60_000 }, async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      await using stalled = await withStalledArchiveServer();
      const options = {
        flavour: TEST_B2B_OPTIONS.flavour,
        security: TEST_B2B_OPTIONS.security,
        XSD_PATH: xsd.path,
        xsdEndpoint: stalled.url,
      };
      await killDuringDownload(options);
      server.use(http.get(stalled.url, () => respondWith(GOOD_ARCHIVE)));

      await download(options);

      const directory = getXSDCacheDirectory(options);
      const expected = REAL_FILES.map((file) =>
        path.relative(xsd.path, path.join(directory, file)),
      );
      expect((await listFiles(xsd.path)).toSorted()).toEqual(expected.toSorted());
    });

    test(
      'should keep a healthy cache, and remove what it left behind, without any request',
      { timeout: 60_000 },
      async () => {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        await using stalled = await withStalledArchiveServer();
        const options = {
          flavour: TEST_B2B_OPTIONS.flavour,
          security: TEST_B2B_OPTIONS.security,
          XSD_PATH: xsd.path,
          xsdEndpoint: stalled.url,
        };
        server.use(http.get(stalled.url, () => respondWith(GOOD_ARCHIVE), { once: true }));
        await download(options);
        await killDuringDownload({ ...options, ignoreWSDLCache: true });
        let requests = 0;
        server.use(
          http.get(stalled.url, () => {
            requests += 1;
            return HttpResponse.error();
          }),
        );

        await download(options);

        const directory = getXSDCacheDirectory(options);
        const expected = REAL_FILES.map((file) =>
          path.relative(xsd.path, path.join(directory, file)),
        );
        expect((await listFiles(xsd.path)).toSorted()).toEqual(expected.toSorted());
        expect(requests).toBe(0);
      },
    );
  });
});
