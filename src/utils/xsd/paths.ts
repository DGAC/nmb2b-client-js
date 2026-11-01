import { createHash } from 'node:crypto';
import path from 'node:path';

import type { Config } from '../../config.ts';
import { B2B_VERSION, type B2BFlavour } from '../../constants.ts';

/**
 * Bumped when a cache written by an earlier version cannot be trusted: earlier
 * caches are then left aside rather than read. Up to 3.2.0, a failed download
 * could leave a damaged WSDL cache directly in `XSD_PATH`.
 */
const CACHE_LAYOUT = 'v2';

function getEndpointHash(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex').slice(0, 8);
}

export function getXSDCacheDirectory(config: Pick<Config, 'XSD_PATH' | 'xsdEndpoint'>): string {
  if (config.xsdEndpoint) {
    const hash = getEndpointHash(config.xsdEndpoint);
    return path.join(config.XSD_PATH, CACHE_LAYOUT, `${B2B_VERSION}-${hash}`);
  }

  return path.join(config.XSD_PATH, CACHE_LAYOUT, `${B2B_VERSION}-network-manager`);
}

export function getServiceWSDLFilePath({
  service,
  flavour,
  XSD_PATH,
  xsdEndpoint,
}: {
  service: string;
  flavour: B2BFlavour;
  XSD_PATH: string;
  xsdEndpoint?: string;
}): string {
  const directory = getXSDCacheDirectory({ XSD_PATH, xsdEndpoint });
  return path.join(directory, `${service}_${flavour}_${B2B_VERSION}.wsdl`);
}
