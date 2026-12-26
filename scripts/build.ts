import { execFileSync } from "node:child_process";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";

import { build } from "esbuild";

await rm("dist", { recursive: true, force: true });

await build({
  entryPoints: { enclave: "src/cli.ts", index: "src/index.ts" },
  bundle: true,
  splitting: true,
  platform: "node",
  banner: {
    js: 'import nodeModule from "node:module"; const require = nodeModule.createRequire(import.meta.url);',
  },
  format: "esm",
  target: "node22",
  outdir: "dist",
});

execFileSync("tsc", ["-p", "tsconfig.build.json"], { stdio: "inherit" });

const TS_IMPORT = /"(?<path>\.\/[\w-]+)\.ts"/gu;

for (const file of await readdir("dist/types")) {
  const typesFile = `dist/types/${file}`;
  const types = await readFile(typesFile, "utf-8");
  const reference = file === "index.d.ts" ? '/// <reference types="node" />\n' : "";

  await writeFile(typesFile, reference + types.replaceAll(TS_IMPORT, '"$<path>.js"'));
}
