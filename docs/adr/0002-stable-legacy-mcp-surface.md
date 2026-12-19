# Retain the legacy MCP surface through a compatibility adapter

Existing clients depend on the exact `/mcp` tool schemas, OAuth discovery and result envelopes. Map those tools to the shared v2 application commands and project the richer domain states into the legacy views. Use additive tool names for broader inputs and keep the new REST contract versioned.

The baseline fixtures cover legacy behavior from the preserved Git commit. Runtime tables and credentials belong to the separate v2 deployment. At cutover, explicitly decide how to preserve or re-establish existing authorized grants before changing the endpoint. [Legacy wire contract](../contracts/legacy-mcp/README.md)
