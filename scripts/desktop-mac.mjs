// Relocatable Mac app. Its CLI includes the runtime, web UIs and agent integrations.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

if (process.platform !== 'darwin') throw new Error('The Mac launcher needs macOS. Use comms desktop for the browser version.');
const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
// Target the bundled runtime's minimum macOS version, independent of the build host.
const loadCommands = execFileSync('/usr/bin/otool', ['-l', resolve(root, 'release/comms')], { encoding: 'utf8' });
const minimum = loadCommands.match(/\bminos\s+([\d.]+)/)?.[1];
if (!minimum) throw new Error('Cannot determine the minimum macOS version of the runtime.');
const app = resolve(root, 'release/Comms.app');
const mac = app + '/Contents/MacOS';
const resources = app + '/Contents/Resources';
mkdirSync(mac, { recursive: true });
mkdirSync(resources, { recursive: true });
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
// Replace the executable by rename so a running launcher keeps its mapped binary.
const binary = resolve(root, 'release/Comms-' + process.pid);
run('xcrun', 'swiftc', '-target', arch + '-apple-macosx' + minimum, '-parse-as-library', '-module-cache-path', resolve(root, 'release/ModuleCache'), '-O', resolve(root, 'mac/Comms.swift'), '-o', binary);
renameSync(binary, mac + '/Comms');
const icons = mkdtempSync(resolve(root, 'release/.icons-'));
try {
  const set = resolve(icons, 'Comms.iconset');
  mkdirSync(set);
  run('xcrun', 'swift', '-module-cache-path', resolve(root, 'release/ModuleCache'), 'mac/Icon.swift', 'ui/mark.svg', set);
  run('/usr/bin/iconutil', '-c', 'icns', set, '-o', resources + '/Comms.icns');
} finally {
  rmSync(icons, { recursive: true, force: true });
}
run(process.execPath, resolve(root, 'scripts/preview.mjs'), resources + '/preview.html');
copyFileSync(resolve(root, 'LICENSE'), resources + '/LICENSE');
// Replace by rename so rebuilding never modifies an active service's executable.
const cli = resolve(root, 'release/comms-cli-' + process.pid);
copyFileSync(resolve(root, 'release/comms'), cli);
renameSync(cli, resources + '/comms');
rmSync(resources + '/launch.json', { force: true }); // Obsolete checkout paths from earlier launchers.
writeFileSync(app + '/Contents/Info.plist', `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Comms</string>
<key>CFBundleIconFile</key><string>Comms.icns</string>
<key>CFBundleIdentifier</key><string>dev.comms.localmanager</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleName</key><string>comms</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleVersion</key><string>${version}</string>
<key>LSMinimumSystemVersion</key><string>${minimum}</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>`);
run('codesign', '--force', '--sign', '-', app);
run('codesign', '--verify', '--strict', '--deep', app);
run(resources + '/comms', '--version');
const zip = resolve(root, 'release/Comms-mac-' + process.arch + '.zip');
run('ditto', '-c', '-k', '--keepParent', app, zip);
const checksum = createHash('sha256').update(readFileSync(zip)).digest('hex');
writeFileSync(zip + '.sha256', checksum + '  ' + basename(zip) + '\n');
console.log('Standalone Mac app built at ' + app);
