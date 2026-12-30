import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SERVER_VERSION, PINNED_NPM_PACKAGE } from '../dist/constants.js';
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
const pkg = read('package.json');
const lock = read('package-lock.json');
const server = read('server.json');
const plugin = read('agent-plugin/plugin.json');
const launch = read('agent-plugin/mcp.json').mcpServers.withings;
function verify(p, l, s, runtime, pinned, pluginVersion, launcher) {
  assert.equal(l.version, p.version);
  assert.equal(l.packages[''].version, p.version);
  assert.equal(s.version, p.version);
  const entry = s.packages.find((x) => x.registryType === 'npm');
  assert.equal(entry.identifier, p.name);
  assert.equal(entry.version, p.version);
  assert.equal(runtime, p.version);
  assert.equal(pinned, `${p.name}@${p.version}`);
  assert.equal(pluginVersion, p.version);
  assert.equal(launcher.command, 'npx');
  assert.deepEqual(launcher.args, ['-y', pinned]);
}
const current = [pkg, lock, server, SERVER_VERSION, PINNED_NPM_PACKAGE, plugin.version, launch];
verify(...current);
const stale = '0.6.0';
const mutations = [
  (x) => { x[1].version = stale; },
  (x) => { x[1].packages[''].version = stale; },
  (x) => { x[2].version = stale; },
  (x) => { x[2].packages.find((p) => p.registryType === 'npm').version = stale; },
  (x) => { x[3] = stale; },
  (x) => { x[4] = `${pkg.name}@${stale}`; },
  (x) => { x[5] = stale; },
  (x) => { x[6].args[1] = `${pkg.name}@${stale}`; },
];
for (const alter of mutations) {
  const fixture = structuredClone(current);
  alter(fixture);
  assert.throws(() => verify(...fixture), assert.AssertionError);
}
console.log(JSON.stringify({ ok: true, version: pkg.version, staleMetadataCases: mutations.length }));
