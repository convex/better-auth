---
"@convex-dev/better-auth": patch
---

Local Install schema generation no longer indexes `user.userId` when the
`convex()` plugin, which declares the field, isn't used.
