---
"@convex-dev/better-auth": patch
---

Check the public key type of legacy keys without an algorithm before signing, exporting or rotating Convex JWT keys. This keeps an RS256 configuration from exporting or deleting another plugin's Ed25519 key.
