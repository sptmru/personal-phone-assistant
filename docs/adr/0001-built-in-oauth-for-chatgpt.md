# Built-in OAuth for ChatGPT

The owner chose to host the OAuth issuer with the phone assistant so they can link ChatGPT through the existing HTTPS tunnel and approve access with a separate owner password. The API uses the MCP SDK's OAuth endpoints, restricts client registration to ChatGPT callbacks, and stores client registrations and resource-bound grants in PostgreSQL. Existing bearer clients and the optional external JWT issuer configuration support the same MCP scopes.

Knowledge Base decision `67426196-aa66-5943-8485-941ef964119c`.
