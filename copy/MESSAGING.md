# enclave messaging

## One line

> Ask for a password or API key by one-time link. Your browser locks the answer before sending it.

## Show the handoff

**Your agent needs a password. You get a link.**

You open the link, enter the password and tap **Lock and send**. No app or account needed. You can decline. The computer that asked can save your answer for later, even if the job restarts.

For developers, show what happens on the host. A job needs a GitHub token. The person opens a link on their phone. The host saves the answer in Proton Pass. The agent asks for the issue count and gets a number.

Use the real [phone page](../page/index.html) and the [working example](../examples/). Show the default local vault separately.

## Voice

The brief was “It's for everyone, so it has to be dead simple, grandma-level.”

- Keep the names enclave and hex lowercase. Use sentence case and everyday words on the page.
- Say “locked” on the phone, “encrypted” in the security details. Say “relay” and “link”.
- Cut what the screen already shows. Describe what happened and what to do next. Avoid superlatives and scare tactics.
- The answering device could be a phone or a computer. The host is the computer running enclave. The model may be elsewhere.

## Be precise

| Moment | What we know |
| --- | --- |
| Open | The browser omits the fragment from the HTTP request. Anyone with the full link sees the question, public key and self-reported sender. |
| Send | The page encrypts the answer in the browser. The relay serves that page, so its operator is trusted. [304 bytes is the smallest padded reply](../src/answer.ts). |
| Sent | The relay received the reply. The phone cannot confirm pickup or storage. |
| Collect | The host can open the answer. One reply per link, with a [24-hour deadline](../convex/requests.ts) for submission and pickup. The credential may last longer. |
| Save | The default is local. With [Proton intake](../src/proton-inbox.ts), the host creates a login and keeps a reference. |
| Use | A separate, trusted host can return just an approved result. A shell on the vault account can read credentials. Output masking alone cannot isolate a model. |

Never promise verified identity, universal autofill, instant deletion, or that every secret is the same size. Keep release claims tied to the version of the CLI and relay that people can actually use.

## Launch draft

Pair the post with a short recording of a real request using a test login. Show both ends, from the link through the saved field names.

> your agent needs a password. you probably don’t want it sitting in your chat history
>
> i made enclave so you can answer through a one-time link. open it on your phone, type the password and tap lock and send
>
> your browser encrypts the answer. the job can pick it up even if the server restarted while you were away

Reply with the [repository](https://github.com/AVGVSTVS96/enclave) and the tested install command for the release.
