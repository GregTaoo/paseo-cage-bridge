import { installCagePlugin } from "../dist/server/install.js";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(
    "node scripts/install-cage-plugin.mjs [--update] [--cage-config /absolute/path/config.json]",
  );
} else {
  const index = args.indexOf("--cage-config");
  if (index >= 0 && !args[index + 1]) throw new Error("--cage-config requires a path");
  console.log(
    JSON.stringify(
      await installCagePlugin({
        update: args.includes("--update"),
        cageConfig: index >= 0 ? args[index + 1] : undefined,
      }),
      null,
      2,
    ),
  );
}
