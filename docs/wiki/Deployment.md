# Deployment

The site is the Cloudflare Worker **`numetal-site`**, with `numetal.xyz` + `www` attached as custom domains.

## Build & deploy

```bash
npm install
export CLOUDFLARE_API_TOKEN=...     # Workers Scripts + Account scope
export CLOUDFLARE_ACCOUNT_ID=...
npm run deploy                       # astro build → postbuild → wrangler deploy
```

`npm run build` runs `astro build`, then **`scripts/fix-wrangler.mjs`** (postbuild) rewrites the adapter-generated `dist/server/wrangler.json` to:

- set the Worker name to `numetal-site`,
- strip the unused `SESSION` (KV) and `images` bindings the adapter adds,
- bake in the `numetal.xyz` + `www.numetal.xyz` **custom-domain routes** so they survive every deploy.

## Secret

`BASE_RPC_URL` (an Alchemy **Base mainnet** URL, `https://base-mainnet.g.alchemy.com/v2/…`) powers `/fees/events`. It is a **Worker secret**, never in the repo:

```bash
wrangler secret put BASE_RPC_URL          # or the Cloudflare API /secrets endpoint
```

Everything else (`/fees`, `/fees/data` balances + price) runs on public RPCs and works without it.

## Custom domains — note

The Cloudflare **API token cannot** attach Worker custom domains (`10405 Method not allowed for this authentication scheme`). **`wrangler deploy` can**, via the `routes: [{ pattern, custom_domain: true }]` baked in by the postbuild script. Don't try to attach them with a raw API call.

## Rollback

The previous static site lives in a **parked Cloudflare Pages project** (`numetal-website`, currently domainless). To roll back: remove the custom domains from the Worker and re-attach them to that Pages project.

## Source of truth (reconciled 2026-12-03)

`main` now reproduces the live Worker. The 13 Nov 2026 API upload had been built from
`fix/rename-gokhan-ventures` (never merged) plus an uncommitted fees retry patch. That branch
is merged, and the fees engine was rewritten (`src/lib/fees.ts`): whole-result cache 120 s with
stale-while-revalidate up to 24 h, one call per price source per refresh (2.5 s timeout, no
retries), 429s negative-cached (Retry-After honoured, 2-15 min), the 7 chain reads in one
JSON-RPC batch. `/fees/data` returns `cache`, `stale`, `age_s`, `fetched_at` and a `refresh`
trace. Two intentional differences from the 13 Nov upload: the Turnstile widget/CSP is gone
(removed on the branch on 27 Nov) and the fees retry patch is superseded.

`scripts/fix-wrangler.mjs` pins `compatibility_date` 2026-04-15 and the observability settings
to match the live Worker.

## CI

`.github/workflows/deploy.yml` builds, tests and deploys on every push to `main`
(and on manual dispatch). It needs two repository secrets:

- `CLOUDFLARE_API_TOKEN`: Workers Scripts:Edit + Account:Read (+ Workers Routes:Edit on numetal.xyz
  for the custom domains)
- `CLOUDFLARE_ACCOUNT_ID`

Until both are set the job still builds and tests, then skips the deploy step. Worker responses
are not stored in the zone cache, so no purge step is needed.

Alternative: **Workers Builds** in the dashboard (Worker `numetal-site` -> Settings -> Build ->
Connect repo, build command `npm run build`, deploy command
`npx wrangler deploy -c dist/server/wrangler.json`). Use one or the other, not both.

Rollback: Cloudflare dashboard -> `numetal-site` -> Deployments -> roll back to an earlier version.
