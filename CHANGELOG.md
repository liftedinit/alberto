# Changelog

All notable changes to this project will be documented in this file.

## [0.9.4] - 2026-12-11

### CI

- Require a code owner's review on every path, and harden how the deploy jobs run Bun ([#197](https://github.com/liftedinit/alberto/issues/197))

## [0.9.3] - 2026-12-11

### Bug Fixes

- Do not mark errors under /assets/ as cacheable for a year ([#196](https://github.com/liftedinit/alberto/issues/196))

### Performance

- Compress the bundle when the image is built, and drop source maps ([#195](https://github.com/liftedinit/alberto/issues/195))

## [0.9.2] - 2026-12-11

### Bug Fixes

- Refuse a mnemonic that is not the deployment wallet's ([#194](https://github.com/liftedinit/alberto/issues/194))

### Documentation

- The Cloudflare account is on the Workers Paid plan ([#193](https://github.com/liftedinit/alberto/issues/193))

## [0.9.1] - 2026-12-11

### Bug Fixes

- Build the lease URL on the lease host, never from the path ([#192](https://github.com/liftedinit/alberto/issues/192))

## [0.9.0] - 2026-12-11

### Bug Fixes

- Top up staging credit from the wallet only, without the faucet ([#188](https://github.com/liftedinit/alberto/issues/188))

### Documentation

- Describe the Cloudflare token the staging Worker deploy uses ([#190](https://github.com/liftedinit/alberto/issues/190))

### Features

- Build container images and deploy staging to a Manifest lease ([#187](https://github.com/liftedinit/alberto/issues/187))
- Serve qa.liftedinit.tech from the staging lease through a Cloudflare Worker ([#189](https://github.com/liftedinit/alberto/issues/189))
- Deploy production to a mainnet lease on release tags ([#191](https://github.com/liftedinit/alberto/issues/191))

### Miscellaneous Tasks

- Add CODEOWNERS for CI and deployment files ([#186](https://github.com/liftedinit/alberto/issues/186))

## [0.8.1] - 2026-12-08

### Bug Fixes

- Disable SDK analytics and prepare browser headers ([#185](https://github.com/liftedinit/alberto/issues/185))

## [0.8.0] - 2026-12-07

### Miscellaneous Tasks

- Security updates and major upgrades ([#184](https://github.com/liftedinit/alberto/issues/184))

## [0.7.1] - 2026-11-17

### CI

- Move CI and releases to GitHub Actions ([#183](https://github.com/liftedinit/alberto/issues/183))

## [0.7.0] - 2026-11-17

### Miscellaneous Tasks

- Security updates ([#182](https://github.com/liftedinit/alberto/issues/182))

## [0.6.0] - 2026-01-15

### Miscellaneous Tasks

- Bumps ([#178](https://github.com/liftedinit/alberto/issues/178))

## [0.5.1] - 2025-10-24

### Bug Fixes

- Focus trap ([#177](https://github.com/liftedinit/alberto/issues/177))

## [0.5.0] - 2025-10-15

### Miscellaneous Tasks

- Update ([#176](https://github.com/liftedinit/alberto/issues/176))

## [0.4.1] - 2025-06-10

### Bug Fixes

- Remove migration banner ([#175](https://github.com/liftedinit/alberto/issues/175))

## [0.4.0] - 2025-06-04

### Bug Fixes

- New 1:100 split and more validation ([#171](https://github.com/liftedinit/alberto/issues/171))
- Group destination address ([#172](https://github.com/liftedinit/alberto/issues/172))
- 1:10 split ([#173](https://github.com/liftedinit/alberto/issues/173))

### Features

- Token migration portal ([#159](https://github.com/liftedinit/alberto/issues/159))

### Miscellaneous Tasks

- Final t&c ([#174](https://github.com/liftedinit/alberto/issues/174))

## [0.3.0] - 2025-03-24

### Build

- Bump braces from 3.0.2 to 3.0.3 ([#167](https://github.com/liftedinit/alberto/issues/167))
- Bump ejs from 3.1.9 to 3.1.10 ([#168](https://github.com/liftedinit/alberto/issues/168))

### Miscellaneous Tasks

- Bump web3auth to 9.7.0 ([#169](https://github.com/liftedinit/alberto/issues/169))

## [0.2.2] - 2024-04-30

### Build

- Bump follow-redirects from 1.15.4 to 1.15.6 ([#166](https://github.com/liftedinit/alberto/issues/166))
- Bump webpack-dev-middleware from 5.3.3 to 5.3.4 ([#163](https://github.com/liftedinit/alberto/issues/163))
- Bump @solana/web3.js from 1.66.1 to 1.91.7 ([#164](https://github.com/liftedinit/alberto/issues/164))
- Bump express from 4.18.2 to 4.19.2 ([#165](https://github.com/liftedinit/alberto/issues/165))

### Miscellaneous Tasks

- Dockerfile ([#162](https://github.com/liftedinit/alberto/issues/162))

## [0.2.1] - 2024-03-12

### Bug Fixes

- Big number handling ([#161](https://github.com/liftedinit/alberto/issues/161))

## [0.2.0] - 2024-01-08

### Bug Fixes

- Upgrade to webpack 5 and latest many-js ([#158](https://github.com/liftedinit/alberto/issues/158))

### Build

- Bump @babel/traverse from 7.17.3 to 7.23.7 ([#150](https://github.com/liftedinit/alberto/issues/150))

### Miscellaneous Tasks

- Bump many-js to 0.2.0 ([#151](https://github.com/liftedinit/alberto/issues/151))
- Bump lifted-ui and ts-jest ([#152](https://github.com/liftedinit/alberto/issues/152))
- Update lifted-ui again ([#153](https://github.com/liftedinit/alberto/issues/153))
- Move react-scripts to devDependencies ([#154](https://github.com/liftedinit/alberto/issues/154))
- Npm audit fix ([#155](https://github.com/liftedinit/alberto/issues/155))
- More devDependencies ([#156](https://github.com/liftedinit/alberto/issues/156))

## [0.1.3] - 2023-12-06

### Features

- Transaction history exporter ([#146](https://github.com/liftedinit/alberto/issues/146))

## [0.1.2] - 2023-10-13

### Bug Fixes

- History listing ([#148](https://github.com/liftedinit/alberto/issues/148))

## [0.1.1] - 2023-10-12

### Bug Fixes

- Hsm account creation regression ([#147](https://github.com/liftedinit/alberto/issues/147))

### Features

- Disable Hardware Authenticator identities for unsupported Networks ([#140](https://github.com/liftedinit/alberto/issues/140))

## [0.1.0] - 2023-10-02

### Bug Fixes

- Allow all domains on liftedinit.tech ([#101](https://github.com/liftedinit/alberto/issues/101))
- Display correct expiration ([#107](https://github.com/liftedinit/alberto/issues/107))
- Add new regex to release pipeline
- Use Memo type to submit/display multi-sig transactions ([#110](https://github.com/liftedinit/alberto/issues/110))
- Allow the modal process to finish even when home changes ([#112](https://github.com/liftedinit/alberto/issues/112))
- Include pre-release process
- Prevent renaming the manifest ledger network ([#121](https://github.com/liftedinit/alberto/issues/121))
- Multisig tx details ([#124](https://github.com/liftedinit/alberto/issues/124))
- Transaction listing from multiple backends ([#128](https://github.com/liftedinit/alberto/issues/128))

### Build

- Move to UI library, remove unused stuff ([#102](https://github.com/liftedinit/alberto/issues/102))
- Use semver definitions for build regex
- Add helpers ([#116](https://github.com/liftedinit/alberto/issues/116))
- Allow double-digit versions to trigger release
- Upgrade Node to v18.16.1 ([#120](https://github.com/liftedinit/alberto/issues/120))
- Add code coverage and badge ([#126](https://github.com/liftedinit/alberto/issues/126))

### Features

- Filter networks by window location ([#100](https://github.com/liftedinit/alberto/issues/100))
- Expose package version in build ([#108](https://github.com/liftedinit/alberto/issues/108))
- Mint & Burn activity ([#117](https://github.com/liftedinit/alberto/issues/117))
- Alpha1 transaction history listing ([#119](https://github.com/liftedinit/alberto/issues/119))
- Import/Export Contacts ([#127](https://github.com/liftedinit/alberto/issues/127))
- Rework "Send" flow ([#138](https://github.com/liftedinit/alberto/issues/138))
- Refactor network provider ([#144](https://github.com/liftedinit/alberto/issues/144))
- Token create event handling and txn history improvements ([#145](https://github.com/liftedinit/alberto/issues/145))

### Miscellaneous Tasks

- Bump version ([#131](https://github.com/liftedinit/alberto/issues/131))
- Revert node upgrade ([#136](https://github.com/liftedinit/alberto/issues/136))
- Bump version 17 ([#139](https://github.com/liftedinit/alberto/issues/139))

### Styling

- Replace semibold with medium ([#115](https://github.com/liftedinit/alberto/issues/115))
- Responsive containers ([#137](https://github.com/liftedinit/alberto/issues/137))

## [0.1.0-alpha-rc5] - 2022-11-08

### Build

- Re-architected to prepare for shared library ([#98](https://github.com/liftedinit/alberto/issues/98))

