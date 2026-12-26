---
name: enclave
description: Ask for a missing password or API key by one-time link, resume a pending request, or use an approved credential-backed action. Use when a task needs a credential or someone is about to paste one in chat.
license: MIT
---

# enclave

Keep credentials out of chat and tool output. Prefer an approved action that already has access. A shell on the vault account can read its secrets.

1. **Check first.** Use `list_secrets` or `enclave list <search>`. You’ll see names and fields. Proton mode lists just this inbox. If there’s a pending request the person accepted, resume it.
2. **Ask once.** Explain the task, destination and intended reuse. Use `request_secret` or the configured `enclave ask`. Request only the missing fields. The default is `password`.
   ```sh
   enclave ask GitHub token
   enclave ask Netflix email password
   ```
   Leave the link in the client’s private prompt. If the client lacks a prompt, let the trusted host deliver the link. Only relay a link yourself in a trusted shell or when the host enabled `--allow-chat-link`. Keep it in the intended private conversation, including everything after `#`. Anyone with it can answer first.
3. **Collect.** Use `wait_for_secret` or run `enclave wait <name>` in the background. Resume after a timeout or restart with the same name. A link lasts up to 24 hours. Stop on decline, dismissal or expiry. Never issue another request without the person’s agreement.
4. **Use the approved action.** A saved login doesn’t authorize a new action. If the host has no action for this task, say which operation is missing. Never request another credential to work around a missing action. If delivery is uncertain, have the host check the destination before retrying.

## Trusted local workflows

- In Proton mode, ask for one of `password`, `token` or `key`, optionally with `username` or `email`. If a matching login exists, have the host connect it by ID. Leave imports, reference changes and cancellations to the host.
- With the local vault, `enclave run VAR=name/field command` gives a trusted command the plaintext and masks exact matches in its output. Use only approved commands. `enclave get` prints plaintext, including the current code for a `totp` field. Never print, transform or read back secrets.
- For an authorized Chrome sign-in, `enclave passkey <name>` arms the saved passkey once for five minutes. Then click the site’s passkey sign-in.

If a secret was pasted into chat, don’t repeat it. Explain that it’s now in the history and recommend rotating it.
