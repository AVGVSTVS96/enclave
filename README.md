<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/header-dark.png" />
    <img src="assets/header-light.png" width="838" alt="enclave" />
  </picture>
</h1>

Your agent needs a password. You open a link on your phone, fill in the form and tap **Lock and send**. Your browser encrypts the answer before it leaves. You don’t need an app or account to reply.

The host running enclave can collect the answer after a restart. Save a new login in [Proton Pass](#proton-pass) or use the built-in [local vault](#local-vault) for trusted programs.

**Already have the credential?** Skip the link. [Give the agent one approved job](#let-an-agent-use-a-credential) that uses the existing login.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/ledger-dark.png" />
    <img src="assets/ledger-light.png" width="300" alt="A Netflix request in the ledger theme with email and password fields and the choice to send or decline" />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/field-dark.png" />
    <img src="assets/field-light.png" width="300" alt="The same page in the field theme, on a full blue background" />
  </picture>
</p>

## Try it

Run these commands on a trusted host with Node.js 22 or newer.

```sh
npm install --global enclave-link@0.3.0
enclave ask GitHub token
# Send the full link privately, outside the model’s conversation.
enclave wait GitHub
enclave list GitHub
```

This saves locally. To create a login in Proton Pass, [set the destination](#proton-pass) **before** asking.

**Upgrading from 0.2.x?** Existing local items work as they are. [MCP](#set-up-your-agent) now requires a private prompt by default. Chat links, shell commands and passkey signing each require an explicit opt-in. If you self-host the relay, [deploy the matching page and functions](#host-your-own) for declines and server-side deadlines.

## Ask once

- `enclave ask Netflix email password` opens a request. The default field is `password`. Share the full link, including everything after `#`. The first reply wins. Submit and collect within 24 hours of creation.
- `enclave wait Netflix` collects it and reports only the field names. Restart the command with the same home and destination after an interruption. A decline ends the request. Stop there.
- `enclave list [search]` shows saved and pending fields. Asking for the same fields on an unanswered request returns the original link without extending it. A submitted answer or different field list blocks replacement.
- `enclave cancel Netflix` discards an uncollected reply and closes the link. If the relay is unavailable, the local key is discarded and the link may still appear open. Retry `cancel` to finish closing it.

Set `ENCLAVE_HOME` to a persistent private directory (default `~/.enclave`), `ENCLAVE_FROM` to the name shown on the form, and `ENCLAVE_RELAY` to override the hosted relay. Sender names are self-reported.

## Proton Pass

If a credential already exists, use its [ID-based reference](https://developer.proton.me/pass-cli/reference/secret-references) directly in the approved job. There’s no reason to copy a whole vault or ask the person again.

**Saving new logins is experimental.** We tested a live save with pass-cli 2.4.1. After a CLI restart, `wait` saved the login and a second device read back the exact username, email and password. Retrying left one login.

Use [pass-cli](https://developer.proton.me/pass-cli/guides/ai-agents) on the trusted host with access to a dedicated vault. Keep the session and its bootstrap token away from the agent.

In pass-cli 2.4.1, `agent create --vault` grants **viewer** access. A viewer can list items but Proton will refuse a new login. For intake, [grant editor access](https://developer.proton.me/pass-cli/reference/agent#agent-access-grant) to just the intake vault. For an existing vault named “Intake”, run these commands in the owner’s session.

```sh
pass-cli agent create enclave-intake --expiration 1h
pass-cli agent access grant enclave-intake --vault-name Intake --role editor
```

The first command prints a token. Use it to [sign in](https://developer.proton.me/pass-cli/guides/ai-agents) on the trusted host. **Use the share ID from that agent session** for both intake and [revoking the grant](https://developer.proton.me/pass-cli/reference/agent#agent-access-revoke). The owner sees a different ID for the same vault.

```sh
pass-cli vault list
export ENCLAVE_PROTON_SHARE='paste the share ID here, including the final =='
enclave ask GitHub token
enclave wait GitHub
enclave ref GitHub          # pass://<share-id>/<item-id>/password
```

Keep the same `ENCLAVE_HOME` and `ENCLAVE_PROTON_SHARE` in the job’s configuration across restarts. An empty or invalid ID fails. With the variable unset, the CLI uses the local vault and cannot see Proton requests.

- Ask for one of `password`, `token` or `key`, optionally with `username` or `email`. The host passes the answer to [login creation](https://developer.proton.me/pass-cli/reference/item-create) on stdin. All three secret names map to the login’s password field. Use `enclave ref GitHub username` for a requested username.
- After pickup, enclave keeps the field names, item ID and a request identifier under `inbox/<share-id>/`. The host handles plaintext in memory. `list` shows this inbox only. It doesn’t query the vault for fresh values or confirm that an item still exists.
- An existing matching title blocks creation. Rotate the value in Proton Pass. `enclave forget GitHub` clears the local reference or record of an attempted write. It leaves the Proton login alone.

**If a write is interrupted**, retry `wait`. It checks for one active, matching login and verifies the submitted fields before adopting its ID. It will never repeat an uncertain create on its own. If confirmation fails, inspect the dedicated vault. Use `forget` only after checking the result. Then `cancel` the pending request, or retry `wait` before expiry if you verified there was no write.

## Let an agent use a credential

A shell on the vault account can read its credentials. Keep the model on a separate account or machine. The trusted host controls the link, its delivery, the password manager session and every command that can use it.

```text
person ── locked reply ──▶ relay ──▶ trusted host ──▶ Proton Pass
                                         │                │
agent ── request count ──▶ socket ──▶ approved job ◀──────┘
agent ◀────────────── 17 open issues and pull requests
```

[The Linux example](examples/) exposes one socket. A member of the approved group can ask for the open issue and pull request count in one repository until a deadline. It reads an existing Proton Pass or 1Password login by ID, or picks up a missing token into Proton Pass. The agent gets only a number. It cannot choose a URL or pass a command.

Approving a job and saving a login are separate decisions. Enclave resumes pickup. Your runner must restart the job and handle duplicate effects. Keep its configuration, code and environment outside the agent’s control.

## Set up your agent

Use the [skill](skills/enclave/SKILL.md) for a trusted shell or [connect an MCP client](docs/clients.md) with `enclave mcp` over stdio. For isolated agents, keep the **client that presents links** on the trusted side too. The model must have no control over the link the person opens. Anyone who sees it can answer first or substitute a link of their own.

| Default MCP tool | Behavior |
| --- | --- |
| `list_secrets` | Lists names and fields, including pending requests. In Proton mode it shows only this inbox. |
| `request_secret` | Requires a private URL prompt. If unsupported, it stops before opening a link. The host can deliver one directly. |
| `wait_for_secret` | Collects a reply, reports a decline or returns “still waiting” after 45 seconds without an answer. Resume with the same name. Saving can take longer. |

Only a trusted agent should use `--allow-chat-link`. It lets clients without private prompts put the full link in chat. A failed, dismissed or declined prompt stays private.

Only the host can cancel or forget. In local mode, `--allow-passkey` adds `sign_in_with_passkey` and `--allow-run` adds `run_with_secrets`. **The latter grants arbitrary shell access to the server account.** Both flags are off by default and unavailable in Proton mode.

## SDK

```ts
import { openProton } from "enclave-link"

const inbox = openProton({ shareId })

// Run once when a person agrees to provide a missing credential.
const request = await inbox.ask("GitHub", ["token"])
await sendPrivately(request.url)

// The same host can resume this step in a new process.
await inbox.wait("GitHub")
const ref = await inbox.ref("GitHub")
```

`shareId` and `sendPrivately` come from your application. On restart, check `inbox.list()` for a pending request or an existing reference first. A missing entry alone is no reason to ask again. `wait` accepts an optional `AbortSignal` and throws `RequestDeclinedError` on a browser decline. `request.wait()` and `request.cancel()` apply only to that specific request.

`openProton({ shareId, home, relay, from })` also provides `cancel` and `forget`. The exported `vault` and `openVault({ home, relay, from, store })` always use the local workflow, regardless of `ENCLAVE_PROTON_SHARE`. A custom `ItemStore` implements `get`, `put`, `remove` and `names`. Even with an in-memory store, pending keys live on disk.

## Local vault

This is the default without `ENCLAVE_PROTON_SHARE`. Use it for trusted programs, or put it behind the same host boundary as a password manager.

| Command | Effect |
| --- | --- |
| `enclave save <name> <field>` | Reads a value from stdin and removes one trailing newline. |
| `enclave get <name> <field>` | Prints plaintext. A `totp` field returns a current six-digit code. |
| `enclave run VAR=<name>/<field>… <command…>` | Puts plaintext in the child environment and masks exact values in stdout and stderr. The child can disclose them in other ways. |
| `enclave rm <name>` | Deletes a saved item. Use `cancel` for a pending request. |
| `enclave import proton [vault…]` | Copies supported items, including 2FA keys and passkeys, from the named vaults or **all** vaults if none are named. |

Import is for existing local workflows. It doesn’t write back to Proton. Reimport tracks items by ID and keeps a separate local item when titles collide. Locally added fields survive a remote deletion. An override of an imported field lasts until Proton changes that field. After an interruption, the next local vault write finishes recovery. Back up the local store and key privately before importing.

### Passkeys

`enclave passkey GitHub` arms a saved passkey for one Chrome sign-in within five minutes. Click the site’s passkey button. The extension asks `enclave sign` for an assertion. `get` and `run` refuse passkey fields. An account with file access to the vault still has the key material.

The optional installer targets Google Chrome on Linux. It uses `sudo` to install a machine-wide Chrome policy affecting **every profile**. For a published release, use a clone at the same tag as your signer. Inspect [the installer](extension/install) before running it.

```sh
git checkout "v$(enclave --version)"
extension/install                 # uses the matching npm release via npx
# Or, for a signer on another host, use its matching tag and run
# extension/install ssh my-server enclave sign
```

## Security

The [answer page](page/page.ts) encrypts a padded JSON reply using [HPKE](https://www.rfc-editor.org/rfc/rfc9180) with X25519, HKDF-SHA256 and AES-128-GCM. The [Web Crypto implementation](src/hpke.ts) has an [RFC test vector](test/hpke.test.ts). Replies are padded in 256-byte blocks. The smallest upload is 304 bytes. Larger ones reveal a size range. The relay caps the encrypted body at 16 KiB.

- **Protect the link.** Browsers omit the part after `#` from HTTP requests. Anyone who sees the full link can read the question and public key, answer or decline first, or substitute another link. Confirm the sender and destination through a channel you trust. Avoid secrets in names or labels.
- **Trust the page and recipient.** The relay stores encrypted replies and serves the code that encrypts them. A compromised operator could change the page. The normal page has a strict Content Security Policy, inlined assets and no third-party requests.
- **Sent means received by the relay.** The host collects through a Convex subscription and requests deletion after pickup. The relay schedules cleanup at 24 hours. Failed cleanup may leave ciphertext longer. The deadline doesn’t expire the saved credential.
- **Protect the host.** Pending files include private keys and relay tokens. Local items are encrypted under `~/.enclave/items` with the key in `~/.enclave/key.json`. Keep the entire directory and backups private. Separate OS accounts must also protect password manager sessions, environment, executables and job definitions.

## Host your own

The hosted relay is the default. To run the [Convex](https://convex.dev) app yourself, use Convex Cloud or the [open-source backend](https://github.com/get-convex/convex-backend). For Convex Cloud, from this checkout run the following.

```sh
bun install
bun run dev --once
bun run deploy
```

Point the host at `ENCLAVE_RELAY=https://<deployment>.convex.cloud`. Each pending request remembers its original relay. The CLI and SDK ship separately from the relay and page. Page or relay changes require `bun run deploy`.

The default theme is `ledger`. Set `ENCLAVE_THEME=field` or pass the path to your own CSS based on [ledger.css](page/themes/ledger.css). Both built-in themes follow light and dark mode. Choose an optional accent at build time.

```sh
ENCLAVE_THEME=field ENCLAVE_COLOR='#ff4a2e' bun run deploy
```

## Develop

```sh
bun install --frozen-lockfile
bun run check                         # lint, format, type checks, Node tests
scripts/check-package                 # install the tarball in a clean project
bun run build                         # CLI, SDK and declarations in dist/
bun --filter enclave-brand page       # phone checks in Chrome (or set CHROME)
bun --filter enclave-brand page --write  # refresh screenshots and social card
bun --filter enclave-site build
```

Use a current Node.js release that runs TypeScript directly. See [the project map](AGENTS.md) for package boundaries and the normal release steps.

## License

MIT
