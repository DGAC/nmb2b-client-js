import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { fromPartial } from '@total-typescript/shoehorn';
import { delay, http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, test, assert } from 'vitest';

import { createMockArchive } from '../../../tests/utils.ts';
import { server } from '../../../tests/utils/msw.ts';
import { getFileUrl } from '../../config.ts';
import { B2B_VERSION } from '../../constants.ts';
import { createDir as mkdirp } from '../fs.ts';
import { NMB2BTransportError } from '../NMB2BTransportError.ts';
import { downloadAndExtractWSDL, MAX_WSDL_ARCHIVE_SIZE } from './downloadAndExtractWSDL.ts';

const OUTPUT_DIR = path.join('/tmp', `b2b-client-test-${randomUUID()}`);

beforeEach(async () => {
  await mkdirp(OUTPUT_DIR);
  return async () => {
    await rm(OUTPUT_DIR, { force: true, recursive: true });
  };
});

/**
 * Responds with the first half of a gzipped archive, then loses the connection.
 *
 * Random content does not compress: that half is large enough for tar to
 * decompress it and start writing a file, if it were given it.
 */
async function createInterruptedResponse() {
  const archive = await createMockArchive({
    [`${B2B_VERSION}/Flow.wsdl`]: randomBytes(64 * 1024).toString('base64'),
  });
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(new Uint8Array(archive.subarray(0, archive.length / 2)));
      await delay(20);
      controller.error(new Error('Connection lost'));
    },
  });

  return new HttpResponse(body, { headers: { 'content-type': 'application/gzip' } });
}

