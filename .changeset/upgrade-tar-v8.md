---
'@dgac/nmb2b-client': patch
---

Upgrade `tar` to v8, which fixes [GHSA-25mm-r35j-6hgm](https://github.com/advisories/GHSA-25mm-r35j-6hgm). Based on the advisory, this library did not use the vulnerable code path. The WSDL archive is now downloaded in full, up to 50 MB, before it is extracted.
