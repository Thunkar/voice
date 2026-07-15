# Vendored: zkpassport/noir_rsa

Source: https://github.com/zkpassport/noir_rsa
Commit: 7f77920b6289ca1f5ef9f4f185045875ab4513fc (branch `main` = v0.11.0, vendored 2026-07-15)
License: Apache-2.0 (see LICENSE)

Vendored because the beta.22-compatible state is only on `main` (deps bumped to
noir-bignum v0.10.0 + sha256 v0.3.0 + zkpassport/sha512 v0.2.0); the newest TAG
(v0.9.2) still pins sha512 v0.1.0, which fails to compile on noir 1.0.0-beta.22
(`std::wrapping_add` removed, `u1` numeric generic unsupported). Nargo git deps
require a `tag`, so there's no pinned remote way to depend on `main` — vendoring
is the only option. Its transitive deps ARE tagged and resolve normally.

Needed by `ssh_rsa_verifier` to verify a GitHub `ssh-rsa` key's SSHSIG
(rsa-sha2-512 = RSA PKCS#1 v1.5 over sha512(blob)).

NOTE (trust): third-party crypto in a verify path — re-audit before mainnet.
The redc_param is an unconstrained Barrett hint; correctness is enforced by the
in-circuit `lhs*rhs = q*modulus + r` constraint (a wrong hint can't forge, only
fail proving). See PROGRESS.md.
