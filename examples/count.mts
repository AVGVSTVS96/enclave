#!/usr/bin/node
import { createConnection } from "node:net";
import { text } from "node:stream/consumers";

const job = createConnection("/run/enclave-github.sock");

job.setTimeout(310_000, () => {
  job.destroy();
});

job.end();

try {
  const result = await text(job);

  if (!/^\d+ open issues and pull requests\n$/u.test(result)) {
    throw new Error("Missing count");
  }

  process.stdout.write(result);
} catch {
  console.error("Count unavailable. Check the job on the host.");
  process.exitCode = 1;
}
