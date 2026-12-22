# Luminila MCP server

A standards-compliant stdio Model Context Protocol (MCP) server for Luminila inventory management and storefront operations, plus a thin CLI bridge for hosts that can only run local commands.

The server exposes Luminila ERP operations through the existing in-app AI tool registry: 10 read tools and 2 guarded write tools, tenant-scoped to the configured account, with schema validation, write confirmation and audit logging.

## Gemini Desktop v1.28.1 limitation

The Gemini Desktop Windows app (v1.28.1, `com.google.gemini.windows`) is an Electron shell around gemini.google.com. It has **no MCP client** and does not read `mcpServers` configuration. Its Task mode can connect a local folder and run sandboxed commands, so the supported way to use this server from Gemini Desktop is the CLI bridge described below (`node mcp/bridge.mjs ...`).

Standard MCP host configuration (`mcpServers`) is supported by **Gemini CLI** and **Antigravity**, which read the same JSON format.

## Quick start for Gemini CLI and Antigravity

1. Copy `mcp/gemini-config.example.json` into your host's MCP configuration file (for example the `mcpServers` block of your Gemini CLI settings or Antigravity's `mcp_config.json`).
2. Replace `<ABS_REPO_PATH>` with the absolute path of this repository (for example `E:\Local_GIT_2\luminila_inv_mgmt`). The `args[0]` entry must be the **absolute path** to `mcp/launcher.mjs`.
3. Fill in the placeholders for `ACCOUNT_EMAIL`, `POCKETBASE_SUPERUSER_EMAIL` and `POCKETBASE_SUPERUSER_PASSWORD`, and set `PB_URL` to your PocketBase URL (default `http://127.0.0.1:8090`).
4. Restart or reload the host so it spawns the server.

You can also generate a paste-ready config from your current shell environment:

```text
node mcp/bridge.mjs config --json
```

The `config` command never copies secret values from the environment: `POCKETBASE_SUPERUSER_EMAIL` and `POCKETBASE_SUPERUSER_PASSWORD` are always emitted as placeholders (`<set-superuser-email>`, `<set-superuser-password>`), and `PB_URL` / `ACCOUNT_EMAIL` use the environment values when set. Host configuration files are never modified automatically; registration is paste-only.

Example `mcpServers` block:

```json
{
  "mcpServers": {
    "luminila": {
      "command": "node",
      "args": ["<ABS_REPO_PATH>/mcp/launcher.mjs"],
      "env": {
        "PB_URL": "http://127.0.0.1:8090",
        "ACCOUNT_EMAIL": "<set-your-account-email>",
        "POCKETBASE_SUPERUSER_EMAIL": "<set-superuser-email>",
        "POCKETBASE_SUPERUSER_PASSWORD": "<set-superuser-password>",
        "LUMINILA_MCP_PROFILE": "analyst",
        "LUMINILA_MCP_ENABLE_WRITES": "0",
        "LUMINILA_MCP_ACTOR": "mcp-client"
      }
    }
  }
}
```

The launcher (`mcp/launcher.mjs`) starts the server with `node --import tsx mcp/server.ts` from the repository root, so it works from any caller working directory. No new dependency is required beyond the repository's existing `tsx` devDependency.

## Task mode and the CLI bridge

For Gemini Desktop Task mode, connect this repository folder and run the bridge from the repository root (or with an absolute path to `mcp/bridge.mjs`):

```text
node mcp/bridge.mjs tools
node mcp/bridge.mjs tools --json
node mcp/bridge.mjs call get_store_overview "{\"days\":7}"
node mcp/bridge.mjs call create_customer "{\"name\":\"Asha\",\"phone\":\"+919999900001\",\"confirm\":true}"
node mcp/bridge.mjs config --json
```

Bridge usage:

```text
node mcp/bridge.mjs [--server <entry>] [--protocol legacy|2026-07-28] [--timeout-ms <n>] <tools|call|config> [args]
```

