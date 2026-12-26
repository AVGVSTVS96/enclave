# Connect a client

[Choose how the agent will use the credential first](../README.md#let-an-agent-use-a-credential). MCP handles the request and pickup. The host provides the approved action.

Use a pinned enclave 0.3.0 or newer. These examples start a local stdio server in a **trusted** account. For a source build, replace `enclave` with `node` and insert the absolute path to `dist/enclave.js` before `mcp`. Configure `ENCLAVE_PROTON_SHARE` in the server environment to [save new logins in Proton Pass](../README.md#proton-pass).

**Private prompts** require a client that supports [MCP URL elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation). The examples show how to register a server. Client support for prompts varies. Check it with a test request.

- If the client lacks a private prompt, `request_secret` stops before opening a link. The trusted host can run `enclave ask` and deliver the link directly. `wait_for_secret` can still collect the reply.
- If you trust the agent and its chat history with the **entire link**, `enclave mcp --allow-chat-link` enables a text fallback for clients without URL prompts. Anyone who sees it can reply first. A declined, dismissed or failed prompt never falls back to chat.

<details>
<summary><b>Claude Code</b></summary>

```sh
/plugin marketplace add AVGVSTVS96/enclave
/plugin install enclave@enclave
```

For the MCP tools, run the installed CLI.

```sh
claude mcp add enclave -- enclave mcp
```

</details>

<details>
<summary><b>Codex</b></summary>

```sh
codex mcp add enclave -- enclave mcp
```

Use an interactive session for new links. In Codex 0.177.3, the `on-request` approval policy passed the private prompt to the client. The `never` policy declined it automatically. A trusted host can still deliver the link separately.

</details>

<details>
<summary><b>Cursor, Claude Desktop, Windsurf, Cline, Roo Code, Kiro, Junie, Factory</b></summary>

Configure the server in the client’s MCP settings.

```json
{
  "mcpServers": {
    "enclave": { "command": "enclave", "args": ["mcp"] }
  }
}
```

| App | Where it goes |
| --- | --- |
| Cursor | `~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project |
| Claude Desktop | Settings → Developer → Edit Config |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| Cline | MCP Servers → Configure MCP Servers |
| Roo Code | `.roo/mcp.json` |
| Kiro | `~/.kiro/settings/mcp.json` |
| JetBrains Junie | `~/.junie/mcp/mcp.json` |
| Factory | `~/.factory/mcp.json` |

</details>

<details>
<summary><b>VS Code and GitHub Copilot</b></summary>

Add the server to `.vscode/mcp.json`.

```json
{
  "servers": {
    "enclave": { "type": "stdio", "command": "enclave", "args": ["mcp"] }
  }
}
```

</details>

<details>
<summary><b>Gemini CLI</b></summary>

```sh
gemini mcp add enclave enclave mcp
```

</details>

<details>
<summary><b>Grok Build</b></summary>

```sh
grok mcp add enclave -- enclave mcp
```

</details>

<details>
<summary><b>OpenCode</b></summary>

Add the server to `opencode.json`.

```json
{
  "mcp": {
    "enclave": { "type": "local", "command": ["enclave", "mcp"] }
  }
}
```

</details>

<details>
<summary><b>Zed</b></summary>

Add the server to Zed’s `settings.json`.

```json
{
  "context_servers": {
    "enclave": { "command": "enclave", "args": ["mcp"], "env": {} }
  }
}
```

</details>

<details>
<summary><b>OpenClaw, Hermes and other chat assistants</b></summary>

For OpenClaw, add the server with the CLI.

```sh
openclaw mcp add enclave --command enclave --arg mcp
```

For Hermes, edit `~/.hermes/config.yaml`.

```yaml
mcp_servers:
  enclave:
    command: enclave
    args: ["mcp"]
```

</details>

<details>
<summary><b>Goose</b></summary>

Run `goose configure`, choose **Add Extension → Command-line Extension** and enter `enclave mcp`.

</details>
