---
"@convex-dev/better-auth": patch
---

Cache the `/convex/jwks` response for a minute. Set `jwksCacheMaxAgeSeconds` in
the Convex plugin to change the time, or to `0` to turn it off.
