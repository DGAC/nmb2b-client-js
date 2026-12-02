import { AssertionError } from 'node:assert';

import { createClientAsync, type Client as SoapClient } from 'soap';

import type { B2BRequest, Reply } from '../Common/types.ts';
import { getSoapEndpoint, type Config } from '../config.ts';
import { prepareSecurity } from '../security.ts';
import type { SoapOptions } from '../soap.ts';
import { deserializer as customDeserializer } from '../utils/transformers/index.ts';
import { assert } from './assert.ts';
import type { SoapQueryHook } from './hooks/hooks.ts';
import { applyHooks } from './hooks/index.ts';
import { logHook } from './hooks/withLog.ts';
import { assertOkReply, injectSendTime, type WithInjectedSendTime } from './internals.ts';
import { NMB2BError } from './NMB2BError.ts';
import { sanitizeError } from './sanitizeError.ts';
import { prepareSerializer } from './transformers/serializer.ts';
import { getServiceWSDLFilePath, getXSDCacheDirectory } from './xsd/paths.ts';

export type SoapQueryDefinition<TInput extends B2BRequest, TResult extends Reply> = {
  /**
   * Name of the service.
   */
  service: string;

  /**
   * Name of the query.
   *
   * Will be used to infer the soap-client query function name if `executeQuery` is not defined.
   */
  query: string;

  /**
   * Given a SoapClient, return the schema for the input of this query.
   *
   * Will be used to build a serializer.
   */
  getSchema: (client: SoapClient) => unknown;

  /**
   * Optional getter to extract the correct query function from a `SoapClient`.
   *
   * By default, will use `SoapClient[${query}Async]`
   */
  executeQuery?: (
    client: SoapClient,
  ) => (values: TInput, options?: SoapOptions) => Promise<[TResult]>;
};

export function createSoapQueryDefinition<TInput extends B2BRequest, TResult extends Reply>(
  queryDefinition: SoapQueryDefinition<TInput, TResult>,
) {
  return queryDefinition;
}

export async function createSoapService<TDefinitions extends ServiceDefinition>({
  serviceName,
  config,
  queryDefinitions,
}: {
  serviceName: string;
  config: Config;
  queryDefinitions: TDefinitions;
}): Promise<SoapService<TDefinitions>> {
  const WSDL = getServiceWSDLFilePath({
    service: serviceName,
    flavour: config.flavour,
    XSD_PATH: config.XSD_PATH,
    xsdEndpoint: config.xsdEndpoint,
  });

  const security = prepareSecurity(config);

  const client = await createClientAsync(WSDL, { customDeserializer }).catch((err: unknown) => {
    throw wsdlCacheError(err, { serviceName, config });
  });

  client.setSecurity(security);
  // Before the query functions are built: `setEndpoint` recreates the methods
  // of the client.
  if (config.endpoint) {
    client.setEndpoint(getSoapEndpoint(config));
  }

  // Building the query functions also depends on the WSDL cache: they are built
  // from the schemas read from it. A truncated XSD can parse without error, and
  // the missing types then only show here ("Could not find serializer").
  try {
    return createSoapServiceFromSoapClient({ config, client, queryDefinitions });
  } catch (err: unknown) {
    throw wsdlCacheError(err, { serviceName, config });
  }
}

/**
 * A service that cannot be loaded from the WSDL cache: the cache may be
 * incomplete, or a query definition may be wrong, which looks the same.
 * Thrown without `cause` (ADR 0002).
 */
function wsdlCacheError(
  err: unknown,
  { serviceName, config }: { serviceName: string; config: Config },
): Error {
  const directory = getXSDCacheDirectory(config);
  const original = err instanceof Error ? err.message : String(err);

  return new Error(
    `Could not load ${serviceName} from the WSDL cache: ${original}\n` +
      `The WSDL cache in ${directory} may be incomplete. ` +
      'To refresh it, delete this directory, or create the client with `ignoreWSDLCache: true`.',
  );
}

export function createSoapServiceFromSoapClient<TDefinitions extends ServiceDefinition>({
  client,
  config,
  queryDefinitions,
}: {
  client: SoapClient;
  config: Config;
  queryDefinitions: TDefinitions;
}): SoapService<TDefinitions> {
  const soapQueryFunctions = Object.fromEntries(
    Object.entries(queryDefinitions).map(([queryName, queryDefinition]) => [
      queryName,
      buildQueryFunctionFromSoapDefinition({
        queryDefinition,
        client,
        hooks: [logHook, ...config.hooks],
      }),
    ]),
  );

  return {
    __soapClient: client,
    config,
    ...soapQueryFunctions,
  } as SoapService<TDefinitions>;
}

export type SoapService<TDefinitions extends ServiceDefinition> = {
  readonly __soapClient: SoapClient;
  readonly config: Config;
  /** @internal */
  readonly __definitions: TDefinitions;
} & {
  [TKey in keyof TDefinitions]: ExtractSoapQuery<TDefinitions[TKey]>;
};

export type ExtractQueryDefinitions<TService> = TService extends {
  readonly __definitions: infer TDefinitions;
}
  ? TDefinitions
  : never;

function buildQueryFunctionFromSoapDefinition<TInput extends B2BRequest, TResult extends Reply>({
  queryDefinition,
  client,
  hooks,
}: {
  queryDefinition: SoapQueryDefinition<TInput, TResult>;
  client: SoapClient;
  hooks: Array<SoapQueryHook>;
}): (input: WithInjectedSendTime<TInput>, options?: SoapOptions) => Promise<TResult> {
  const schema = queryDefinition.getSchema(client);

  assert(
    typeof schema === 'object' && schema !== null,
    `Could not find serializer for query ${queryDefinition.service}.${queryDefinition.query}`,
  );

  const serializer = prepareSerializer<TInput>(schema);

  let queryFn = queryDefinition.executeQuery
    ? queryDefinition.executeQuery(client)
    : (client[`${queryDefinition.query}Async`] as
        | undefined
        | ((values: TInput, options?: SoapOptions) => Promise<[TResult]>));

  assert(
    typeof queryFn === 'function',
    `Could not find query function for query ${queryDefinition.service}.${queryDefinition.query}`,
  );

  queryFn = queryFn.bind(client);

  return applyHooks<WithInjectedSendTime<TInput>, TResult>({
    service: queryDefinition.service,
    query: queryDefinition.query,
    hooks,
    queryFn: async (input, options?): Promise<TResult> => {
      try {
        const withSendTime: TInput = injectSendTime(input);

        const [result] = await queryFn(serializer(withSendTime), options);

        assertOkReply(result);
        return result;
      } catch (err: unknown) {
        if (err instanceof AssertionError || err instanceof NMB2BError) {
          throw err;
        }

        throw sanitizeError(err, {
          service: queryDefinition.service,
          query: queryDefinition.query,
          messagePrefix: `[Query ${queryDefinition.service}.${queryDefinition.query}] Error thrown during query execution: `,
        });
      }
    },
  });
}

// oxlint-disable-next-line typescript/no-explicit-any
type ServiceDefinition = Record<string, SoapQueryDefinition<any, any>>;

type ExtractSoapQuery<T extends SoapQueryDefinition<B2BRequest, Reply>> =
  T extends SoapQueryDefinition<infer TInput, infer TResult>
    ? (input: WithInjectedSendTime<TInput>, options?: SoapOptions) => Promise<TResult>
    : never;
