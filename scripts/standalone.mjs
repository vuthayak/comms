/** Package the native runtime, CLI, hook helpers and both frontends as one relocatable executable. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, 'package.json')));
const release = join(root, 'release');
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const target = process.platform + '-' + process.arch;
const filename = windows ? 'comms.exe' : 'comms';
const output = join(release, filename);
const toolchain = join(release, 'toolchain', 'node-v' + process.versions.node + '-' + target);
const localNode = windows ? join(toolchain, 'node.exe') : join(toolchain, 'bin/node');
const node = process.env.COMMS_BUILD_NODE ? resolve(process.env.COMMS_BUILD_NODE) : existsSync(localNode) ? localNode : process.execPath;
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
const stamp = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const info = JSON.parse(run(node, ['-p', 'JSON.stringify([process.version,process.platform,process.arch])']));
assert.equal(info[1] + '-' + info[2], target, 'Build on the target OS and architecture.');
if (!run(node, ['--help']).includes('--build-sea')) throw new Error('Set COMMS_BUILD_NODE to an official Node 26 binary with --build-sea.');
if (mac) {
  const dependencies = run('/usr/bin/otool', ['-L', node]).split('\n').slice(1);
  if (dependencies.some(line => !/^\s+\/(System\/Library|usr\/lib)\//.test(line))) {
    throw new Error('This Node depends on libraries outside macOS. Set COMMS_BUILD_NODE to an official Node binary. See docs/desktop.md.');
  }
}
if (process.platform === 'linux' && /\blibnode\.so/.test(run('ldd', [node]))) {
  throw new Error('This Node requires libnode. Select the official standalone Node runtime with COMMS_BUILD_NODE.');
}

function notices(metafile) {
  const runtime = [dirname(node), join(dirname(node), '..'), join(dirname(node), '../share/doc/node')];
  const license = runtime.map(dir => join(dir, 'LICENSE')).find(path => existsSync(path));
  const parts = [readFileSync(join(root, 'dist/ui/licenses.txt'), 'utf8')];
  if (license) parts.push('Node.js ' + info[0] + '\n' + readFileSync(license, 'utf8'));
  else throw new Error('The build needs the Node LICENSE from its distribution next to the binary or in its parent folder.');
  const packages = new Set();
  for (const file of Object.keys(metafile.inputs)) {
    const match = file.replaceAll('\\', '/').match(/^(.*?node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match) packages.add(match[1]);
  }
  for (const dir of [...packages].sort()) {
    const file = readdirSync(dir).find(f => /^licen[cs]e(\..*)?$/i.test(f));
    if (!file) throw new Error('No license found for ' + dir);
    parts.push(dir.slice(dir.lastIndexOf('node_modules/') + 13) + '\n' + readFileSync(join(dir, file), 'utf8'));
  }
  return parts.join('\n\n');
}

mkdirSync(release, { recursive: true });
const stage = mkdtempSync(join(release, '.standalone-'));
try {
  const main = join(stage, 'entry.mjs');
  const result = await build({
    absWorkingDir: root, entryPoints: ['dist/cli/main.js'], outfile: main,
    bundle: true, platform: 'node', format: 'esm', target: 'node26', metafile: true,
    minifySyntax: true, minifyWhitespace: true, legalComments: 'inline',
    // Allow CommonJS dependencies to load built-ins, never optional modules
    // from node_modules near a relocated binary or through NODE_PATH.
    banner: { js: `import {createRequire as makeRequire, isBuiltin as builtin} from 'node:module';
      const loadBuiltin = makeRequire(import.meta.url);
      function require(id) {
        if (!builtin(id)) throw Object.assign(new Error('Module not embedded'), {code: 'MODULE_NOT_FOUND'});
        return loadBuiltin(id);
      }` },
    plugins: [{
      name: 'prebuilt-ui',
      setup(ctx) {
        ctx.onLoad({ filter: /dashboard-build\.js$/ }, () => ({
          contents: 'export function buildDashboard(){throw Error("Expected embedded UI assets")}',
        }));
      },
    }],
  });
  const assets = {};
  for (const name of ['desktop.html', 'desktop.css', 'desktop.js', 'index.html', 'dashboard.js', 'dashboard.css', 'dm-sans.woff2', 'mark.svg']) {
    assets[name] = join(root, 'dist/ui', name);
  }
  assets.version = join(stage, 'version');
  writeFileSync(assets.version, version);
  assets['licenses.txt'] = join(stage, 'licenses.txt');
  writeFileSync(assets['licenses.txt'], notices(result.metafile));
  const config = join(stage, 'config.json');
  const binary = join(stage, filename);
  // Node embeds the entry point name in the executable. Keep the builder's
  // home directory and the random staging path out of distributed binaries.
  writeFileSync(config, JSON.stringify({ main: basename(main), mainFormat: 'module', output: binary, assets,
    execArgvExtension: 'none', useCodeCache: false, disableExperimentalSEAWarning: true }));
  execFileSync(node, ['--build-sea=' + config], { cwd: stage, stdio: 'inherit' });
  chmodSync(binary, 0o755);
  if (mac) {
    run('/usr/bin/codesign', ['--force', '--sign', '-', binary]);
    run('/usr/bin/codesign', ['--verify', '--strict', binary]);
  }
  assert.equal(run(binary, ['--version']), version);
  renameSync(binary, output);
  writeFileSync(output + '.sha256', stamp(output) + '  ' + filename + '\n');
  console.log('Built ' + output + ' for ' + target + ' with Node ' + info[0]);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
