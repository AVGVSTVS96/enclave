import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import * as z from "zod";

const versioned = [
  ".claude-plugin/plugin.json",
  "gemini-extension.json",
  "server.json",
  "extension/manifest.json",
];

const PINNED_PACKAGE = /"enclave-link@[^"]*"/gu;
const VERSION_FIELD = /(?<key>"version": )"[^"]*"/gu;

const { version } = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync("package.json", "utf-8")));

for (const file of versioned) {
  const manifest = readFileSync(file, "utf-8")
    .replaceAll(VERSION_FIELD, `$<key>"${version}"`)
    .replaceAll(PINNED_PACKAGE, `"enclave-link@${version}"`);

  writeFileSync(file, manifest);
}

const readme = readFileSync("README.md", "utf-8").replace(
  /npm install --global enclave-link@\S+/u,
  `npm install --global enclave-link@${version}`,
);

writeFileSync("README.md", readme);

execFileSync("git", ["add", ...versioned, "README.md"]);
