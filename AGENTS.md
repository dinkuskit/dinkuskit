# Agent Contract

Public repository for `@dinkuskit/website` — the EmDash-powered DinkusKit website and merchant account foundation. Assume every committed byte is public.

Org vision, roadmap, and contribution rules: https://github.com/dinkuskit/.github (`docs/CHARTER.md` for website scope).

## Verify first

Requires Node `>=24.15.0 <25` (`.nvmrc`: `24.22.0`).

```sh
npm run audit:repo
npm run typecheck
npm run build
npm run verify
```

Use targeted `npm run test:<suite>` (for example `test:access-gate`, `test:docs`, `test:account`, `test:merchant`, `test:smoke`) while iterating, and `node scripts/verify-ci.mjs merchant|accounts|site` (`--check` lists shards) for CI-shard parity. Runnable site changes need build/typecheck and route smoke proof; visual claims need browser evidence. Never equate a stub or fixture with live auth, registry install, or hosted service availability.

## Hard boundaries & traps

- **Domain ownership**: Build on EmDash with upstream native blocks; plugins must stay EmDash Registry-sandbox compatible. Keep EmDash editor identities separate from merchant accounts (Better Auth handles merchant authentication; DinkusKit owns stable merchant identity, explicit per-site grants, and service authorization). Never duplicate Inventory (stock truth), Commerce (catalog, prices, checkout, orders), or Payments (processors).
- **`/_emdash` Access & agent-token gate**: Admits only Access-verified emails on `EMDASH_OPERATOR_ALLOWLIST` and Access-verified service tokens on `EMDASH_OPERATOR_SERVICE_TOKENS` (Editor only, never Admin, and only after an enabled Admin exists). Agents never use an operator's identity; CMS edits use a scoped EmDash API token (`ec_pat_`) without a cookie on `/_emdash/api/{mcp,content,schema,menus,taxonomies,media,sections,widget-areas,revisions}` (never `media/file`), only once an Admin exists (`docs/DEPLOY.md`, `website-agent-api-tokens-20261027`). Docs publish sends its own EmDash token beside its service token.
- **DinkusGuide pilot**: Defaults off. When enabled, only the configured installed plugin's exact `GET config` and `POST ask` public routes bypass the outer namespace guard (`docs/dinkusguide-pilot.md`).
- **Public-safe & ledger**: Never commit credentials, `.env`/`.dev.vars`, tenant data, production secrets, private repo coordinates, or unrelated history; use synthetic fixtures only (`scripts/audit-repo.mjs` checks forbidden paths). Keep generated output under ignored paths. Product decisions flow through GrillTrack — never hand-edit `.grilltrack/` (use `./scripts/grilltrack --project . validate|show`).

## Gates

Use isolated worktrees (one writer per slice). Automated review is evidence, not merge authority. Never publish, merge, deploy, alter live accounts/billing/secrets/permissions, or send external messages without explicit owner approval.
