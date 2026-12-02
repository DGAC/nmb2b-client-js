import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readlink, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import lockfile from 'proper-lockfile';

import type { Config } from '../../config.ts';
import { createDebugLogger } from '../debug.ts';
import { createDir, dirExists } from '../fs.ts';
import { downloadAndExtractWSDL } from './downloadAndExtractWSDL.ts';
import { getWSDLDownloadURL } from './getWSDLDownloadURL.ts';
import { getXSDCacheDirectory } from './paths.ts';

const debug = createDebugLogger('wsdl');

export async function WSDLExists(
  config: Pick<Config, 'XSD_PATH' | 'xsdEndpoint'>,
): Promise<boolean> {
  const directory = getXSDCacheDirectory(config);

  debug(`Checking if directory ${directory} exists`);

  if (!(await dirExists(directory))) {
    return false;
  }

  const files = await readdir(directory);
  return files.length > 0;
}

const STAGING_SUFFIX = '.staging-';
const REPLACED_SUFFIX = '.replaced-';

/**
 * Removes what a process killed while downloading into `cacheDir` left behind.
 * To be called under the lock, which makes anything found there an orphan.
 */
async function removeOrphans(cacheDir: string): Promise<void> {
  const parent = path.dirname(cacheDir);
  const name = path.basename(cacheDir);
  const siblings = await readdir(parent);

  await Promise.all(
    siblings
      .filter(
        (sibling) =>
          sibling.startsWith(`${name}${STAGING_SUFFIX}`) ||
          sibling.startsWith(`${name}${REPLACED_SUFFIX}`),
      )
      .map((orphan) => {
        debug(`Removing orphan ${orphan}`);
        return rm(path.join(parent, orphan), { recursive: true, force: true });
      }),
  );
}

/**
 * Makes `stagingDir` the WSDL cache, as a whole. Takes two renames, since `rename`
 * cannot replace a non-empty directory: a client creation reading the cache in
 * between fails, and the cache is disposable if the process dies there.
 */
async function publish(stagingDir: string, cacheDir: string): Promise<void> {
  const replacedDir = `${cacheDir}${REPLACED_SUFFIX}${randomUUID()}`;

  await rename(cacheDir, replacedDir);
  await rename(stagingDir, cacheDir);
  await rm(replacedDir, { recursive: true, force: true });
}

/**
 * Rejects when `XSD_PATH` is a symlink to a missing target: the library does not
 * create the target, which may be a volume that is not mounted.
 */
async function assertXSDPathTargetExists(XSD_PATH: string): Promise<void> {
  try {
    await stat(XSD_PATH);
    return;
  } catch (err: unknown) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) {
      throw err;
    }
  }

  // `XSD_PATH` cannot be followed: either it is absent, and `download` creates
  // it, or it is a symlink to a missing target. `stat` already rejected any
  // other failure, so `lstat` only fails when `XSD_PATH` is absent.
  const isLink = await lstat(XSD_PATH).then(
    (stats) => stats.isSymbolicLink(),
    () => false,
  );
  if (!isLink) {
    return;
  }

  const target = path.resolve(path.dirname(XSD_PATH), await readlink(XSD_PATH));
  throw new Error(`XSD_PATH ${XSD_PATH} is a symlink to a missing target: ${target}`);
}

export type DownloadOptions = Pick<Config, 'flavour' | 'security' | 'XSD_PATH'> &
  Partial<Pick<Config, 'xsdEndpoint' | 'ignoreWSDLCache'>>;

/**
 * Fills the WSDL cache under `XSD_PATH`, which may be a symlink. What is under
 * `XSD_PATH` belongs to the library: a change made there by hand is not
 * supported.
 */
export async function download(config: DownloadOptions): Promise<void> {
  await assertXSDPathTargetExists(config.XSD_PATH);

  const outputDir = getXSDCacheDirectory(config);

  if (!(await dirExists(outputDir))) {
    debug(`Creating directory ${outputDir}`);
    await createDir(outputDir);
  }

  debug(`Acquiring lock for folder ${outputDir}`);
  const releaseLock = await lockfile.lock(outputDir, {
    retries: 5,
  });

  try {
    await removeOrphans(outputDir);

    debug(`Lock acquired. Testing WSDL existence ...`);

    const hasWSDL = await WSDLExists(config);

    if (!config.ignoreWSDLCache && hasWSDL) {
      debug('WSDL found');
      return;
    }

    const url = await getWSDLDownloadURL(config);
    const stagingDir = `${outputDir}${STAGING_SUFFIX}${randomUUID()}`;

    try {
      await mkdir(stagingDir);
      await downloadAndExtractWSDL(url, {
        security: config.security,
        outputDir: stagingDir,
      });
      await publish(stagingDir, outputDir);
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  } finally {
    await releaseLock();
  }
}
