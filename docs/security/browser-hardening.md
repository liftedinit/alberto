# Browser security implementation plan

Based on the 2026-12-07 audit of Alberto 0.8.0 (`ba7e914`) at `alberto.app`,
`qa.liftedinit.tech`, and their five origins.

The first changes are prepared on `security/browser-hardening`. Deployment is
separate from this worktree: shipping JavaScript does not install Nginx headers.
Firewall and host log rotation remain Ops-owned.

## Work and acceptance criteria

| Phase | Work                                                                   | Completion criteria                                                                                                                                                                                  | Status                                                        |
| ----- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 1     | Disable optional Web3Auth SDK analytics.                               | Production and staging builds pass; Alberto-document SDK analytics requests stop; account UI still works. Check social login on QA before releasing.                                                 | Locally verified; QA social login pending.                    |
| 2     | Apply framing protection and basic response headers to Alberto vhosts. | QA canary, then all four QA origins, then production. Check HTML, assets, errors and CORS/preflight behavior at origin and Cloudflare. Normal account UI works; an unrelated origin cannot frame it. | Include tested on Nginx 1.18; deployment integration pending. |
| 3     | Develop a script/resource CSP.                                         | A report-only trial covers social login, hardware authentication, custom network URLs and transaction flows before enforcement.                                                                      | Planned.                                                      |
| 4     | Correct HTTP redirects and assess HSTS.                                | Explicit HTTP requests redirect to the matching HTTPS hostname; a short initial HSTS lifetime is validated before increasing it.                                                                     | Planned.                                                      |
| 5     | Remove or narrow the legacy crypto compatibility layer.                | Signing, seed derivation, randomness and login regression checks pass; dependency and built-bundle review confirm the affected Elliptic path is removed.                                             | Planned separately.                                           |

## First application change

The Web3Auth constructor now sets its supported `disableAnalytics: true` option.
Keep the existing client ID, authentication network and connection/logout flow.
Inspect requests in fresh browser contexts and distinguish requests from the
Alberto document from requests inside provider-owned frames.

This switch is not a promise to disable every provider-side telemetry request.
Cloudflare's injected analytics script is also configured separately. Lazy
initialization of Web3Auth is a possible follow-up after the opt-out is
verified.

## Header deployment

The initial configuration is in
[`deploy/nginx/security-headers.conf`](../../deploy/nginx/security-headers.conf).
It sets an enforced framing/object/base policy, `X-Frame-Options: DENY`,
`X-Content-Type-Options: nosniff`, and an explicit referrer policy. It
deliberately does not yet set a script/resource allowlist.

Install the include through the Alberto deployment repositories and include it
inside the `qa.liftedinit.tech` and `alberto.app` HTTPS server blocks. The file
is not copied into the static `build/` directory and Nginx does not discover it
automatically. Do not install it globally across unrelated applications.

The current hosts use Nginx 1.18. Its `add_header` directives stop inheriting
parent headers wherever a child context defines its own `add_header`, including
existing CORS locations. Repeat the include in those contexts and preserve the
existing CORS headers and OPTIONS responses. Use `always` so error responses
also carry the policy. Do not use `add_header_inherit`, which requires a newer
Nginx release.

The source-of-truth integrations are:

