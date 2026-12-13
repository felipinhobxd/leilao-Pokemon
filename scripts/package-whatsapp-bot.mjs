import { cp, mkdir, mkdtemp, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// An allowlist keeps root builds, credentials, sessions, and local data out.
const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'test-results');
await mkdir(output, { recursive: true });
const deploy = await mkdtemp(join(output, 'wispbyte-bot-'));
const bot = (await readdir(join(root, 'bot'), { withFileTypes: true }))
  .filter(entry => entry.isFile() && (['package.json', 'package-lock.json', '.env.example'].includes(entry.name)
    || (entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs'))))
  .map(entry => join('bot', entry.name));
const files = [...bot, join('lib', 'business-backup.mjs')];
let bytes = 0;
for (const file of files) {
  const destination = join(deploy, file);
  await mkdir(join(destination, '..'), { recursive: true });
  await cp(join(root, file), destination);
  bytes += (await stat(destination)).size;
}
console.log(`${deploy}\n${files.length} arquivos, ${bytes} bytes antes do npm ci --omit=dev.`);
