import { createHash } from 'node:crypto';
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  symlink,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { constants, gunzipSync, gzipSync } from 'node:zlib';

import { delay, http, HttpResponse } from 'msw';
import { create as createTar, Header } from 'tar';
import { assert, describe, expect, test } from 'vitest';

import { TEST_B2B_OPTIONS } from '../../../tests/options.ts';
import { createMockArchive } from '../../../tests/utils.ts';
import { server } from '../../../tests/utils/msw.ts';
import { withTempDirectory } from '../../../tests/utils/withTempDirectory.ts';
import { B2B_VERSION } from '../../constants.ts';
import { createB2BClient, createFlowClient, NMB2BTransportError } from '../../index.ts';
import { download } from './index.ts';
import { getServiceWSDLFilePath, getXSDCacheDirectory } from './paths.ts';

const ARCHIVE_URL = 'https://fake-b2b.test/wsdl/archive.tar.gz';

/**
 * Bytes that look random but are the same at each run, so that a corrupt archive
 * always fails the same way. Incompressible, so that a cut in the compressed
 * archive lands where it is asked to.
 */
function noise(seed: string, size: number): Buffer {
  const blocks: Array<Buffer> = [];
  for (let index = 0; index * 32 < size; index += 1) {
    blocks.push(createHash('sha256').update(`${seed}-${index}`).digest());
  }
  return Buffer.concat(blocks).subarray(0, size);
}

const FILES: Record<string, string> = {
  'First.wsdl': noise('first', 6144).toString('base64'),
  'Second.wsdl': noise('second', 6144).toString('base64'),
  'common/Third.xsd': noise('third', 6144).toString('base64'),
  'Last.wsdl': noise('last', 6144).toString('base64'),
};
const OBSOLETE = 'Obsolete_previous_release.xsd';

function buildGzippedArchive(files: Record<string, string>): Promise<Buffer> {
  return createMockArchive(
    Object.fromEntries(
      Object.entries(files).map(([file, content]) => [`${B2B_VERSION}/${file}`, content]),
    ),
  );
}

const GOOD_ARCHIVE = await buildGzippedArchive(FILES);
const GOOD_TAR = gunzipSync(GOOD_ARCHIVE);

function locate(file: string) {
  for (let offset = 0; offset + 512 <= GOOD_TAR.length;) {
    const header = new Header(GOOD_TAR, offset);
    const size = header.size ?? 0;
    const end = offset + 512 + Math.ceil(size / 512) * 512;
    if (header.path === `${B2B_VERSION}/${file}`) {
      return { middle: offset + 512 + Math.floor(size / 2), end };
    }
    offset = end;
  }
  throw new Error(`${file} is not in the archive`);
}

/** The shortest prefix of `GOOD_ARCHIVE` that inflates to at least `tarOffset` bytes. */
function gzipPrefix(tarOffset: number): Buffer {
  let [low, high] = [20, GOOD_ARCHIVE.length];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const inflated = gunzipSync(GOOD_ARCHIVE.subarray(0, middle), {
      finishFlush: constants.Z_SYNC_FLUSH,
    });
    if (inflated.length >= tarOffset) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return GOOD_ARCHIVE.subarray(0, low);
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
        await delay(20);
      } else if (ending === 'end') {
        controller.close();
      } else {
        controller.error(new Error('Connection lost'));
      }
    },
  });
  return new HttpResponse(body, { headers: { 'content-type': 'application/gzip' } });
};

function serve(respond: () => Response) {
  const counter = { requests: 0 };
  server.use(
    http.get(ARCHIVE_URL, () => {
      counter.requests += 1;
      return respond();
    }),
  );
  return counter;
}

/** What `promise` rejects with, failing the test if it resolves. */
function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => expect.unreachable('the promise should have rejected'),
    (err: unknown) => err,
  );
}