describe(downloadAndExtractWSDL, () => {
  const flavour = 'PREOPS';
  const filePath = 'test.tar.gz';
  const url = getFileUrl(filePath, { flavour });

  describe('when the remote server responds with a gzipped tar archive', async () => {
    const FILES_IN_ARCHIVE = {
      [`${B2B_VERSION}/Flow.wsdl`]: '<!-- wsdl content -->',
      [`${B2B_VERSION}/common/BasicTypes.xsd`]: '<!-- xsd content -->',
      [`${B2B_VERSION}/flight/Flight.xsd`]: '<!-- flight xsd content -->',
    };
    const archive = await createMockArchive(FILES_IN_ARCHIVE);

    test('should download and extract the content of the archive', async () => {
      server.use(
        http.get(url, () => {
          /**
           * MSW type system does not accept a nodejs Buffer nor a DataView.
           *
           * We create a new ArrayBuffer
           */
          const arrayBuffer = archive.buffer.slice(
            archive.byteOffset,
            archive.byteOffset + archive.byteLength,
          );

          return HttpResponse.arrayBuffer(arrayBuffer, {
            headers: {
              'content-type': '',
            },
          });
        }),
      );

      await downloadAndExtractWSDL(
        url,
        fromPartial({
          outputDir: OUTPUT_DIR,
        }),
      );

      for (const [relativePath, expectedContent] of Object.entries(FILES_IN_ARCHIVE)) {
        /**
         * The archive structure includes a root directory named with the B2B version.
         * Since the extraction process removes this top-level directory, we strip the
         * prefix here to match the expected output path.
         */
        const parts = relativePath.split('/');
        if (parts[0] === B2B_VERSION) {
          parts.shift();
        }
        const expectedOutputPath = path.join(OUTPUT_DIR, ...parts);

        expect(await readFile(expectedOutputPath, 'utf8')).toBe(expectedContent);
      }
    });
  });

  describe('when the remote server responds with an http error', () => {
    test('should throw an error', async () => {
      server.use(
        http.get(url, () => {
          return new HttpResponse(null, { status: 503 });
        }),
      );

      try {
        await downloadAndExtractWSDL(
          url,
          fromPartial({
            outputDir: OUTPUT_DIR,
          }),
        );
        expect.unreachable('downloadAndExtractWSDL() should have thrown an error');
      } catch (err) {
        assert.instanceOf(err, Error);
        expect(err.message).toMatch(/Unable.*WSDL.*/);
      }
    });
  });

  describe('when the remote server responds with an invalid content-type', () => {
    test('should throw a clear error (e.g. HTML proxy error)', async () => {
      server.use(
        http.get(url, () => {
          return new HttpResponse('<html><body>Bad Gateway</body></html>', {
            headers: {
              'content-type': 'text/html; charset=utf-8',
            },
          });
        }),
      );

      try {
        await downloadAndExtractWSDL(
          url,
          fromPartial({
            outputDir: OUTPUT_DIR,
          }),
        );
        expect.unreachable('downloadAndExtractWSDL() should have thrown an error');
      } catch (err) {
        assert.instanceOf(err, Error);
        expect(err.message).toMatch(/Invalid Content-Type/);
      }
    });
  });

  describe('when the connection is lost while downloading the archive', () => {
    test('should throw a network transport error', async () => {
      server.use(http.get(url, createInterruptedResponse));

      const error = await downloadAndExtractWSDL(url, { outputDir: OUTPUT_DIR }).then(
        () => expect.unreachable('downloadAndExtractWSDL() should have thrown an error'),
        (err: unknown) => err,
      );

      assert.instanceOf(error, NMB2BTransportError);
      // `ECONNRESET` is set by Node.js on an interrupted response, not by the
      // handler.
      expect(error).toMatchObject({ kind: 'network', code: 'ECONNRESET', url });
    });

    test('should not extract any file', async () => {
      server.use(http.get(url, createInterruptedResponse));

      await downloadAndExtractWSDL(url, { outputDir: OUTPUT_DIR }).then(
        () => expect.unreachable('downloadAndExtractWSDL() should have thrown an error'),
        (err: unknown) => {
          assert.instanceOf(err, NMB2BTransportError);
        },
      );

      expect(await readdir(OUTPUT_DIR)).toEqual([]);
    });
  });

  describe('when the archive is larger than the size limit', () => {
    /**
     * Streams a valid archive padded past the limit: tar would extract its
     * file, if it were given it.
     */
    async function createOversizedResponse() {
      const archive = await createMockArchive({
        [`${B2B_VERSION}/Flow.wsdl`]: '<!-- wsdl content -->',
      });
      const padding = new Uint8Array(1024 * 1024);
      let remaining = MAX_WSDL_ARCHIVE_SIZE;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(archive));
        },
        pull(controller) {
          if (remaining <= 0) {
            controller.close();
            return;
          }
          controller.enqueue(padding);
          remaining -= padding.length;
        },
      });

      return new HttpResponse(body, { headers: { 'content-type': 'application/gzip' } });
    }

    test('should throw a network transport error', async () => {
      server.use(http.get(url, createOversizedResponse));

      const error = await downloadAndExtractWSDL(url, { outputDir: OUTPUT_DIR }).then(
        () => expect.unreachable('downloadAndExtractWSDL() should have thrown an error'),
        (err: unknown) => err,
      );

      assert.instanceOf(error, NMB2BTransportError);
      expect(error).toMatchObject({
        kind: 'network',
        code: 'ERR_BAD_RESPONSE',
        message: expect.stringMatching(/maxContentLength/),
        url,
      });
    });

    test('should not extract any file', async () => {
      server.use(http.get(url, createOversizedResponse));

      await downloadAndExtractWSDL(url, { outputDir: OUTPUT_DIR }).then(
        () => expect.unreachable('downloadAndExtractWSDL() should have thrown an error'),
        (err: unknown) => {
          assert.instanceOf(err, NMB2BTransportError);
        },
      );

      expect(await readdir(OUTPUT_DIR)).toEqual([]);
    });
  });

  describe('when the gzipped archive is corrupt', () => {
    test('should throw a parse transport error', async () => {
      const archive = await createMockArchive({
        [`${B2B_VERSION}/Flow.wsdl`]: '<!-- wsdl content -->',
      });
      // Keep the 10-byte gzip header. `0xff` starts an invalid deflate block.
      const corruptArchive = new Uint8Array(archive).fill(0xff, 10);
      server.use(
        http.get(url, () =>
          HttpResponse.arrayBuffer(corruptArchive.buffer, {
            headers: { 'content-type': 'application/gzip' },
          }),
        ),
      );

      const error = await downloadAndExtractWSDL(url, { outputDir: OUTPUT_DIR }).then(
        () => expect.unreachable('downloadAndExtractWSDL() should have thrown an error'),
        (err: unknown) => err,
      );

      assert.instanceOf(error, NMB2BTransportError);
      expect(error).toMatchObject({ kind: 'parse', code: 'Z_DATA_ERROR', url });
    });
  });
});
