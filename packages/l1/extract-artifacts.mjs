// Extract the {abi, bytecode} of each L1 contract we deploy from foundry's
// `out/` into a committed `artifacts/` JSON, so deploys and tests don't need
// foundry installed. Run by `npm run build:l1` after `forge build`.
import fs from "node:fs";

// contract name -> source file (out/<file>/<name>.json)
const CONTRACTS = {
  VoiceAnchor: "VoiceAnchor.sol",
  RegistryAnchor: "RegistryAnchor.sol",
  MockRootRegistry: "MockAssets.sol",
};

fs.mkdirSync("artifacts", { recursive: true });
for (const [name, file] of Object.entries(CONTRACTS)) {
  const a = JSON.parse(fs.readFileSync(`out/${file}/${name}.json`, "utf8"));
  fs.writeFileSync(
    `artifacts/${name}.json`,
    JSON.stringify({ abi: a.abi, bytecode: a.bytecode.object }, null, 1),
  );
  console.log(`extracted artifacts/${name}.json`);
}