/** States that the test relies on `promise` rejecting with an instance of `errorClass`. */
async function assertRejects(
  promise: Promise<unknown>,
  errorClass: Parameters<typeof assert.instanceOf<Error>>[1],
): Promise<void> {
  await promise.then(
    () => expect.unreachable('the promise should have rejected'),
    (err: unknown) => {
      assert.instanceOf(err, errorClass);
    },
  );
}

const options = (XSD_PATH: string) => ({
  flavour: TEST_B2B_OPTIONS.flavour,
  security: TEST_B2B_OPTIONS.security,
  XSD_PATH,
  xsdEndpoint: ARCHIVE_URL,
});

const cacheDirectory = (XSD_PATH: string) =>
  getXSDCacheDirectory({ XSD_PATH, xsdEndpoint: ARCHIVE_URL });

async function listFiles(directory: string): Promise<Array<string>> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)));
}

/** The content of each file of `directory`. */
async function readFiles(directory: string): Promise<Record<string, string>> {
  const files = await listFiles(directory);
  return Object.fromEntries(
    await Promise.all(
      files.map(
        async (file) => [file, await readFile(path.join(directory, file), 'utf8')] as const,
      ),
    ),
  );
}

/** Fills the WSDL cache of `XSD_PATH` through a successful download. */
async function downloadHealthyCache(XSD_PATH: string) {
  serve(() => respondWith(GOOD_ARCHIVE));
  await download(options(XSD_PATH));
}

const LOST_CONNECTION_MESSAGE = 'Unable to download WSDL: aborted';

/** One per kind of failure: since the archive is downloaded in full first, every lost connection takes the same path. */
const FAILED_DOWNLOADS = [
  {
    name: 'connection lost in the middle of an entry',
    respond: () => respondInChunks([gzipPrefix(locate('Last.wsdl').middle)], 'lost connection'),
    error: LOST_CONNECTION_MESSAGE,
    kind: 'network',
  },
  {
    name: 'valid gzip, unreadable tar blocks after valid entries',
    respond: () => {
      const valid = GOOD_TAR.subarray(0, locate('Second.wsdl').end);
      return respondWith(gzipSync(Buffer.concat([valid, noise('tar blocks', 64 * 512)])));
    },
    error: /^Unable to download WSDL: TAR_ENTRY_INVALID/,
    kind: 'parse',
  },
  {
    name: 'gzip cut with a clean end of stream',
    respond: () => respondWith(gzipPrefix(locate('Last.wsdl').middle)),
    error: 'Unable to download WSDL: unexpected end of file',
    kind: 'parse',
  },
  {
    name: 'uncompressed tar cut in the middle of a file',
    respond: () =>
      respondWith(GOOD_TAR.subarray(0, locate('Last.wsdl').middle), 'application/x-tar'),
    error: /^Unable to download WSDL: TAR_BAD_ARCHIVE: Truncated input/,
    kind: 'parse',
  },
  {
    name: 'not an archive',
    respond: () => respondWith(Buffer.from('definitely not a tarball')),
    error: 'Unable to download WSDL: TAR_BAD_ARCHIVE: Unrecognized archive format',
    kind: 'parse',
  },
];

