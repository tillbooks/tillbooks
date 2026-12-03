# Installing the TILL MCP server (for AI agents)

TILL is a local-first Swiss accounting and ERP app. Its MCP server runs on the user's own machine and
keeps the books in one SQLite file. No API key, no account, no network service.

## Requirements

- Node.js 22 or newer (`node --version`).
- macOS or Linux. On Windows, use WSL.

## Add the server to the MCP client

Use stdio with `npx`. The `@beta` tag gets the newest beta as soon as it is published.

```json
{
  "mcpServers": {
    "tillbooks": {
      "command": "npx",
      "args": ["-y", "tillbooks@beta", "mcp"]
    }
  }
}
```

Optional environment variables:

- `TILL_DB_PATH`: the books file. Default `~/.till/till.db`.
- `TILL_SUPPORT_DIR`: backups and support files. Default `~/.till`.

## Check it works

Three calls, in this order. Every answer carries `ok`.

1. `list_workspaces` with `{}`. It lists the books in the file. On a fresh install the list is
   empty: `{"workspaces":[],"ok":true}`.
2. If the list is empty, create the demo company. `create_demo_workspace` is reached through
   `call_tool`, which runs any verb whether or not the tool list shows it, and it needs an
   `idempotencyKey`:

   ```json
   { "name": "create_demo_workspace", "args": { "idempotencyKey": "demo-1" } }
   ```

   Send that as the arguments of `call_tool`. The answer names the new `workspaceId`. Sending the
   same key again returns the same demo, never a second one. If the list was not empty, skip this
   step and take a `workspaceId` from it.
3. `whoami` with `{ "workspaceId": "<the id>" }`. It answers `ok: true` with your seat (role and
   capabilities) in that workspace. Pass the same `workspaceId` to every later call.

Instead of step 2, the user can open the Studio with `npx -y tillbooks@beta up`
(http://127.0.0.1:8788) and choose "Try the demo" ("Demo ausprobieren"); then call
`list_workspaces` again.

When a verb you need is not in the tool list, `get_api_catalog` with `{ "query": "..." }` finds it,
and `call_tool` runs it.

## Rules for the agent

- Work in the demo company until the user says otherwise.
- By default, postings, payments, access changes and deletions wait as proposals until the user
  approves them in the Studio. Tell the user when that happens. Decide a proposal yourself only when the
  owner has granted it (setting `agent.decide_proposals`, Studio > Setup > Settings > Agent); otherwise
  the refusal says where the owner grants it.
- Never ask for, read or type passwords, e-banking logins, EBICS keys or card numbers.

The full guide is in [AGENTS.md](AGENTS.md).
