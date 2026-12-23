---
"@convex-dev/better-auth": patch
---

Fix the Next.js and TanStack Start handlers losing the browser's
`Sec-Fetch-Mode`. Better Auth saw every proxied request as a browser fetch, so
page navigations to endpoints such as `/oauth2/authorize` showed redirect JSON
instead of redirecting. With the real value restored, Better Auth also applies
its cross-site navigation check to sign-in and sign-up again.