- [QA CDN repository](https://gitlab.liftedinit.org/core/code/ansible/cdn/qa-cdn/qa-01-cdn):
  the `qa.liftedinit.tech` vhost in `group_vars/cdn_cluster/vars.yml`.
- [Production CDN repository](https://gitlab.liftedinit.org/core/code/ansible/cdn/prod-cdns/alpha-prod-cdn):
  the `alberto.app` vhost in the same relative file.

Their open release-pin MRs are QA !109 and production !97. Avoid applying old
default-branch configurations that still pin Alberto 0.5.1. Review the rendered
vhosts and use a targeted header deployment; the historical broad playbooks can
touch Ops-owned resources. The retired runner is not a rollout dependency.

Rollout sequence:

1. Snapshot the current QA canary vhost and its response headers. Render the
   proposed change, check `nginx -t`, then reload only Nginx on that node.
2. Verify headers at that specific origin using its Cloudflare Origin CA trust
   chain. Check root HTML, hashed JS/CSS, an error response and API preflight.
   Verify existing routing and content hashes remain correct.
3. Verify normal UI loading and cross-origin framing rejection in a browser.
   Complete social login and hardware-authenticator checks with a disposable QA
   identity before promoting the application change. Transaction validation
   requires a functioning QA backend and an authorized test account.
4. Repeat the targeted rollout across the remaining QA nodes, check Cloudflare
   responses, then promote to the production origin after QA acceptance.

Rollback: restore the saved vhost/include, run `nginx -t`, and reload Nginx.
Roll back a new application release separately using the retained static release
and current symlink. Never roll back by replaying an old broad deployment.

## Later CSP and transport work

Build a request inventory from complete QA authentication flows before choosing
`script-src`, `connect-src`, `frame-src`, `worker-src`, image/font/style sources
and `form-action`. Account for Emotion styles, provider frames/popups, and
user-configured network endpoints. Set up a controlled report destination with
appropriate data handling before enabling remote CSP reports; otherwise inspect
violations locally. Trial the policy in report-only mode and retain enforced
framing protection during that trial. Avoid a broad wildcard or `unsafe-eval`
merely to silence an unexplained violation.

Both HTTP names returned the Nginx welcome page during the audit. Resolve the
vhost/edge redirect behavior before adding HSTS. `.app` is already
HSTS-preloaded in supporting browsers; QA uses a different parent domain. Start
any new HSTS policy with a short lifetime and omit `includeSubDomains` and
preload until the domain owner confirms their scope.

The dependency audit found one low-severity Elliptic ECDSA advisory represented
by six affected package entries (four production). It has no listed patched
version. Alberto's software-account signing uses node-forge Ed25519, but the
Elliptic implementation is still bundled through crypto-browserify. Do not use
the audit tool's proposed old major-version downgrades as a security fix.

## Verification and limits

- The audit verified the released software account was excluded from persistent
  browser storage and disappeared on reload. Its offline header trial preserved
  account creation and blocked framing.
- This branch passed all 50 tests in 12 files with coverage, plus production and
  staging builds (Node 24.15.0, npm 11.12.1 locally).
- A fresh-browser comparison reproduced one Alberto-document Segment request in
  released 0.8.0 and zero in the changed production build. Both loaded account
  and social-login UI without JavaScript errors. The provider-owned auth frame
  still made one Segment request in each run; the SDK opt-out does not remove
  it.
- The new production build passed offline account creation, storage and reload
  checks. Framing succeeded without the headers and was blocked with them.
- The include passed Nginx syntax and response checks on Ubuntu 22.04's
  `nginx-light 1.18.0-6ubuntu14.24` in a disposable local container: HTML and JS
  200 responses, a 404, an API 502, and OPTIONS 204 all carried exactly one copy
  of each security header. The child API context retained its CORS header and
  JavaScript retained the correct content type. The container was removed.
- To repeat the Nginx check in an environment with Python 3 and Nginx installed,
  run `python3 scripts/check-nginx-headers.py` (or pass `--nginx PATH`). It uses
  a temporary config and loopback port, then stops its own process and removes
  its files; it does not load or modify the system's Nginx configuration.
- The QA ledger API returned HTTP 502 before this work. Account and transaction
  acceptance cannot be claimed while that backend remains unavailable.
- Validation used no real-user credentials or production signed transactions.
  Deployment and QA acceptance remain separate from this implementation.

References:
[MDN frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors),
[Nginx header inheritance](https://nginx.org/en/docs/http/ngx_http_headers_module.html),
[OWASP CSP guidance](https://cheatsheetseries.owasp.org/cheatsheets/Content_Security_Policy_Cheat_Sheet.html),
[Elliptic advisory](https://github.com/advisories/GHSA-848j-6mx2-7j84).
