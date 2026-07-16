/**
 * Admin secret + salt handling for deploy scripts: reproducible salts via the
 * `SALT` env var and on-demand admin-secret generation.
 */
import { Fr } from "@aztec/foundation/curves/bn254";

/**
 * Reads an admin secret from the named env var, generating a fresh one only
 * when absent. The caller is expected to surface the generated secret back
 * to the operator (typically as `export NAME=…` on stdout) so it can be
 * re-exported for subsequent runs.
 */
export function loadOrCreateSecret(envVar: string): { secretKey: Fr; generated: boolean } {
  const env = process.env[envVar];
  if (env) return { secretKey: Fr.fromString(env), generated: false };
  return { secretKey: Fr.random(), generated: true };
}

/**
 * Universal salt read from the `SALT` env var, defaulting to `Fr(0)` when
 * unset. Used for admin account salts, swap contract address salt, FPC
 * contract address salt — everything that needs a salt to give reproducible
 * deployments across re-runs.
 */
export function getSalt(): Fr {
  const env = process.env.SALT;
  return env ? Fr.fromString(env) : new Fr(0);
}
