---
'@dgac/nmb2b-client': patch
---

A failed or interrupted WSDL download no longer leaves a damaged WSDL cache, nor alters an existing one: the next client creation downloads again. An archive `tar` warns about now fails with a parse `NMB2BTransportError`. The cache moves to `<XSD_PATH>/v2/`, so it is downloaded once more after the upgrade; earlier caches are ignored and can be deleted.
