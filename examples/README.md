# One approved GitHub read

The agent needs the open issue and pull request count for a private repository. It connects to a Unix socket and gets one line back. It has no choice of command, URL or credential.

```text
agent account                    trusted Linux account

connect ────────────▶ socket ──▶ check approval and repository
                                 collect a pending reply if needed
                                 read one field from the manager
                                 GET /repos/owner/repo
17 open issues… ◀─────────────── return a validated count
```

The [job](github.mts) handles plaintext in memory. Keep its account, code, binaries, credentials and settings outside the agent’s reach. A separate proxy is optional for a trusted job that makes its own HTTPS request. This example rejects redirects and prints no upstream text.

## Choose a login on the host

Use a dedicated, unprivileged `enclave` user with a private home. Install Node.js with native TypeScript support at `/usr/bin/node`. Put the manager CLI and, for intake, the matching `enclave` CLI in `/usr/local/bin` or `/usr/bin`. Use a fine-grained token with [read-only metadata access](https://docs.github.com/en/rest/repos/repos#get-a-repository) to one repository.

Set the repository and a deadline on the host. This example approves one hour of repeated reads.

```sh
export ENCLAVE_GITHUB_REPO=example/private-repo
export ENCLAVE_GITHUB_UNTIL=$(( $(date +%s) + 3600 ))
```

Pick **one** source.

- **Existing Proton Pass login.** Set `ENCLAVE_GITHUB_REF=pass://SHARE_ID/ITEM_ID/password` using [IDs](https://developer.proton.me/pass-cli/reference/secret-references). Skip intake entirely.
- **Missing token.** Leave `ENCLAVE_GITHUB_REF` unset. [Configure Proton intake](../README.md#proton-pass) in a private inbox for this job. Run `enclave ask GitHub token` on the host. Deliver the complete link directly to the person outside model-controlled text. Anyone who sees it can answer first.
- **Existing 1Password login.** Set `ENCLAVE_GITHUB_REF=op://VAULT_ID/ITEM_ID/password`. Use a [service account](https://www.1password.dev/service-accounts/use-with-1password-cli) with read access to a dedicated vault. Add `LoadCredential=op:/etc/enclave/op-token` under `[Service]` in the supplied unit. Only `op read` gets the token. There’s no 1Password write path. We tested successful reads with a simulated account only.

### Proton sessions

Use the same [pass-cli settings](https://developer.proton.me/pass-cli/reference/configuration) for host setup, pickup and later runs. Use a dedicated, persistent `PROTON_PASS_SESSION_DIR`. If the service cannot access a keyring, `PROTON_PASS_KEY_PROVIDER=fs` stores an **unencrypted key beside the session**. Protect that directory and its backups. The example also forwards `PROTON_PASS_LINUX_KEYRING`.

A personal access token session lasts two hours. For unattended renewal, optionally add `LoadCredential=proton:/etc/enclave/proton-token` under `[Service]`. If `pass-cli info` fails, the job passes this scoped token only to `pass-cli login`. Removing the session alone will allow a new login while the token remains valid. Without this option, refresh the session on the host.

## Install the socket

1. Create an `enclave-github` group for approved agent accounts. Give them no access to the `enclave` account.
2. Install `github.mts` as `/usr/local/libexec/enclave-github.mts` owned by root with group `enclave` and mode `0550`. Install [the socket](enclave-github.socket) and [service](enclave-github@.service) under `/etc/systemd/system/`.
3. In root-only `/etc/enclave/github.env` put the settings above as `NAME=value` lines. Use the **numeric** deadline and absolute paths. For intake, include `ENCLAVE_PROTON_SHARE` and any custom `ENCLAVE_HOME`. Store any [systemd credentials](https://systemd.io/CREDENTIALS/) separately in root-only files containing just the token.
4. Run `systemctl daemon-reload` and `systemctl enable --now enclave-github.socket` as administrator.

Each connection starts the job. The agent only needs the [socket client](count.mts) and permission to connect. With the socket installed on the same machine, run this from the agent account.

```sh
node examples/count.mts
# 17 open issues and pull requests
```

## Retry, rotate or revoke

Only one connection runs at a time. A pending answer can occupy it for up to three minutes. Reconnect after an interruption. The host can also collect first with `enclave wait GitHub`. No connection sends a new link. Stop on decline. Check `enclave list` on the host for an [uncertain write](../README.md#proton-pass).

Rotate the token in the same item for the next call. Expiry blocks new reads. A request already sent can finish within its 30-second timeout. To revoke immediately, disable the socket, stop active instances and revoke the relevant tokens at their issuers.

**Test status.** The supplied client and units passed in a networkless container with systemd 262.2 as PID 1. A browser submitted to a disposable Convex relay. The host collected after a restart and reused the login with the relay offline. This test simulated the managers and GitHub. We also tested the socket client on a second machine.

Separately, we interrupted a live Proton Pass save after pass-cli 2.8.2 created the login but before enclave received its ID. Retrying `wait` recovered the same login without duplicating it. A second device rotated the token, and the original reference returned the new value.
