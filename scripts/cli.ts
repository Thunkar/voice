/**
 * Thin argv parsers shared by deploy scripts. All exit the process on invalid
 * input — scripts can assume a valid return value.
 */
import { VALID_NETWORKS, type NetworkName } from "./networks.ts";

export function parseNetwork(): NetworkName {
  const args = process.argv.slice(2);
  const idx = args.indexOf("--network");
  if (idx === -1 || idx === args.length - 1) {
    console.error(`Usage: ... --network <${VALID_NETWORKS.join("|")}>`);
    process.exit(1);
  }
  const network = args[idx + 1];
  if (!VALID_NETWORKS.includes(network as NetworkName)) {
    console.error(`Invalid network: ${network}. Must be one of: ${VALID_NETWORKS.join(", ")}`);
    process.exit(1);
  }
  return network as NetworkName;
}
