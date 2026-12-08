import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { TaskController } from './controller.js';
import { createServer } from './server.js';

const index = process.argv.indexOf('--config');
const filename = index >= 0 ? process.argv[index + 1] : process.env.AGENT_TASK_MCP_CONFIG;
if (!filename) {
  process.stderr.write('Set AGENT_TASK_MCP_CONFIG or pass --config with a configuration file.\n');
  process.exit(1);
}
let controller;
try {
  controller = new TaskController(await loadConfig(filename));
  await controller.initialize();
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
