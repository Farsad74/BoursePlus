import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parse } from 'dotenv';

const source = process.argv[2];
if (!source) throw Error('Usage: npm run keys:import -- /private/APIKeys.txt');
const keys = readFileSync(source, 'utf8')
  .split(/\r?\n/)
  .map((x) => x.trim())
  .filter(Boolean);
if (
  keys.length < 1 ||
  keys.length > 20 ||
  keys.some((k) => !/^[-A-Za-z0-9._+/=]{1,256}$/.test(k)) ||
  new Set(keys).size !== keys.length
)
  throw Error('Expected 1 to 20 distinct keys, one per line.');
const previous = readFileSync('.env', 'utf8');
const names = keys.map((_, i) =>
  i === 0
    ? 'BRS_API_KEY'
    : i === 1
      ? 'BRS_API_KEY_SECONDARY'
      : 'BRS_API_KEY_BACKUP_' + (i - 1),
);
const keep = previous
  .split(/\r?\n/)
  .filter(
    (line) =>
      !/^\s*(?:export\s+)?BRS_API_(?:KEY(?:_SECONDARY|_BACKUP_\d+)?|ACTIVE_KEY)\s*=/.test(
        line,
      ),
  );
const updated =
  keep.join('\n').trimEnd() +
  '\nBRS_API_ACTIVE_KEY=primary\n' +
  names.map((name, i) => name + '=' + keys[i]).join('\n') +
  '\n';
const cfg = parse(updated);
if (names.some((n, i) => cfg[n] !== keys[i]))
  throw Error('Could not verify key file');
const temp = '.env.' + randomUUID() + '.tmp';
writeFileSync(temp, updated, { flag: 'wx', mode: 0o600 });
renameSync(temp, '.env');
console.log('Installed ' + keys.length + ' keys. Restart the server.');
