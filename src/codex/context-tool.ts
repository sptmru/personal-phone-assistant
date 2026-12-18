import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const context = process.env.PPA_TASK_CONTEXT;
delete process.env.PPA_TASK_CONTEXT;
if (!context) throw new Error('Missing scoped task context');
const server = new McpServer({ name: 'task-context', version: '0.1.0' });
server.registerTool('get_task_context', {
  description: 'Read the current phone task objective, delegated authority and any reference facts supplied by the requester.',
  inputSchema: {},
  annotations: { readOnlyHint: true, openWorldHint: false },
}, async () => ({ content: [{ type: 'text', text: context }] }));
await server.connect(new StdioServerTransport());
