import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { ContextController } from './context.js';
import { createServer } from './server.js';

const index = process.argv.indexOf('--config');
const filename = index >= 0 ? process.argv[index + 1] : process.env.AGENT_TASK_MCP_CONFIG;
let controller;
try {
  controller = new ContextController(await loadConfig(filename));
  const server = createServer(controller);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await controller.close();
    await server.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdin.once('end', stop);
  await server.connect(new StdioServerTransport());
} catch {
  process.stderr.write('Cannot start agent-task MCP. Check the local configuration and private storage.\n');
  await controller?.close();
  process.exitCode = 1;
}
