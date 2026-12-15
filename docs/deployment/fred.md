# Deploying Alberto on Manifest Network

Alberto runs as a container on Manifest Network leases, on providers that run
[Fred](https://github.com/manifest-network/fred). There are two deployments.
Every push to `main` updates staging. Every release tag updates production,
after an approval.

| | Staging | Production |
|---|---|---|
| Chain | Manifest testnet | Manifest mainnet |
| Lease service name | `alberto-staging` | `alberto` |
| Image | `ghcr.io/liftedinit/alberto-staging` | `ghcr.io/liftedinit/alberto` |
| Build | `npm run build:staging` | `npm run build:prod` |
| GitHub environment | `staging` (branch `main` only) | `production` (release tags only, approval required) |
| Trigger | push to `main` | release tag `X.Y.Z` |
| Workflow | `ci.yml` | `release.yml` |
| Public hostname | `qa.liftedinit.tech` | `alberto.app` |
| Cloudflare Worker | `alberto-staging` | `alberto` |

The two deployments share the scripts and the wallet. Each has its own
Cloudflare token, and its secrets in its own environment.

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
   - moves the PWR the wallet can spare into the lease credit (see
     [Credit](#credit));
   - finds the wallet's lease by its service name, and creates one if there is
     none;
   - otherwise sends the new image to the provider, after checking that the
     lease runs an image from this deployment's repository;
   - waits until the provider reports the new release active and running that
     exact digest, then checks the public URL: `/healthz`, the app shell, its
     entry script, the security headers and `/release.json`;
   - puts the previous release back if any of that fails;
   - then points `qa.liftedinit.tech` at the lease and checks that it serves
     the same release (see [The public hostnames](#the-public-hostnames)).

A run never replaces a release made by a newer run: release IDs are
`<commit>-<run id>-<attempt>` and an older run stops with the outcome
`superseded`.

The lease URL is in the run summary and on the environment page. It looks like
`alberto-staging-<hash>.<provider>.testnet.manifest0.net`. The hash comes from
the lease's UUID, so **a new lease has a new URL**.

## What a release tag does

All of it is in `.github/workflows/release.yml`. A tag `X.Y.Z` is a release; a
tag with a suffix, such as `X.Y.Z-rc.1`, is a pre-release and is never
deployed.

1. **Build** and **Publish GitHub release** run as before.
2. **Production image** checks that the tagged commit is on `main`, then builds
   the production image from the same prod bundle that is attached to the
   release, checks it like the **Image** job above, and pushes it to GHCR as
   `ghcr.io/liftedinit/alberto:X.Y.Z`.
3. **Deploy production lease** runs only if the GitHub release was published,
   and waits for an approval on the `production` environment. Approve it once
   CI on `main` is green for that commit. It then
   does on mainnet what the staging job does on testnet, with the production
   wallet, and points `alberto.app` at the lease.

The staging deployment is the rehearsal: a release commit reaches `main`, and
so staging, before its tag is pushed.

A version is published once. Before it builds, the image job checks that the
registry does not have the version tag yet, and stops if it has or if the
registry cannot say.

- If the deploy failed, or its approval was rejected, use **Re-run failed
  jobs**. The image job is not run again, and the deploy takes the image the
  first attempt published.
- **Re-run all jobs** on a published version stops without changing anything.
  To ship again, tag a new patch release.

## One-time setup

### Staging

1. Create a wallet for the deployment and store its mnemonic as the secret
   `MANIFEST_MNEMONIC` on the `staging` environment. Never store it as a
   repository secret. Write its address in `deploy/lease/lease.ts`
   (see [The wallet address](#the-wallet-address)).
2. Give the wallet testnet MFX for fees and PWR for credit. The first deploy
   moves the PWR into the credit account by itself.
3. Merge to `main` once with the deploy switch off. This publishes the two
   images.
4. Make both GHCR packages public (github.com/orgs/liftedinit/packages, then
   the package, Package settings, Change visibility). Providers pull without
   credentials, and the deploy job stops if it cannot do the same.
5. Set the repository variable `STAGING_DEPLOY_ENABLED` to `true`. The next push
   to `main`, or a re-run of the last one, creates the lease.

### Production

1. Store the wallet's mnemonic as the secret `MANIFEST_MNEMONIC` on the
   `production` environment. Production uses the staging wallet: the same
   mnemonic is the same address on both chains, and each chain has its own
   balance, credit and lease. The cost is that the `staging` environment, which
   any workflow on `main` can use without approval, holds the key that pays for
   the production lease and can change the image it runs, and so what
   `alberto.app` serves. Separate wallets remove that: the key of the mainnet
   lease then exists only in the `production` environment.
2. Send it PWR on mainnet: 1 PWR that stays in the wallet for fees, plus the
   credit (see [Credit](#credit)). Fees are paid in PWR on mainnet, so it needs
   no MFX.
3. Check that the wallet's address is the one in `DEPLOYMENTS` in
   `deploy/lease/lease.ts` (see [The wallet address](#the-wallet-address)).
4. Set the repository variable `PRODUCTION_DEPLOY_ENABLED` to `true`. The next
   release tag creates the lease, after the approval. `alberto.app` is not
   touched yet: check the release on the lease URL from the run summary.
5. Set up the Worker for `alberto.app`
   (see [The public hostnames](#the-public-hostnames)) and set
   `PRODUCTION_WORKER_ENABLED` to `true`. The next release, or a re-run of the
   last **Deploy production lease** job, moves `alberto.app` to the lease.

### Settings

The secrets have the same names for staging and production, and each is set
on the deployment's own environment.

| Name | Where | Meaning |
|---|---|---|
| `MANIFEST_MNEMONIC` | secret, on each environment | The deployment wallet. Required. It must be the key of the address in `deploy/lease/lease.ts`. |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | secrets, on each environment | Let the deploy job publish the Worker. See [The public hostnames](#the-public-hostnames). |
| `STAGING_LEASE_UUID`, `PRODUCTION_LEASE_UUID` | repository variables | Optional. Pin the lease a deployment updates. With a pin set, a missing lease is an error and none is created, and `resume` refuses any other lease. For production, the daily credit check watches the pinned lease. |
| `MANIFEST_SKU` | variable, on each environment | Optional. SKU for a new lease. Default `docker-micro` on testnet, `docker-nano` on mainnet. It does not change an existing lease. |
| `STAGING_DEPLOY_ENABLED` | repository variable | `true` turns on the staging deploy job. Anything else: images are still built and published, nothing touches the lease. |
| `STAGING_WORKER_ENABLED` | repository variable | `true` makes the staging deploy publish the Worker and check `qa.liftedinit.tech`. Anything else: the lease is deployed and the hostname is left alone. |
| `PRODUCTION_DEPLOY_ENABLED` | repository variable | `true` turns on the production deploy job and the daily credit check. Anything else: a release still publishes its image, nothing touches the lease. |
| `PRODUCTION_WORKER_ENABLED` | repository variable | `true` makes the production deploy publish the Worker and check `alberto.app`. Anything else: the lease is deployed and `alberto.app` is left alone. |

### The wallet address

The address of each deployment's wallet is written in `DEPLOYMENTS` in
`deploy/lease/lease.ts`. Every command that signs first checks that
`MANIFEST_MNEMONIC` is the key of that address, and stops before changing
anything if it is not. The daily credit check reads the same address.

The check is there because a deploy trusts two values that nobody reviews, and
only touches leases of the wallet it signs with:

- The lease pin is a repository variable. Anyone with write access to the
  repository can change it.
- The mnemonic is an environment secret. GitHub reserves those to repository
  admins, and to tokens that are allowed to manage environments.

Someone able to replace both, with their own mnemonic and their own lease,
would have the next approved release move `alberto.app` to a lease they
control. Changing the pin alone cannot do that: a lease of another wallet is
refused, so the deploy and the daily credit check fail instead. The address in
the script cannot be replaced that way: `/deploy/` needs a code owner's review.

Releases before 0.9.2 do not make this check, and a workflow started on a tag,
or re-run, uses the files of that tag. The `production` environment therefore
accepts tags from 0.9.2 on only (Settings, Environments, production,
Deployment branches and tags): `0.9.[2-9]*`, `0.9.[1-9][0-9]*`,
`0.[1-9][0-9]*.*` and `[1-9]*`. Tags with a `v` prefix are not accepted:
`release.sh` creates tags without one.

To move a deployment to another wallet:

1. Fund the new wallet as in the one-time setup above.
2. Open a pull request that changes that deployment's `wallet` in
   `DEPLOYMENTS` in `deploy/lease/lease.ts`. Staging and production have one
   entry each: leave the other as it is.
3. Right before merging it, store the new mnemonic on the deployment's
   environment and clear the deployment's lease pin (`STAGING_LEASE_UUID` or
   `PRODUCTION_LEASE_UUID`). The pinned lease belongs to the old wallet, and a
   deploy refuses it. Until the merge, deploys fail without changing anything.
4. Deploy: for staging, merging does it; for production, release a version
   that contains the new address. The deploy creates a lease for the new
   wallet and moves the hostname to it.
5. Pin the new lease: set the variable to the UUID in the run summary.

The old lease keeps running, and charging the old wallet's credit, until it is
closed with the old wallet or its credit runs out.

### Actions policy

The repository only runs actions made by GitHub, plus `oven-sh/setup-bun` and
`codecov/codecov-action`, and only when they are pinned to a full commit hash
(Settings, Actions, General). A workflow that uses any other action, or a tag
instead of a hash, fails. To add an action, add it to that list first.

## Operations

Each deployment has a workflow that runs one command against its lease. Start
it from the Actions tab.

| Command | Use |
|---|---|
| `plan` | Report the wallet, its credit and what a deploy would do. Sends no transaction. |
| `topup` | Move the wallet's spare PWR into credit and report how long the credit lasts. |
| `resume` | Finish a lease creation that stopped after the chain transaction but before the provider got the manifest. Give the lease UUID, image and release ID from the failed run. |
| `credit` | Production only. Check that the lease is active and its credit lasts 30 days. Needs no approval. |

- **Staging lease** (`staging-lease.yml`): run it on `main`.
- **Production lease** (`production-lease.yml`): `credit` runs daily, and from
  any branch. For the other commands choose the latest release tag under "Use
  workflow from", then approve the run: the `production` environment accepts
  tags only.

To run the script from a checkout, for a `plan` for example:

```sh
cd deploy/lease
bun install --frozen-lockfile --ignore-scripts
MANIFEST_MNEMONIC=... ALBERTO_DEPLOYMENT=staging MANIFEST_NETWORK=testnet bun run lease.ts plan
```

Deploys only move forward: there is no command that puts an older image on a
lease. To go back to an earlier build, revert the commit on `main`; for
production, then release that as a new version. The legacy frontend has been
retired: taking the Worker off does not restore an older build. Recover the
Fred lease using the steps below. An emergency return to legacy hosting
requires explicitly restoring its archived frontend and server configuration
and validating them before changing the Worker route.

If a run ends with a summary marked **CRITICAL**, the script stopped without
knowing what the lease runs. Run `plan` before anything else.

If a lease is gone (closed for lack of credit, or closed by hand), the
hostname answers with an error until a deploy creates a new lease, so do not
let production credit run out. To recover:

1. Fund the wallet.
2. If the lease was pinned, clear the pin (`STAGING_LEASE_UUID` or
   `PRODUCTION_LEASE_UUID`). A deploy never creates a lease while a pin is
   set.
3. Re-run the deploy job of the last run: **Deploy staging lease** on `main`,
   **Deploy production lease** on the last release tag. It creates a new lease,
   with a new URL, and points the hostname at it.
4. GitHub refuses to re-run a run older than 30 days. For staging, push any
   commit to `main`. For production, tag a new patch release from `main`: there
   is no other way to create the production lease. `resume` does not help
   here: it finishes an interrupted creation and cannot replace a closed lease.

## Credit

A lease is paid from the wallet's credit account, by the second. When the
credit runs out the provider closes the lease.

| | SKU | Per day | Measured |
|---|---|---|---|
| Staging | `docker-micro` on testnet | 43.2 PWR | 2026-12-09 |
| Production | `docker-nano` on mainnet | 0.0864 PWR, about 32 PWR per year | 2026-12-11 |

**To add credit, send PWR to the deployment wallet.** The top-up moves the PWR
the wallet can spare into credit: all of it on testnet, where fees are paid in
MFX, and all but 1 PWR on mainnet, where fees are paid in PWR (about 0.1 PWR
per transaction). It runs before each deploy and never on a schedule, so the
wallet is only used when someone pushes, tags or starts a run. Start it by hand
(`topup` above) right after a deposit to production, since releases can be
months apart. Only send what is meant for the lease: the top-up turns it all
into credit.

Every deploy and top-up reports the remaining runway, and warns when it is
under 14 days. For production, the daily `credit` check fails when the lease
is not active or has less than 30 days of credit, and GitHub notifies about
the failed run. The runway counts what the provider has not collected yet: a
provider withdraws about once a week on mainnet, so the credit balance alone
overstates what is left.

The top-up does not use the testnet faucet. The faucet refuses requests from
GitHub's runners ("Access denied"), and it gives 10 PWR per address per day,
less than a quarter of what the staging lease costs.

## The public hostnames

A lease's own hostname changes when the lease is recreated, and the app
depends on its hostname: wallets are stored per origin, the Web3Auth allowlist
names it, and the default network endpoints are the relative paths `/api` and
`/api/legacy`. So people use `qa.liftedinit.tech` and `alberto.app`, and a
Cloudflare Worker (`deploy/worker/`) on each hostname fetches the files from
the deployment's lease.

| Request to the hostname | Answered by |
|---|---|
| `/api`, `/api/...` | The servers behind the hostname's DNS record, as before. They proxy the ledger nodes. These requests have their own routes with no Worker and never reach it. A bare `/api` with a query string does reach the Worker, which passes it on. |
| Anything else over plain HTTP | The Worker: a `308` redirect to HTTPS. |
| Anything else, `GET` or `HEAD` | The lease. Cookies and credentials are not forwarded. |
| Anything else, other methods | The Worker: `405`. |

After each lease deploy, the same job (`.github/actions/publish-worker`):

1. makes sure the routes `<hostname>/api` and `<hostname>/api/*` exist with no
   Worker (`deploy/worker/api-route.ts`);
2. checks that the lease URL is the hostname Fred derives from that lease's
   UUID (`deploy/worker/lease-host.ts`), then runs `wrangler deploy` with it;
3. runs the smoke checks on the public hostname and checks that plain HTTP is
   redirected.

The `resume` command does the same after a recovery. A recreated lease
therefore needs no manual step. This part runs only when the deployment's
`..._WORKER_ENABLED` variable is `true`.

### Setup

Once per deployment. Where two names are given, they are staging / production.

1. In Cloudflare, under **Workers & Pages**, create an empty Worker (the Hello
   World starter) named `alberto-staging` / `alberto`. The token below can
   deploy to an existing Worker but cannot create one.
2. Under **Manage account** > **Account API tokens**, create a token with two
   policies:

   | Scope | Permission |
   |---|---|
   | **Specified Workers**: `alberto-staging` / `alberto` | **Editor** |
   | The zone `liftedinit.tech` / `alberto.app` | **Workers Routes Write** |

   No IP filter: the runners' addresses change. One token per deployment, so
   the staging token cannot touch production.
3. Store it as the secret `CLOUDFLARE_API_TOKEN` on the deployment's
   environment, and the account ID as `CLOUDFLARE_ACCOUNT_ID`.
4. Set the repository variable `STAGING_WORKER_ENABLED` /
   `PRODUCTION_WORKER_ENABLED` to `true` and re-run the deploy job. From then
   on the hostname is served from the lease.

### Taking a Worker off

Delete the route `qa.liftedinit.tech/*` or `alberto.app/*` (Cloudflare
dashboard, the zone, Workers Routes), or the Worker itself. The hostname is
then answered by the servers behind its DNS record again, immediately. Those
servers retain the API proxies but return `404` for frontend paths. Removing
the Worker therefore takes the frontend offline unless a replacement origin
has already been restored and validated. Set the `..._WORKER_ENABLED` variable
to anything but `true` first, or the next deploy puts the route back.

Keep the existing proxied DNS records and the `/api` and `/api/*` exclusion
routes while those origins serve the API. Frontend retirement does not migrate
the API proxies or remove the need to monitor their logs.

### Limits

- The Cloudflare account is on the Workers Paid plan. It includes 10 million
  requests a month for the whole account, staging and production together,
  and bills the rest by the million. API requests do not count, since they
  bypass the Workers. If a spending limit is set in the dashboard, Cloudflare
  stops running the Workers once it is reached.
- On the free plan the limit would be 100,000 requests a day, about one a
  second, past which Cloudflare answers with error 1027. Do not move the
  account back to it while `alberto.app` is served by the Worker.
- If the check of the hostname fails after the Worker is published, the job
  fails and nothing is rolled back: the lease is healthy at that point, so the
  fault is in the Worker or in Cloudflare. Investigate that path and re-run
  after correcting it; removing the Worker alone does not restore the frontend.
- The servers behind the DNS records keep answering `/api`. Their old frontend
  files are archived outside the web roots, and frontend paths return `404` if
  the Worker is taken off. These workflows do not update those API origins.

## Files

| | |
|---|---|
| `deploy/Containerfile`, `deploy/nginx/` | The image: unprivileged Nginx on port 8080 serving `build/`. Large text files are compressed once, when the image is built, and served as they are. |
| `deploy/lease/lease.ts` | The `deploy`, `plan`, `resume` and `topup` commands. |
| `deploy/lease/runway.ts` | The `credit` check: reads the chain, needs no wallet. |
| `deploy/lease/credit.ts` | The credit calculation both of them use: leases and balance read at one block. |
| `deploy/lease/published.ts` | Checks that a version tag is not in the registry before a release builds its image. |
| `deploy/lease/smoke.ts` | The checks run on the image in CI, on the lease after a deploy, and on the public hostname. |
| `deploy/lease/*.test.ts` | Tests of the flows against a fake chain and provider: `bun test`. |
| `deploy/worker/` | The Cloudflare Worker, its `wrangler.toml` with one environment per deployment, the API route and lease hostname scripts, and their tests. |
| `.github/actions/build-image`, `.github/actions/publish-worker` | The steps both deployments share. |
