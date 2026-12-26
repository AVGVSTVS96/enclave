#!/usr/bin/node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const { HOME, ENCLAVE_HOME, ENCLAVE_PROTON_SHARE, ENCLAVE_GITHUB_REF, CREDENTIALS_DIRECTORY } =
  process.env;

const repo = process.env.ENCLAVE_GITHUB_REPO;
const until = Number(process.env.ENCLAVE_GITHUB_UNTIL);

const session = {
  PROTON_PASS_SESSION_DIR: process.env.PROTON_PASS_SESSION_DIR,
  PROTON_PASS_KEY_PROVIDER: process.env.PROTON_PASS_KEY_PROVIDER,
  PROTON_PASS_LINUX_KEYRING: process.env.PROTON_PASS_LINUX_KEYRING,
};

const checkApproval = () => {
  assert.ok(
    Number.isSafeInteger(until) && Date.now() < until * 1000,
    "Missing or expired approval",
  );
};

const run = (command: string, args: string[], env: NodeJS.ProcessEnv, timeout = 30_000) =>
  execFileSync(command, args, {
    cwd: HOME,
    env: { HOME, PATH: "/usr/local/bin:/usr/bin:/bin", ...env },
    encoding: "utf-8",
    timeout,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
  }).replace(/\r?\n$/u, "");

const refreshSession = () => {
  if (CREDENTIALS_DIRECTORY === undefined || !existsSync(`${CREDENTIALS_DIRECTORY}/proton`)) {
    return;
  }

  try {
    run("pass-cli", ["info"], session);
  } catch {
    checkApproval();
    run("pass-cli", ["login"], {
      ...session,
      PROTON_PASS_PERSONAL_ACCESS_TOKEN: readFileSync(
        `${CREDENTIALS_DIRECTORY}/proton`,
        "utf-8",
      ).trim(),
    });
  }
};

const collect = () => {
  assert.ok(
    ENCLAVE_PROTON_SHARE !== undefined && ENCLAVE_PROTON_SHARE !== "",
    "Missing Proton Pass share",
  );

  const inbox = (command: string) =>
    run(
      "enclave",
      [command, "GitHub"],
      { ...session, ENCLAVE_HOME, ENCLAVE_PROTON_SHARE },
      180_000,
    );

  try {
    return inbox("ref");
  } catch {
    inbox("wait");

    return inbox("ref");
  }
};

const read = (ref: string) => {
  if (/^op:\/\/[\w-]+\/[\w-]+\/password$/u.test(ref) && CREDENTIALS_DIRECTORY !== undefined) {
    return run("op", ["read", "--no-newline", ref], {
      OP_SERVICE_ACCOUNT_TOKEN: readFileSync(`${CREDENTIALS_DIRECTORY}/op`, "utf-8").trim(),
    });
  }

  assert.ok(/^pass:\/\/[\w-]{86}==\/[\w-]{86}==\/password$/u.test(ref), "Invalid login reference");

  return run("pass-cli", ["item", "view", ref], {
    ...session,
    PROTON_PASS_AGENT_REASON: `Read ${repo} metadata`,
  });
};

try {
  assert.equal(process.argv.length, 2);
  assert.ok(repo !== undefined && /^[\w-]+\/[\w-][\w.-]*$/u.test(repo), "Invalid repository");

  checkApproval();

  if (ENCLAVE_GITHUB_REF?.startsWith("op://") !== true) {
    refreshSession();
  }

  checkApproval();
  const ref = ENCLAVE_GITHUB_REF ?? collect();
  checkApproval();
  const token = read(ref);

  assert.ok(/^[\w-]+$/u.test(token), "Invalid GitHub token");

  checkApproval();

  const response = await fetch(`https://api.github.com/repos/${repo}`, {
    headers: { authorization: `Bearer ${token}`, "user-agent": "enclave-example" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });

  assert.ok(response.ok, "GitHub request failed");

  const result: unknown = await response.json();

  assert.ok(result instanceof Object && "open_issues_count" in result);

  const count = result.open_issues_count;

  assert.ok(Number.isSafeInteger(count) && Number(count) >= 0);

  console.log(Number(count), "open issues and pull requests");
} catch {
  console.error("GitHub count unavailable. Check host approval, inbox and manager access.");
  process.exitCode = 1;
}
