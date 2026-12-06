// Manual CLI command: `npm run sync-openrouter -w @nopear/worker` (pass `--replace` to clear other providers).
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { syncOpenRouterFreeModels } from './agent/openrouter-free';

const expand = (p: string) => resolve(p.startsWith('~') ? join(homedir(), p.slice(1)) : p);
const modelsPath = expand(process.env.NOPEAR_PI_MODELS || '~/.pi/agent/models.json');
const replaceAll = process.argv.includes('--replace');

const res = await syncOpenRouterFreeModels({ modelsPath, replaceAll });
console.log(`[nopear] synced ${res.count} OpenRouter free models → ${modelsPath} (provider: openrouter-free)`);
for (const m of res.models) {
  console.log(`  - ${m.id} (${m.name})`);
}