- `--server` defaults to `<repoRoot>/mcp/launcher.mjs`; relative paths resolve against the repository root. The `config` command never checks whether the server entry exists.
- `--protocol` defaults to `legacy` (legacy `initialize` handshake with protocol version `2025-11-25`). Use `2026-07-28` for stateless `server/discover` / `_meta` requests.
- `--timeout-ms` defaults to `30000` (integer `1000` to `120000`) and covers spawn through final response.
- `tools [--json]` lists the visible tools (`name<TAB>title` lines, or one JSON line with `--json`).
- `call <name> [jsonArgs|-] [--json]` calls a tool. Arguments are inline JSON, or read from stdin when the argument is omitted or `-` (empty stdin is treated as `{}`). Invalid argument JSON exits `2` with `BRIDGE_BAD_ARGS` before any server spawn.
- `config [--json]` prints the paste-ready `mcpServers` JSON on one line and exits `0` without spawning a server.

`call` always prints one JSON line to stdout. Exit codes: `0` success; `1` JSON-RPC error or tool `isError` result; `2` usage, bad arguments, timeout, protocol, spawn or early server exit. Server stderr is forwarded to the bridge's stderr prefixed `[server] ` with known secret values redacted; stdout carries protocol/JSON output only.

## Environment variables

The server reads its configuration once at startup and fails closed on invalid values (exit code `2`, stderr `MCP_CONFIG_ERROR: <CODE>`).

| Variable | Default | Accepted values / notes |
|---|---|---|
| `PB_URL` | `NEXT_PUBLIC_POCKETBASE_URL` else `http://127.0.0.1:8090` | Absolute `http(s)` PocketBase URL consumed by the shared client. |
| `ACCOUNT_EMAIL` | none | Tenant account email, trimmed and lowercased. Required unless `NEXT_PUBLIC_ACCOUNT_EMAIL` is set; if both are set they must match. |
| `NEXT_PUBLIC_ACCOUNT_EMAIL` | none | Preferred account email; must equal `ACCOUNT_EMAIL` when both are set. |
| `POCKETBASE_SUPERUSER_EMAIL` | none | Preferred superuser credential identity, read lazily per tool call. |
| `POCKETBASE_SUPERUSER_PASSWORD` | none | Preferred superuser credential secret (redacted from logs and errors). |
| `PB_ADMIN_EMAIL` | none | Fallback credential identity when `POCKETBASE_SUPERUSER_EMAIL` is unset. |
| `PB_ADMIN_PASSWORD` | none | Fallback credential secret when `POCKETBASE_SUPERUSER_PASSWORD` is unset (redacted from logs and errors). |
| `LUMINILA_MCP_PROFILE` | `analyst` | `analyst` or `operator`; anything else fails startup with `INVALID_PROFILE`. |
| `LUMINILA_MCP_ENABLE_WRITES` | `0` | Truthy: `1`, `true`; falsy: `0`, `false`, empty/unset. Effective only with `operator`. |
| `LUMINILA_MCP_ACTOR` | `mcp-client` | 1 to 120 characters; recorded as the audit `user_name`. |
| `LUMINILA_MCP_TIMEOUT_MS` | `15000` | Per-call server timeout in milliseconds, integer `100` to `120000`. |
| `TENANT_MODE` / `NEXT_PUBLIC_TENANT_MODE` | `single` | Only `single` is supported; `multi` fails with `MULTI_ACCOUNT_UNSUPPORTED`. |
| `LUMINILA_MCP_REQUIRE_LIVE` | unset | Read only by the live verifier (`1` or `true` forces `--require-live` behavior); not read by the server. |

## Tools and write safety

Read tools (always visible for `analyst` and `operator`):

`get_store_overview`, `search_products`, `get_low_stock`, `search_customers`, `list_orders`, `get_order`, `list_invoices`, `get_sales_report`, `get_expenses_summary`, `get_record_details`.

Write tools (visible only with profile `operator` **and** `LUMINILA_MCP_ENABLE_WRITES=1` or `true`):

`create_customer`, `add_order_note`.

Write safety:

