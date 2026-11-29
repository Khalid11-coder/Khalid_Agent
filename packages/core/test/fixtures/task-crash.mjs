import { appendFileSync } from 'node:fs';
import { KhalidAgent } from '../../dist/index.js';

const [dataDir, project, marker] = process.argv.slice(2);
const reply = (message, finish_reason) => new Response(JSON.stringify({ choices: [{ message, finish_reason }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { headers: { 'content-type': 'application/json' } });
const fetch = async () => reply({ role: 'assistant', content: null, tool_calls: [{ id: 'effect-1', type: 'function', function: { name: 'effect', arguments: '{}' } }] }, 'tool_calls');
const agent = KhalidAgent.open({ dataDir, fetch });
agent.providers.add({ name: 'mock', baseUrl: 'https://mock.invalid/v1' });
agent.providers.addModel('mock', 'model', { priceInput: 1, priceOutput: 1 });
agent.providers.setDefaultModel('mock/model');
agent.providers.setTitleModel('off');
const tool = { name: 'effect', risk: 'execute', parameters: { type: 'object', properties: {} }, summary: () => 'synthetic effect',
  run: async () => { appendFileSync(marker, 'effect\n'); process.send?.({ type: 'effect' }); return new Promise(() => {}); } };
await agent.startConversation({ cwd: project }).send('perform one effect', { tools: [tool], mode: 'auto', autoTitle: false });
