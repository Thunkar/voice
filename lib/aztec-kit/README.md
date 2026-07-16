# `lib/aztec-kit` — vendored deploy framework (temporary)

These files are **copied verbatim from [aztec-kit](https://github.com/AztecProtocol/aztec-kit)**
(`packages/common/src/{deploy,bridging}`) — the one thing aztec.js doesn't yet give
you and that you really don't want to reinvent:

- **`deploy/`** — a minimal declarative deployment framework ("terraform for Aztec"):
  describe accounts + a graph of contract/action steps + how fees are paid, and
  `runDeployment` inventories what's on-chain and executes only what's missing,
  idempotently and resumably.
- **`bridging/`** — the L1→L2 fee-juice bridge flow (`bridge`) the framework uses to
  fund a deployer on remote networks (and that the topup integration test drives directly).

Everything Voice-specific has been pulled OUT of here into first-party code:

- Network parameters (`NetworkName`, `NETWORK_URLS`, `L1_DEFAULTS`, `resolveL1Funder`,
  `bridgeMode`, `LOCAL_L1_FUNDER_KEY`) live in [`scripts/networks.ts`](../../scripts/networks.ts).
  The deploy framework imports that **single Voice-owned file** for its network params so it
  stays otherwise network-agnostic — the only edit to the vendored tree.
- CLI arg parsing + admin-secret handling live in `scripts/{cli,admin}.ts`.
- The in-process local network for integration tests now comes from `@aztec/aztec/testing`
  (`setupLocalNetwork`), not a vendored copy.

They are intentionally quarantined here so Voice's *own* code stays small and readable.
**The deploy framework is slated to be upstreamed** (as the testing helpers already were);
once that lands, delete this directory, import the equivalent from the upstream package, and
drop the `scripts/networks.ts` import glue.

> Pinned to the same Aztec version as the rest of the repo. If you bump the Aztec
> version (`npm run update`), re-sync these from the matching aztec-kit tag.
