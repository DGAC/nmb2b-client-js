# Network Manager B2B Client

![License](https://img.shields.io/npm/l/@dgac/nmb2b-client.svg)
![NodeVersion](https://img.shields.io/node/v/@dgac/nmb2b-client.svg)
[![PackageVersion](https://img.shields.io/npm/v/@dgac/nmb2b-client.svg)](https://npmjs.com/package/@dgac/nmb2b-client)
![Downloads](https://img.shields.io/npm/dm/@dgac/nmb2b-client)
![Test](https://github.com/DGAC/nmb2b-client-js/workflows/Build,%20test,%20publish/badge.svg?branch=master)
[![codecov](https://codecov.io/gh/DGAC/nmb2b-client-js/branch/master/graph/badge.svg)](https://codecov.io/gh/DGAC/nmb2b-client-js)

Exposes a general purpose Javascript library to interact with NM B2B web services. The idea is to abstract pain points while offering an API that maps the NM B2B WS API.

NM target version: **27.0.0**

## Simple usage example

https://github.com/DGAC/nmb2b-client-js-example

# Features

- No WSDL/XSD dependency. The library will download and cache those on start up.
- Natural serialization/deserialization of certain types.

For instance, the `Flow.retrieveOTMVPlan` query expects a `day` attribute with the XSD type `DateYearMonthDay`. This type is a string, representing a date in the `YYYY-MM-DD` format. This library allows you to pass a traditional JS Date object instead.

```typescript
const res = await Flow.retrieveOTMVPlan({
  dataset: { type: 'OPERATIONAL' },
  day: new Date(),
  otmvsWithDuration: { item: [{ trafficVolume: 'LFERMS' }] },
});
```

- Request object key reordering when needed.

In SOAP, key order matters.

```typescript
// OK
await Flow.retrieveOTMVPlan({
  dataset: { type: 'OPERATIONAL' },
  day: new Date(),
  otmvsWithDuration: { item: [{ trafficVolume: 'LFERMS' }] },
});

// Would normally fail
await Flow.retrieveOTMVPlan({
  day: new Date(),
  dataset: { type: 'OPERATIONAL' },
  otmvsWithDuration: { item: [{ trafficVolume: 'LFERMS' }] },
});
```

The library reorders request object keys to match what's expressed in the XSD/WSDL. Therefore, the second example works fine.

- TypeScript support.

The following example will raise a type error.

```typescript
// Raises a type error
await Flow.retrieveOTMVPlan({
  dataset: { type: 'OPERATIONNAL' }, // Notice the typo
  day: new Date(),
  otmvsWithDuration: { item: [{ trafficVolume: 'LFERMS' }] },
});
```

- Debug output

Debug output is controlled via the [`debug`](https://npmjs.com/package/debug) package. All debug output from this library is scoped under `@dgac/nmb2b-client` namespace.

Just set a `DEBUG=@dgac/nmb2b-client*` environment variable :
[![asciicast](https://asciinema.org/a/xWovjkKlkqePBolRl3OqAFBi8.svg)](https://asciinema.org/a/xWovjkKlkqePBolRl3OqAFBi8)

- Hooks

Custom user provided callbacks to be executed when a SOAP query is either started or completed.

# Usage

## Main service

```typescript
import { createB2BClient } from '@dgac/nmb2b-client';

// See below for more information about the security argument
const client = await createB2BClient({ security });

const res = await client.Airspace.queryCompleteAIXMDatasets();
```

## Per domain service

```typescript
import { createAirspaceClient } from '@dgac/nmb2b-client';

// See below for more information about the security argument
const Airspace = await createAirspaceClient({ security });

const res = await Airspace.queryCompleteAIXMDatasets();
```

## Error handling

- `NMB2BError` (_reply error_): NM processed the request and returned a reply whose status is not `OK`.
- `NMB2BTransportError` (_transport error_): no usable B2B reply was obtained, on a query or while loading the WSDL in `create*Client`. `kind` tells what went wrong (`network`, `http`, `parse` or `fault`), along with `code` (system error code), `httpStatus` and `url` when known. The library does not retry: decide from these fields.
- Any other error is a configuration error, a bug in the library, or an error thrown by your own hooks: retrying will not help. When `create*Client` cannot load a service from the WSDL cache, the error names the cache directory and says how to refresh it: see [WSDL cache](#wsdl-cache).

None of the errors the library throws carries the credentials given to the client, nor a `cause`, so they can be logged or forwarded to an error tracker. One exception, outside the library's own errors: when your own code (an `onRequestSuccess` hook) throws something other than an `Error`, `onRequestError` hooks receive an `Error('Unknown error')` whose `cause` is that value. `NMB2BTransportError.body` holds the raw response body: it is non-enumerable, and unfiltered server content.

```typescript
import { createAirspaceClient, NMB2BError, NMB2BTransportError } from '@dgac/nmb2b-client';

try {
  const Airspace = await createAirspaceClient({ security });

  const res = await Airspace.queryCompleteAIXMDatasets();
} catch (err) {
  if (err instanceof NMB2BError) {
    if (err.status === 'OBJECT_NOT_FOUND') {
      // ...
    }
  }

  if (err instanceof NMB2BTransportError) {
    switch (err.kind) {
      case 'network': // err.code: 'ECONNRESET', 'ECONNABORTED'…
      case 'http': // err.httpStatus, err.body
      case 'parse':
      case 'fault':
      // ...
    }
  }

  // ...
}
```

## WSDL cache

On creation, a client downloads the WSDL and XSD files of the NM B2B version it targets, once, and caches them on the disk. Later client creations read them from the cache, without any request.

- `XSD_PATH` (default `/tmp/b2b-xsd`): where the cache is stored. It may be a symlink, for instance to a mounted volume; its target must exist, the library does not create it.
- `ignoreWSDLCache: true`: downloads the files again when the client is created, and replaces the cache with them. Meant to be set when a process starts: a process that already loaded a service keeps it in memory.

```typescript
const client = await createB2BClient({ security, XSD_PATH: '/var/cache/b2b-xsd' });
```

The cache is disposable: deleting the whole cache directory is supported, and the next client creation downloads the files again. Changing files inside it by hand is not supported.

When a client creation cannot load a service from the cache, the error names the cache directory: the cache may be incomplete, for instance when NM served an incomplete archive. Delete this directory, or create the client with `ignoreWSDLCache: true`, to download the files again. The library does not do it by itself.

## B2B Security

Every request to the NM B2B web services must be authenticated using a client certificate. This library needs to be initialized with a `security` object, containing the certificate, key and passphrase associated.

### With P12 certificate

```javascript
import fs from 'node:fs';

const security = {
  pfx: fs.readFileSync('/path/to/cert.p12'),
  passphrase: 'your-passphrase',
};

const client = await createB2BClient({ security });
```

### With PEM certificate

```javascript
import fs from 'node:fs';

const security = {
  cert: fs.readFileSync('/path/to/cert.pem'),
  key: fs.readFileSync('/path/to/cert.key'),
  passphrase: 'your-passphrase',
};

const client = await createB2BClient({ security });
```

## Hooks

Hooks are user provided callbacks which will be executed during the SOAP query process.

Basic example :

```typescript
const client = await createB2BClient({
  // ... other options,
  hooks: [
    function onRequestStart({ service, query, input }) {
      console.log(`Query ${query} of service ${service} was invoked with input`, input);
    },
  ],
});
```

A hook can return an optional object containing success / error hooks :

```typescript
const client = await createB2BClient({
  // ... other options,
  hooks: [
    function onRequestStart({ service, query, input }) {
      const startTime = new Date();

      console.log(`Query ${query} of service ${service} was invoked with input:`, input);

      return {
        onRequestSuccess: ({ response }) => {
          const durationMs = Date.now() - startTime.getTime();
          console.log(`Query took ${durationMs}ms`);
          console.log(`Query responded with`, response);
        },
        onRequestError: ({ error }) => {
          const durationMs = Date.now() - startTime.getTime();
          console.log(`Query took ${durationMs}ms`);
          console.log(`Query failed with error ${error.message}`);
        },
      };
    },
  ],
});
```

Hooks can also be async :

```typescript
const client = await createB2BClient({
  // ... other options,
  hooks: [
    async function onRequestStart({ service, query, input }) {
      await sendLog(`Query ${query} of service ${service} was invoked`);
    },
  ],
});
```

To get proper typescript support when creating custom hooks, a `createHook()` function helper is now exported :

```typescript
import { createHook } from '@dgac/nmb2b-client';

const withPrometheusMetrics = createHook(({ service, query }) => {
  prometheusCounter.inc({ service, query, status: 'started' });

  return {
    onRequestSuccess: () => prometheusCounter.inc({ service, query, status: 'completed' }),
    onRequestError: () => prometheusCounter.inc({ service, query, status: 'completed' }),
  };
});

// ... in another file

const b2bClient = await createB2BClient({
  // ... other options
  hooks: [withPrometheusMetrics],
});
```

Hook parameters are a union with one variant per query, discriminated by `service` and `query`. Narrowing on both types `input` and `response` as the caller of that query sees them, with no cast:

- `input` is the request given to the query, before `sendTime` is injected: `sendTime` may be absent.
- `response` is the deserialized reply returned to the caller, with `status: 'OK'`.

```typescript
import { createHook } from '@dgac/nmb2b-client';

const withFlightPlanCount = createHook(() => ({
  onRequestSuccess: ({ service, query, response }) => {
    if (service === 'Flight' && query === 'queryFlightPlans') {
      // `response` is a `FlightPlanListReply & { status: 'OK' }`
      flightPlansGauge.set(response.data?.summaries?.length ?? 0);
    }
  },
}));
```

# Contributing

AI tools are welcome, but issues, comments and pull request descriptions must be written in your own voice. See [AI_POLICY.md](./AI_POLICY.md).
