# Pass service

A Cloudflare Worker a merchant runs instead of using dinkuskit.com for Connect, store keys, five-minute passes, the public key set, and checkout settings. It calls the same account functions as the website. Sign-in and the account pages stay on dinkuskit.com.

Legacy deploy steps, the ownership map, and the order of the other four pieces are preserved in [docs/legacy-pass-service.md](../docs/legacy-pass-service.md) (current direct store setup is in [docs/self-hosting.md](../docs/self-hosting.md)). The ids in `wrangler.jsonc` are placeholders. The signing key and the owner token are Worker secrets, not file contents.

`npm run test:pass-service` builds this Worker with `wrangler deploy --dry-run` and walks a store through Connect on that build. It does not deploy.
