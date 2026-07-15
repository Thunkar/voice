# Vendored: noir-lang/sha512

Source: https://github.com/noir-lang/sha512
Commit: e92ffb473f3264529a0793770f63a09946df50cc (branch `master`, vendored 2026-07-15)
License: Apache-2.0 (see LICENSE)

Vendored verbatim because the upstream repo publishes **no git tags**, and
Nargo git dependencies require a `tag` key (`rev`/`branch` are rejected), so
there is no pinned, reproducible way to depend on it remotely. Needed by
`ssh_verifier` to compute the SSHSIG message hash H = sha512(message) that
`ssh-keygen -Y sign` produces.

NOTE (trust): a clean compile emits under-constrained-Brillig warnings from the
lib's base4/base5 slice-decomposition optimisation (`src/encoding.nr`). Fine
for local/testnet; **re-audit before mainnet** (third-party crypto in a verify
path). See PROGRESS.md.

To update: re-clone upstream, diff, and re-run the sha512 test vector below.
