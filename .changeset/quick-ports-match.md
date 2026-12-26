---
"@convex-dev/better-auth": patch
---

`registerRoutes` and `registerRoutesLazy` with `cors` now allow every origin that a wildcard in `trustedOrigins` matches, such as `http://127.0.0.1:*` or `https://*.example.com`.