- Visibility is controlled by the profile plus the `LUMINILA_MCP_ENABLE_WRITES` flag. With `analyst`, or with `operator` and writes disabled, write tools are hidden from `tools/list` and rejected with `TOOL_NOT_AVAILABLE`.
- Every write call must include boolean `"confirm": true`; missing, `false`, `"true"` or any other value is rejected with `CONFIRM_REQUIRED` before execution.
- Unknown arguments, `confirm` on a read tool, oversized arguments (over 20,000 characters) and schema failures are rejected without reaching the handler or PocketBase.
- Account email, actor and timeout are bound from server configuration; tool arguments never control the tenant account.
- Successful writes append an `activity_logs` audit row attributed to `LUMINILA_MCP_ACTOR`; audit failures are reported without leaking details, and secret values are redacted from results.
- `create_customer` deduplicates on the last 10 phone digits and returns the existing record without creating a duplicate.

## Troubleshooting

- **Wrong working directory (cwd) / path not found:** launch through `mcp/launcher.mjs` (absolute path in host config) or `mcp/bridge.mjs`; both reset the server's working directory to the repository root so `tsx` and `@/` path aliases resolve.
- **Missing `tsx`:** the launchers run `node --import tsx ...` against the repository's existing devDependency. If `tsx` cannot be resolved, install repository dependencies in that checkout; the launchers emit `LAUNCHER_SPAWN_ERROR` or `BRIDGE_SPAWN_ERROR` on spawn failures.
- **Wrong credentials / `The data store is unavailable.`:** verify `PB_URL`, `POCKETBASE_SUPERUSER_EMAIL`/`POCKETBASE_SUPERUSER_PASSWORD` (or the `PB_ADMIN_EMAIL`/`PB_ADMIN_PASSWORD` fallback) and that PocketBase is running. The server stays alive and answers `ping` after a failed tool call.
- **`DEP0205` warning on stderr:** Node emits a `module.register()` deprecation warning on stderr when `tsx` loads. Stderr is diagnostic-only; stdout carries protocol lines only. The bridge prefixes forwarded server stderr with `[server] `.
- **Startup config error (`MCP_CONFIG_ERROR: <CODE>`):** the server exits `2` without serving. Check `ACCOUNT_EMAIL`/`NEXT_PUBLIC_ACCOUNT_EMAIL` equality, `LUMINILA_MCP_PROFILE`, `LUMINILA_MCP_ENABLE_WRITES`, `LUMINILA_MCP_ACTOR`, `LUMINILA_MCP_TIMEOUT_MS` and `TENANT_MODE`.
- **Live checks:** `node --import tsx src/scripts/verify-mcp-live.ts --require-live` (or `npm run verify:mcp -- --require-live`) gates on a live PocketBase health check and prints `LIVE_CHECK_BLOCKED` with exit `3` when the stack or required environment variables are missing. Without `--require-live` it prints `SKIP verify-mcp-live` and exits `0`.
- **Bridge errors:** exit `2` error envelopes include `BRIDGE_USAGE`, `BRIDGE_BAD_ARGS`, `BRIDGE_TIMEOUT`, `BRIDGE_SERVER_EXIT` and `BRIDGE_SPAWN_ERROR`; exit `1` envelopes include `TOOL_ERROR` and `JSON_RPC_ERROR`.

## Manual Gemini Desktop Task-mode check

This check is **user-performed** and is **not verified by shell probes** in this repository's automated runs.

1. Open Gemini Desktop (v1.28.1) and connect this repository folder to Task mode.
2. In the task, ask it to run `node mcp/bridge.mjs tools --json` from the connected folder and confirm the 10-tool catalog is returned (`get_store_overview` first).
3. Ask it to run `node mcp/bridge.mjs call get_store_overview "{\"days\":7}"` (with `PB_URL`, `ACCOUNT_EMAIL` and credentials present in the task environment) and confirm the JSON result has `"ok": true` and a `structuredContent.summary`.
4. Optionally run `node mcp/bridge.mjs config --json` and confirm the emitted `mcpServers` JSON contains placeholders rather than real secrets.

## Development and verification

- Bridge and fixture tests: `node --import tsx src/scripts/test-mcp-bridge.ts` (runs without the server core or a live database, using `mcp/fixtures/fake-mcp-server.mjs`).
- Server core tests: `node --import tsx src/scripts/test-mcp-server.ts`.
- Combined MCP tests: `npm run test:mcp`.
- Live verifier: `npm run verify:mcp -- --require-live` (requires disposable PocketBase on `PB_URL`, typically `http://127.0.0.1:8095`).
