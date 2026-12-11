---
"@convex-dev/better-auth": patch
---

Preserve creation-order pagination for unique session-token queries with expiry or ownership filters. Use the token-only index for each token and retain the remaining predicates when merging pages.
