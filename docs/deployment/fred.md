# Deploying Alberto on Manifest Network

Alberto's staging build runs as a container on a Manifest Network lease, on a
provider that runs [Fred](https://github.com/manifest-network/fred). Every push
to `main` updates it. Production is not on a lease yet; see
[Not done yet](#not-done-yet).

| | Staging | Production |
|---|---|---|
| Chain | Manifest testnet | Manifest mainnet (planned) |
| Lease service name | `alberto-staging` | `alberto` |
| Image | `ghcr.io/liftedinit/alberto-staging` | `ghcr.io/liftedinit/alberto` |
| Build | `npm run build:staging` | `npm run build:prod` |
| GitHub environment | `staging` (branch `main` only) | `production` (release tags, approval required) |
| Trigger | push to `main` | planned: release tag |
| Public hostname | `qa.liftedinit.tech`, through a Cloudflare Worker | planned: `alberto.app` |

## What a push to `main` does

All of it is in `.github/workflows/ci.yml`.

1. **Test** and **Build** run as before. Build produces the staging and prod
   bundles.
2. **Image** puts each bundle in an Nginx image (`deploy/Containerfile`), adds
   `/release.json` with the release ID, runs the image the way a provider does
   (read-only root filesystem, no capabilities) and checks it with
   `deploy/lease/smoke.ts`. Pull requests stop here. On `main` both images are
   pushed to GHCR and referenced by digest from then on.
3. **Deploy staging lease** runs `deploy/lease/lease.ts deploy` in the
   `staging` environment, which holds the wallet. It:
   - moves any PWR in the wallet into the lease credit (see [Credit](#credit));
   - finds the wallet's lease by its service name, and creates one if there is
     none;
   - otherwise sends the new image to the provider, after checking that the
     lease runs an image from this deployment's repository;
   - waits until the provider reports the new release active and running that
     exact digest, then checks the public URL: `/healthz`, the app shell, its
     entry script, the security headers and `/release.json`;
   - puts the previous release back if any of that fails;
   - then points `qa.liftedinit.tech` at the lease and checks that it serves
     the same release (see [The public hostname](#the-public-hostname)).

A run never replaces a release made by a newer run: release IDs are
`<commit>-<run id>-<attempt>` and an older run stops with the outcome
`superseded`.

The lease URL is in the run summary and on the `staging` environment page. It
looks like `alberto-staging-<hash>.<provider>.testnet.manifest0.net`. The hash
comes from the lease's UUID, so **a new lease has a new URL**.

## One-time setup

1. Create a wallet for the deployment and store its mnemonic as the secret
   `MANIFEST_MNEMONIC` on the `staging` environment. Nothing else may hold it:
   not a repository secret, not the `production` environment.
2. Give the wallet testnet MFX for fees and PWR for credit. The first deploy
   moves the PWR into the credit account by itself.
3. Merge to `main` once with the deploy switch off. This publishes the two
   images.
4. Make both GHCR packages public (github.com/orgs/liftedinit/packages, then
   the package, Package settings, Change visibility). Providers pull without
   credentials, and the deploy job stops if it cannot do the same.
5. Set the repository variable `STAGING_DEPLOY_ENABLED` to `true`. The next push
   to `main`, or a re-run of the last one, creates the lease.

### Settings

| Name | Where | Meaning |
|---|---|---|
| `MANIFEST_MNEMONIC` | secret, `staging` environment | The deployment wallet. Required. |
| `STAGING_DEPLOY_ENABLED` | repository variable | `true` turns on the deploy job and the daily top-up. Anything else: images are still built and published, nothing touches the lease. |
| `MANIFEST_LEASE_UUID` | variable, `staging` environment | Optional. Pins the lease to update. With it set, a missing lease is an error and none is created. |
| `MANIFEST_SKU` | variable, `staging` environment | Optional. SKU for a new lease. Default `docker-micro`. It does not change an existing lease. |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | secrets, `staging` environment | Let the deploy job publish the Worker. See [The public hostname](#the-public-hostname). |
| `STAGING_WORKER_ENABLED` | repository variable | `true` makes the deploy job publish the Worker and check `qa.liftedinit.tech`. Anything else: the lease is deployed and the hostname is left alone. |

## Operations

The **Staging lease** workflow (`.github/workflows/staging-lease.yml`) runs one
command against the lease. Start it from the Actions tab, on `main`.

| Command | Use |
|---|---|
| `plan` | Report the wallet, its credit and what a deploy would do. Sends no transaction. |
| `topup` | Move the wallet's PWR into credit and report how long the credit lasts. Also runs daily. |
| `resume` | Finish a lease creation that stopped after the chain transaction but before the provider got the manifest. Give the lease UUID, image and release ID from the failed run. |

To run the script from a checkout, for a `plan` for example:

```sh
cd deploy/lease
bun install --frozen-lockfile --ignore-scripts
MANIFEST_MNEMONIC=... ALBERTO_DEPLOYMENT=staging MANIFEST_NETWORK=testnet bun run lease.ts plan
```

To go back to an earlier build, revert the commit on `main`. Deploys only move
forward: there is no command that puts an older image on the lease.

If a run ends with a summary marked **CRITICAL**, the script stopped without
knowing what the lease runs. Run `plan` before anything else.

If the lease is gone (closed for lack of credit, or closed by hand), fund the
credit account and re-run the **Deploy staging lease** job of the last run on
`main`: it creates a new lease, with a new URL.

## Credit

A lease is paid from the wallet's credit account, by the second. When the
credit runs out the provider closes the lease.

`docker-micro` on testnet costs 1.8 PWR per hour, 43.2 PWR per day (measured
on 2026-12-09).

**To add credit, send PWR to the deployment wallet.** The top-up moves all PWR
in the wallet into credit. It runs before each deploy and once a day, and you
can start it by hand (`topup` above) right after a deposit. Only send what is
meant for the lease: the wallet keeps its MFX for fees and no PWR.

Every deploy and top-up reports the remaining runway, and warns when it is
under 14 days.

The top-up does not use the testnet faucet. The faucet refuses requests from
GitHub's runners ("Access denied"), and it gives 10 PWR per address per day,
less than a quarter of what the lease costs. The top-up only exists on testnet;
`topup` refuses on mainnet, where credit is funded by hand.

## The public hostname

The lease's own hostname changes when the lease is recreated, and the app
depends on its hostname: wallets are stored per origin, the Web3Auth allowlist
names it, and the default network endpoints are the relative paths `/api` and
`/api/legacy`. So people use `qa.liftedinit.tech`, and a Cloudflare Worker
(`deploy/worker/`) on that hostname fetches the files from the lease.

| Request to `qa.liftedinit.tech` | Answered by |
|---|---|
| Anything over plain HTTP | The Worker: a `308` redirect to HTTPS. |
| `/api`, `/api/...` | The servers behind the hostname's DNS record, as before. They proxy the ledger nodes. |
| Anything else, `GET` or `HEAD` | The lease. Cookies and credentials are not forwarded. |
| Anything else, other methods | The Worker: `405`. |

After each lease deploy, the same job runs `wrangler deploy` with the lease
hostname it just verified, then runs the smoke checks on
`https://qa.liftedinit.tech` and checks that plain HTTP is redirected. The
`resume` command of the **Staging lease** workflow does the same after a
recovery. A recreated lease therefore needs no manual step. This part runs
only when `STAGING_WORKER_ENABLED` is `true`
(`.github/actions/staging-worker`).

### Setup

Done once for staging; kept here for a rebuild and for production.

1. In Cloudflare, under **Workers & Pages**, create an empty Worker named
   `alberto-staging` (the Hello World starter). The token below can deploy to
   an existing Worker but cannot create one.
2. Under **Manage account** > **Account API tokens**, create a token with two
   policies:

   | Scope | Permission |
   |---|---|
   | **Specified Workers**: `alberto-staging` | **Editor** |
   | The zone `liftedinit.tech` | **Workers Routes Write** |

   No IP filter: the runners' addresses change.
3. Store it as the secret `CLOUDFLARE_API_TOKEN` on the `staging` environment,
   and the account ID as `CLOUDFLARE_ACCOUNT_ID`.
4. Set the repository variable `STAGING_WORKER_ENABLED` to `true` and re-run
   the **Deploy staging lease** job. From then on `qa.liftedinit.tech` is
   served from the lease.

### Taking the Worker off

Delete the route `qa.liftedinit.tech/*` (Cloudflare dashboard, the zone,
Workers Routes), or the Worker `alberto-staging` itself. The hostname is then
answered by the servers behind its DNS record again, immediately. Set
`STAGING_WORKER_ENABLED` to anything but `true` first, or the next deploy puts
the route back.

### Limits

- The Workers free plan allows 100,000 requests per day for the whole
  account. Every request to `qa.liftedinit.tech` counts, `/api` included.
  Past the limit Cloudflare answers with error 1027, unless the route is set to
  "fail open" in the dashboard, which sends requests to the old servers.
- If the check of `qa.liftedinit.tech` fails after the Worker is published,
  the job fails and nothing is rolled back: the lease is healthy at that point,
  so the fault is in the Worker or in Cloudflare. Take the Worker off, or fix
  it and re-run.

## Files

| | |
|---|---|
| `deploy/Containerfile`, `deploy/nginx/` | The image: unprivileged Nginx on port 8080 serving `build/`. |
| `deploy/lease/lease.ts` | The `deploy`, `plan`, `resume` and `topup` commands. |
| `deploy/lease/smoke.ts` | The checks run on the image in CI and on the lease after a deploy. |
| `deploy/lease/lease.test.ts` | Tests of the flows against a fake chain and provider: `bun test`. |
| `deploy/worker/` | The Cloudflare Worker, its `wrangler.toml` and its tests. |

## Not done yet

- **Production.** A mainnet lease updated on release tags, from the
  `production` environment, with its own wallet and a Worker on `alberto.app`.
  That hostname has real traffic, so its `/api` requests should bypass the
  Worker through a second route with no Worker, to stay under the daily limit.
