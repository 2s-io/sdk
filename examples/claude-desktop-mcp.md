# Wiring `@2sio/mcp` into Claude Desktop

Claude Desktop launches MCP servers as child processes via the `mcpServers` block of `claude_desktop_config.json`.

## Config file location

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

## Minimal config

```json
{
  "mcpServers": {
    "2sio": {
      "command": "npx",
      "args": ["-y", "@2sio/mcp"],
      "env": {
        "EVM_PRIVATE_KEY": "0x...your_funded_base_mainnet_key..."
      }
    }
  }
}
```

Restart Claude Desktop. Open a new conversation — the model now has access to all 39 2s.io tools (patents search, sanctions screening, AI summarization, image description, geocoding, weather, gas oracle, etc.). It will sign and pay automatically per call.

## Bearer mode (unavailable)

Prepaid bearer accounts are disabled: `/api/account/create` returns 410 and
deposits to previously issued addresses are not credited. Do not send USDC to
any 2s deposit address. Use x402 per-call payment (above) instead.

## Capping per-call spend

```json
{
  "mcpServers": {
    "2sio": {
      "command": "npx",
      "args": ["-y", "@2sio/mcp", "--max-price", "0.02"],
      "env": { "EVM_PRIVATE_KEY": "0x..." }
    }
  }
}
```

The server will refuse any tool call whose advertised price exceeds the cap, regardless of what the model requests.

Since 1.84.0 the server is capped by default at $0.50 per call and $5 per server session. Set `TWOS_MAX_PRICE_USD` / `TWOS_BUDGET_USD` in `env` (or pass `--max-price` / `--budget`) to change them; an invalid value makes the server exit instead of running uncapped.