describe('the WSDL cache', () => {
  describe.each(FAILED_DOWNLOADS.map((row) => [row.name, row] as const))(
    'after a failed download: %s',
    (_, row) => {
      test(`should reject with the failure of the download, kind "${row.kind}"`, async () => {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        serve(row.respond);

        const error = await download(options(xsd.path)).then(
          () => expect.unreachable('the download should have rejected'),
          (err: unknown) => err,
        );

        assert.instanceOf(error, NMB2BTransportError);
        expect(error.message).toMatch(row.error);
        expect(error.kind).toBe(row.kind);
      });

      test('should leave no file behind, even once the failure has settled', async () => {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        serve(row.respond);

        await assertRejects(download(options(xsd.path)), NMB2BTransportError);
        await delay(50);

        expect(await listFiles(xsd.path)).toEqual([]);
      });

      test('should download again at the next attempt', async () => {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        serve(row.respond);
        await assertRejects(download(options(xsd.path)), NMB2BTransportError);

        const healthy = serve(() => respondWith(GOOD_ARCHIVE));
        await download(options(xsd.path));

        expect(healthy.requests).toBe(1);
      });

      test('should hold the whole archive after the next attempt', async () => {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        serve(row.respond);
        await assertRejects(download(options(xsd.path)), NMB2BTransportError);

        serve(() => respondWith(GOOD_ARCHIVE));
        await download(options(xsd.path));

        expect(await readFiles(cacheDirectory(xsd.path))).toEqual(FILES);
      });
    },
  );

  /** Through the client factory, with the real WSDL and XSD files, which are slow to load. */
  describe('with the real files', () => {
    const REAL_CACHE = getXSDCacheDirectory(TEST_B2B_OPTIONS);

    type Change = (directory: string) => Promise<void>;

    async function tarDirectory(directory: string): Promise<Buffer> {
      const chunks: Array<Buffer> = [];
      const entries = await listFiles(directory);
      const stream = createTar(
        { cwd: directory, gzip: true, portable: true, prefix: B2B_VERSION },
        entries,
      );
      for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    }

    async function buildRealArchive(change?: Change): Promise<Buffer> {
      if (!change) {
        return tarDirectory(REAL_CACHE);
      }
      await using copy = await withTempDirectory('b2b-client-test-archive-');
      await cp(REAL_CACHE, copy.path, { recursive: true, dereference: true });
      await change(copy.path);
      // Awaited, so that the copy is removed only once it is archived.
      return await tarDirectory(copy.path);
    }

    const builtArchives = new Map<Change | undefined, Promise<Buffer>>();

    /**
     * The real files, as NM serves them, after `change` is applied to a copy of
     * them. Built once per `change`, since building is slow: tests never modify
     * the archive.
     */
    function getRealArchive(change?: Change): Promise<Buffer> {
      let archive = builtArchives.get(change);
      if (!archive) {
        archive = buildRealArchive(change);
        builtArchives.set(change, archive);
      }
      return archive;
    }

    const createClient = (XSD_PATH: string) =>
      createB2BClient({ ...TEST_B2B_OPTIONS, XSD_PATH, xsdEndpoint: ARCHIVE_URL });

    test('should create a client after a lost connection, by downloading again', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const realArchive = await getRealArchive();
      const half = realArchive.subarray(0, Math.floor(realArchive.length / 2));
      serve(() => respondInChunks([half], 'lost connection'));
      await assertRejects(createClient(xsd.path), NMB2BTransportError);

      const healthy = serve(() => respondWith(realArchive));
      await createClient(xsd.path);

      expect(healthy.requests).toBe(1);
    });

    test('should create a second client from the cache, without any request', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const realArchive = await getRealArchive();
      const healthy = serve(() => respondWith(realArchive));
      await createClient(xsd.path);

      await createClient(xsd.path);

      expect(healthy.requests).toBe(1);
    });

    const createFlow = (XSD_PATH: string, extra: { ignoreWSDLCache?: boolean } = {}) =>
      createFlowClient({ ...TEST_B2B_OPTIONS, XSD_PATH, xsdEndpoint: ARCHIVE_URL, ...extra });

    const FLOW_WSDL = path.basename(
      getServiceWSDLFilePath({ ...TEST_B2B_OPTIONS, service: 'FlowServices' }),
    );
    const FLOW_XSD = `FlowServices_${B2B_VERSION}.xsd`;

    const removeFlowWSDL: Change = (directory) => rm(path.join(directory, FLOW_WSDL));

    /** Archives valid for `tar`, but incomplete on the NM side. */
    const INCOMPLETE_ARCHIVES = [
      {
        name: 'the WSDL of the service missing',
        change: removeFlowWSDL,
        original: /ENOENT/,
      },
      {
        name: 'an imported XSD missing',
        change: (directory: string) => rm(path.join(directory, FLOW_XSD)),
        original: /ENOENT/,
      },
      {
        name: 'an imported XSD truncated',
        change: async (directory: string) => {
          const file = path.join(directory, FLOW_XSD);
          const content = await readFile(file);
          await writeFile(file, content.subarray(0, Math.floor(content.length / 2)));
        },
        original: /Could not find serializer/,
      },
    ];

    describe.each(
      INCOMPLETE_ARCHIVES.map((row) => [`with an archive with ${row.name}`, row] as const),
    )('%s', (_, row) => {
      async function failToCreate() {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        const incomplete = await getRealArchive(row.change);
        serve(() => respondWith(incomplete));
        const error = await rejectionOf(createFlow(xsd.path));
        assert.instanceOf(error, Error);
        return { error, directory: cacheDirectory(xsd.path) };
      }

      test('should keep the original message', async () => {
        const { error } = await failToCreate();

        expect(error.message).toMatch(row.original);
      });

      test('should name the WSDL cache directory', async () => {
        const { error, directory } = await failToCreate();

        expect(error.message).toContain(directory);
      });

      test('should say the cache may be incomplete, and how to refresh it', async () => {
        const { error } = await failToCreate();

        expect(error.message).toMatch(/may be incomplete/);
        expect(error.message).toContain('ignoreWSDLCache');
      });

      test('should not be a transport error', async () => {
        const { error } = await failToCreate();

        expect(error).not.toBeInstanceOf(NMB2BTransportError);
      });

      test('should have no cause', async () => {
        const { error } = await failToCreate();

        expect(error).not.toHaveProperty('cause');
      });
    });

    /** The truncated case is left out: `soap` keeps the parsed WSDL in memory, recovering takes a new process. */
    test('should recover with ignoreWSDLCache, by downloading once', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const incomplete = await getRealArchive(removeFlowWSDL);
      serve(() => respondWith(incomplete));
      await assertRejects(createFlow(xsd.path), Error);
      const complete = await getRealArchive();
      const healthy = serve(() => respondWith(complete));

      await createFlow(xsd.path, { ignoreWSDLCache: true });

      expect(healthy.requests).toBe(1);
    });

    test('should keep the error of refused credentials', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      serve(() => new HttpResponse('Unauthorized', { status: 401 }));

      const error = await rejectionOf(createFlow(xsd.path));

      expect(error).toBeInstanceOf(NMB2BTransportError);
      expect(error).toHaveProperty('httpStatus', 401);
    });
  });

  describe('with a healthy cache', () => {
    test('should send no request, with no network access', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      await downloadHealthyCache(xsd.path);
      const unreachable = serve(() => HttpResponse.error());

      await download(options(xsd.path));

      expect(unreachable.requests).toBe(0);
    });
  });

  describe('with a cache damaged by an earlier version, at its earlier location', () => {
    test('should download again', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const endpointHash = createHash('sha256').update(ARCHIVE_URL).digest('hex').slice(0, 8);
      const earlierCache = path.join(xsd.path, `${B2B_VERSION}-${endpointHash}`);
      await mkdir(earlierCache);
      await writeFile(path.join(earlierCache, 'First.wsdl'), '<wsdl:definitions');
      const healthy = serve(() => respondWith(GOOD_ARCHIVE));

      await download(options(xsd.path));

      expect(healthy.requests).toBe(1);
      expect(await readFiles(cacheDirectory(xsd.path))).toEqual(FILES);
    });
  });

  describe('when refreshing with ignoreWSDLCache', () => {
    test.each([
      {
        name: 'a lost connection',
        respond: () => respondInChunks([gzipPrefix(locate('Last.wsdl').middle)], 'lost connection'),
      },
      { name: 'an empty response', respond: () => respondWith(Buffer.alloc(0)) },
    ])('should leave a healthy cache untouched after $name', async ({ respond }) => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      await downloadHealthyCache(xsd.path);
      serve(respond);

      await assertRejects(
        download({ ...options(xsd.path), ignoreWSDLCache: true }),
        NMB2BTransportError,
      );

      expect(await readFiles(cacheDirectory(xsd.path))).toEqual(FILES);
    });

    test('should not keep files absent from the new archive', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const withObsolete = await buildGzippedArchive({ ...FILES, [OBSOLETE]: '<!-- old -->' });
      serve(() => respondWith(withObsolete));
      await download(options(xsd.path));
      serve(() => respondWith(GOOD_ARCHIVE));

      await download({ ...options(xsd.path), ignoreWSDLCache: true });

      expect(await readFiles(cacheDirectory(xsd.path))).toEqual(FILES);
    });
  });

  describe('when XSD_PATH is a symlink', () => {
    /** Makes `<root>/xsd` a link to `<root>/volume`, returns both. */
    async function linkXSDPath(root: string) {
      const target = path.join(root, 'volume');
      const link = path.join(root, 'xsd');
      await mkdir(target);
      await symlink(target, link, 'dir');
      return { target, link };
    }

    test('should download into the directory it links to', async () => {
      await using root = await withTempDirectory('b2b-client-test-xsd-');
      const { target, link } = await linkXSDPath(root.path);
      serve(() => respondWith(GOOD_ARCHIVE));

      await download(options(link));

      expect(await readFiles(cacheDirectory(target))).toEqual(FILES);
    });

    test('should replace the whole cache on a refresh', async () => {
      await using root = await withTempDirectory('b2b-client-test-xsd-');
      const { target, link } = await linkXSDPath(root.path);
      const withObsolete = await buildGzippedArchive({ ...FILES, [OBSOLETE]: '<!-- old -->' });
      serve(() => respondWith(withObsolete));
      await download(options(link));
      serve(() => respondWith(GOOD_ARCHIVE));

      await download({ ...options(link), ignoreWSDLCache: true });

      expect(await readFiles(cacheDirectory(target))).toEqual(FILES);
    });

    test('should still be a link after a refresh', async () => {
      await using root = await withTempDirectory('b2b-client-test-xsd-');
      const { link } = await linkXSDPath(root.path);
      serve(() => respondWith(GOOD_ARCHIVE));
      await download(options(link));

      await download({ ...options(link), ignoreWSDLCache: true });

      expect((await lstat(link)).isSymbolicLink()).toBe(true);
    });
  });

  describe('when XSD_PATH is a broken symlink', () => {
    /** Makes `<root>/xsd` a link to a directory that does not exist, returns it. */
    async function linkToNothing(root: string) {
      const link = path.join(root, 'xsd');
      await symlink(path.join(root, 'missing'), link, 'dir');
      return link;
    }

    test('should reject, saying that XSD_PATH points to a missing target', async () => {
      await using root = await withTempDirectory('b2b-client-test-xsd-');
      const link = await linkToNothing(root.path);
      serve(() => respondWith(GOOD_ARCHIVE));

      await expect(download(options(link))).rejects.toThrow(
        `XSD_PATH ${link} is a symlink to a missing target: ${path.join(root.path, 'missing')}`,
      );
    });

    test('should send no request', async () => {
      await using root = await withTempDirectory('b2b-client-test-xsd-');
      const link = await linkToNothing(root.path);
      const healthy = serve(() => respondWith(GOOD_ARCHIVE));

      await assertRejects(download(options(link)), Error);

      expect(healthy.requests).toBe(0);
    });
  });

  describe('when XSD_PATH does not exist', () => {
    test('should create it and download into it', async () => {
      await using root = await withTempDirectory('b2b-client-test-xsd-');
      const XSD_PATH = path.join(root.path, 'xsd');
      serve(() => respondWith(GOOD_ARCHIVE));

      await download(options(XSD_PATH));

      expect(await readFiles(cacheDirectory(XSD_PATH))).toEqual(FILES);
    });
  });

  describe('when XSD_PATH is a symlink to itself', () => {
    test('should reject with the error of the loop, not as a missing target', async () => {
      await using root = await withTempDirectory('b2b-client-test-xsd-');
      const link = path.join(root.path, 'xsd');
      await symlink(link, link, 'dir');
      serve(() => respondWith(GOOD_ARCHIVE));

      await expect(download(options(link))).rejects.toThrow(/^ELOOP/);
    });
  });

  describe('with concurrent downloads failing', () => {
    test('should have each of them attempt its own download', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      const counter = serve(() =>
        respondInChunks([gzipPrefix(locate('First.wsdl').end)], 'lost connection'),
      );

      const results = await Promise.allSettled([
        download(options(xsd.path)),
        download(options(xsd.path)),
      ]);

      expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
      expect(counter.requests).toBe(2);
    });
  });

  /**
   * The state a process killed during a refresh leaves on the disk, written by
   * hand: a real `SIGKILL` takes a child process and about 15 s of waiting for
   * the lock to go stale.
   */
  describe('after a process died during a refresh', () => {
    /** A lock old enough for `proper-lockfile` to take it over. */
    async function writeStaleLock(cache: string) {
      const longAgo = new Date(Date.now() - 60_000);
      await mkdir(`${cache}.lock`);
      await utimes(`${cache}.lock`, longAgo, longAgo);
    }

    async function writeWhatItLeftBehind(cache: string) {
      await mkdir(`${cache}.staging-dead`);
      await writeFile(`${cache}.staging-dead/First.wsdl`, '<wsdl:definitions');
      await mkdir(`${cache}.replaced-dead`);
      await writeStaleLock(cache);
    }

    test('should take over the lock and remove what it left behind', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      await downloadHealthyCache(xsd.path);
      await writeWhatItLeftBehind(cacheDirectory(xsd.path));

      await download(options(xsd.path));

      expect(await readdir(path.dirname(cacheDirectory(xsd.path)))).toEqual([
        path.basename(cacheDirectory(xsd.path)),
      ]);
    });

    test('should keep the healthy cache, without any request', async () => {
      await using xsd = await withTempDirectory('b2b-client-test-xsd-');
      await downloadHealthyCache(xsd.path);
      await writeWhatItLeftBehind(cacheDirectory(xsd.path));
      const unreachable = serve(() => HttpResponse.error());

      await download(options(xsd.path));

      expect(unreachable.requests).toBe(0);
      expect(await readFiles(cacheDirectory(xsd.path))).toEqual(FILES);
    });

    describe('between the two renames of a refresh', () => {
      /** The cache moved aside, its replacement not in place yet. */
      async function moveCacheAside(cache: string) {
        await rename(cache, `${cache}.replaced-dead`);
        await writeStaleLock(cache);
      }

      test('should download again', async () => {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        await downloadHealthyCache(xsd.path);
        await moveCacheAside(cacheDirectory(xsd.path));
        const healthy = serve(() => respondWith(GOOD_ARCHIVE));

        await download(options(xsd.path));

        expect(healthy.requests).toBe(1);
      });

      test('should leave only the new cache', async () => {
        await using xsd = await withTempDirectory('b2b-client-test-xsd-');
        await downloadHealthyCache(xsd.path);
        await moveCacheAside(cacheDirectory(xsd.path));
        serve(() => respondWith(GOOD_ARCHIVE));

        await download(options(xsd.path));

        expect(await readdir(path.dirname(cacheDirectory(xsd.path)))).toEqual([
          path.basename(cacheDirectory(xsd.path)),
        ]);
      });
    });
  });
});
