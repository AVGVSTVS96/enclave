import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import * as z from "zod";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf-8");

await test("the install command and manifests carry the package's version", () => {
  const { version } = z.object({ version: z.string() }).parse(JSON.parse(read("package.json")));

  assert.ok(read("README.md").includes(`npm install --global enclave-link@${version}\n`));
  assert.ok(read("gemini-extension.json").includes(`"enclave-link@${version}"`));

  for (const file of [
    ".claude-plugin/plugin.json",
    "gemini-extension.json",
    "server.json",
    "extension/manifest.json",
  ]) {
    for (const [, found] of read(file).matchAll(/"version": "(?<found>[^"]*)"/gu)) {
      assert.equal(found, version, file);
    }
  }
});
