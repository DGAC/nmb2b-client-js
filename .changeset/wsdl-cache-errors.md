---
'@dgac/nmb2b-client': patch
---

When a client creation cannot load a service from the WSDL cache, or `XSD_PATH` is a symlink to a missing target, the error now says so and how to refresh the cache.
