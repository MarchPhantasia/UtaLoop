import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync,
  lstatSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { arch, homedir, platform, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const macos = dirname(fileURLToPath(import.meta.url));
const root = dirname(macos);
const lock = JSON.parse(readFileSync(join(macos, 'runtime-lock.json'), 'utf8'));
const { values } = parseArgs({ options: {
  help: { type: 'boolean' },
  version: { type: 'string', default: readFileSync(join(macos, 'version.txt'), 'utf8').trim() },
  identity: { type: 'string' },
  'notary-profile': { type: 'string' },
} });

if (values.help) {
  console.log('node macos/build.mjs [--version 0.1.0] [--identity "Developer ID Application: …"] [--notary-profile PROFILE]');
  process.exit(0);
}
if (platform() !== 'darwin' || !['arm64', 'x64'].includes(arch())) {
  throw Error('请在 macOS 上用本机架构的 Node.js 运行此构建脚本。Apple Silicon 请使用 arm64 Node.js。');
}
if (!/^\d{1,3}\.\d{1,2}\.\d{1,2}$/.test(values.version)) throw Error('版本号须包含三段数字。');
const release = Boolean(values['notary-profile']);
if (release && !values.identity?.startsWith('Developer ID Application: ')) {
  throw Error('发行构建需要 Developer ID Application 签名身份和 notarytool 钥匙串配置。');
}

function run(binary, args, { cwd = root, capture = false, env = process.env } = {}) {
  const result = spawnSync(binary, args, { cwd, env, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    throw Error(`${binary} 执行失败（${result.status ?? result.signal}）`);
  }
  return result.stdout?.trim();
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const output = join(root, 'dist', 'macos');
const cache = join(homedir(), 'Library', 'Caches', 'UtaLoopBuild');
async function download(spec) {
  const leaf = decodeURIComponent(new URL(spec.url).pathname.split('/').at(-1));
  const file = join(cache, leaf);
  if (existsSync(file) && await sha256(file) === spec.sha256) return file;
  const temp = mkdtempSync(join(cache, 'download-'));
  try {
    const partial = join(temp, leaf);
    run('/usr/bin/curl', ['--fail', '--silent', '--show-error', '--location', '--retry', '2', '--connect-timeout', '20',
      '--max-time', '300', '--output', partial, spec.url]);
    if (await sha256(partial) !== spec.sha256) throw Error(leaf + ' 的 SHA-256 校验失败。');
    renameSync(partial, file);
    return file;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function sign(path, identity, options = []) {
  run('/usr/bin/codesign', ['--force', '--sign', identity, ...options, path]);
}

function bundleIcon(assets, temporary) {
  const iconset = join(temporary, 'UtaLoop.iconset');
  mkdirSync(iconset);
  const source = join(root, 'ios', 'App', 'App', 'Assets.xcassets', 'AppIcon.appiconset', 'AppIcon-512@2x.png');
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale);
      const file = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
      run('/usr/bin/sips', ['-z', pixels, pixels, source, '--out', join(iconset, file)], { capture: true });
    }
  }
  run('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', join(assets, 'UtaLoop.icns')]);
}

async function build(app, temporary) {
  const architecture = arch() === 'x64' ? 'x86_64' : 'arm64';
  const assets = join(app, 'Contents', 'Resources');
  const helpers = join(app, 'Contents', 'Helpers');
  const frameworks = join(app, 'Contents', 'Frameworks');
  const executable = join(app, 'Contents', 'MacOS', 'UtaLoop');
  const licenses = join(assets, 'licenses');
  const runtime = join(assets, 'runtime');
  const music = join(assets, 'services', 'netease');
  mkdirSync(helpers, { recursive: true });
  for (const dir of [frameworks, licenses, runtime, music, dirname(executable), join(assets, 'web')]) {
    mkdirSync(dir, { recursive: true });
  }

  // Copy an allowlist so user data and developer overrides cannot enter the app.
  for (const name of ['assets', 'css', 'icons', 'js', 'index.html', 'music.html', 'player.html', 'favicon.ico', 'manifest.webmanifest']) {
    cpSync(join(root, 'web', name), join(assets, 'web', name), { recursive: true });
  }
  cpSync(join(root, 'pipeline'), join(assets, 'pipeline'), { recursive: true,
    filter: path => {
      const item = lstatSync(path);
      return item.isDirectory() ? basename(path) !== '__pycache__' : item.isFile() && path.endsWith('.py');
    } });
  for (const name of ['server.cjs', 'session-store.cjs', 'provider-cookies.cjs', 'audio-cache.cjs', 'package.json', 'package-lock.json']) {
    copyFileSync(join(root, 'services', 'netease', name), join(music, name));
  }
  copyFileSync(join(macos, 'serve_desktop.py'), join(assets, 'serve_desktop.py'));
  copyFileSync(join(root, 'LICENSE'), join(licenses, 'UtaLoop.txt'));

  const tools = lock[arch()];
  const nodePackage = join(temporary, 'node');
  mkdirSync(nodePackage);
  run('/usr/bin/tar', ['-xf', await download(tools.node), '--strip-components=1', '-C', nodePackage]);
  const node = join(helpers, 'node');
  copyFileSync(join(nodePackage, 'bin', 'node'), node);
  copyFileSync(join(nodePackage, 'LICENSE'), join(licenses, 'Node.js.txt'));
  const nodeEnv = { ...process.env };
  delete nodeEnv.NODE_OPTIONS;
  delete nodeEnv.NODE_PATH;
  run(node, [join(nodePackage, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: music, env: nodeEnv });
  // The music service imports modules directly, so their CLI links can be omitted.
  rmSync(join(music, 'node_modules', '.bin'), { recursive: true, force: true });

  run('/usr/bin/tar', ['-xf', await download(tools.python), '-C', temporary]);
  const pythonPackage = join(temporary, 'python');
  const pythonHome = join(runtime, 'python');
  const pythonLib = join(pythonHome, 'lib', 'python3.12');
  const site = join(pythonLib, 'site-packages');
  const python = join(helpers, 'python3.12');
  const outOfRuntime = new Set(['site-packages', '__pycache__', 'test', 'tkinter', 'idlelib', 'ensurepip', 'turtledemo']);
  cpSync(join(pythonPackage, 'lib', 'python3.12'), pythonLib, { recursive: true,
    filter: path => !outOfRuntime.has(basename(path))
      && !['_tkinter.', 'config-3.12-'].some(prefix => basename(path).startsWith(prefix)) });
  copyFileSync(join(pythonPackage, 'bin', 'python3.12'), python);
  const libPython = join(frameworks, 'libpython3.12.dylib');
  copyFileSync(join(pythonPackage, 'lib', 'libpython3.12.dylib'), libPython);
  run('/usr/bin/xcrun', ['install_name_tool', '-rpath', '@executable_path/../lib', '@executable_path/../Frameworks', python]);
  copyFileSync(join(pythonLib, 'LICENSE.txt'), join(licenses, 'Python.txt'));
  copyFileSync(await download(lock.pythonBuildLicense), join(licenses, 'Python-build-standalone.txt'));

  mkdirSync(site);
  run('/usr/bin/ditto', ['-x', '-k', await download(tools.fugashi), site]);
  run('/usr/bin/ditto', ['-x', '-k', await download(lock.certifi), site]);
  const dictArchive = await download(lock.dictionary);
  run('/usr/bin/tar', ['-xf', dictArchive, '-C', temporary]);
  const dict = join(temporary, 'unidic-lite-1.0.8');
  cpSync(join(dict, 'unidic_lite'), join(site, 'unidic_lite'), { recursive: true });
  for (const [from, name] of [['LICENSE', 'UniDic-Lite.txt'], ['LICENSE.unidic', 'UniDic.txt']]) {
    copyFileSync(join(dict, from), join(licenses, name));
  }

  const fuga = join(site, 'fugashi');
  const mecab = join(frameworks, 'libmecab.2.dylib');
  renameSync(join(fuga, '.dylibs', 'libmecab.2.dylib'), mecab);
  run('/usr/bin/xcrun', ['install_name_tool', '-id', '@rpath/libmecab.2.dylib', mecab]);
  const fugashi = join(fuga, 'fugashi.cpython-312-darwin.so');
  run('/usr/bin/xcrun', ['install_name_tool', '-change', '@loader_path/.dylibs/libmecab.2.dylib',
    '@rpath/libmecab.2.dylib', fugashi]);
  const dynamicModules = join(pythonLib, 'lib-dynload');
  const modules = [fugashi, ...readdirSync(dynamicModules)
    .filter(name => name.endsWith('.so')).map(name => join(dynamicModules, name))];
  // Native modules stay signed and Python finds their original in-package paths.
  const libraries = [libPython, mecab];
  for (const module of modules) {
    const native = join(frameworks, basename(module));
    renameSync(module, native);
    symlinkSync(relative(dirname(module), native), module);
    libraries.push(native);
  }

  const plist = join(app, 'Contents', 'Info.plist');
  copyFileSync(join(macos, 'Info.plist'), plist);
  const [major, minor, patch] = values.version.split('.').map(Number);
  const buildNumber = [major + 1, minor, patch].join('.');
  for (const [key, value] of [['CFBundleShortVersionString', values.version], ['CFBundleVersion', buildNumber]]) {
    run('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, plist]);
  }
  bundleIcon(assets, temporary);
  run('/usr/bin/xcrun', ['--sdk', 'macosx', 'swiftc', '-swift-version', '5', '-O', '-parse-as-library',
    '-target', architecture + '-apple-macos14.0', '-framework', 'AppKit', '-framework', 'WebKit', '-framework', 'Security',
    join(macos, 'App.swift'), join(macos, 'DesktopServices.swift'), join(macos, 'DesktopUpdates.swift'), '-o', executable]);

  const identity = values.identity || '-';
  const signing = values.identity ? ['--options', 'runtime', '--timestamp'] : [];
  for (const file of libraries) sign(file, identity, signing);
  sign(python, identity, signing);
  const nodeSigning = [...signing];
  if (values.identity) {
    const jit = join(temporary, 'node-entitlements.plist');
    const permissions = ['com.apple.security.cs.allow-jit'];
    if (architecture === 'x86_64') permissions.push('com.apple.security.cs.allow-unsigned-executable-memory');
    const entries = permissions.map(key => '<key>' + key + '</key><true/>').join('');
    writeFileSync(jit, '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' + entries + '</dict></plist>\n');
    nodeSigning.push('--entitlements', jit);
  }
  sign(node, identity, nodeSigning);
  sign(app, identity, signing);
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);

  for (const binary of [executable, node, python, ...libraries]) {
    const slices = run('/usr/bin/xcrun', ['lipo', '-archs', binary], { capture: true }).split(/\s+/);
    if (!slices.includes(architecture)) throw Error('架构不匹配：' + basename(binary));
    const links = run('/usr/bin/otool', ['-arch', architecture, '-L', binary], { capture: true }).split('\n').slice(1);
    for (const link of links) {
      if (!/^(?:@(?:rpath|loader_path|executable_path)\/|\/(?:System\/Library|usr\/lib)\/)/.test(link.trim())) {
        throw Error('动态库依赖无法随应用移动：' + link.trim());
      }
    }
  }
  run(python, ['-B', '-s', '-c', 'from pathlib import Path; import ssl, certifi; from unidic_lite import DICDIR; '
    + 'from pipeline.tokenizer import JapaneseTokenizer; assert Path(certifi.where()).is_file(); '
    + 'assert JapaneseTokenizer(DICDIR).tokenize(chr(27468) + chr(12358))'], {
    cwd: assets, env: { PATH: '/usr/bin:/bin', PYTHONHOME: pythonHome },
  });
  run(node, ['--no-global-search-paths', '-e', 'require("@neteasecloudmusicapienhanced/api")'], { cwd: music, env: nodeEnv });
}

run('/usr/bin/xcrun', ['--find', 'swiftc'], { capture: true });
mkdirSync(output, { recursive: true });
mkdirSync(cache, { recursive: true });
const label = arch() === 'x64' ? 'x86_64' : 'arm64';
const destination = join(output, label);
const work = mkdtempSync(join(tmpdir(), 'utaloop-macos-'));
const staged = mkdtempSync(join(output, '.build-'));
try {
  const app = join(staged, 'UtaLoop.app');
  await build(app, work);
  if (release) {
    const stem = `UtaLoop-${values.version}-macos-${label}`;
    const dmg = join(staged, stem + '.dmg');
    const imageRoot = join(work, 'dmg');
    mkdirSync(imageRoot);
    run('/usr/bin/ditto', [app, join(imageRoot, 'UtaLoop.app')]);
    symlinkSync('/Applications', join(imageRoot, 'Applications'));
    run('/usr/bin/hdiutil', ['create', '-volname', 'UtaLoop', '-format', 'UDZO', '-srcfolder', imageRoot, dmg]);
    sign(dmg, values.identity, ['--timestamp']);
    run('/usr/bin/xcrun', ['notarytool', 'submit', dmg, '--keychain-profile', values['notary-profile'], '--wait']);
    run('/usr/bin/xcrun', ['stapler', 'staple', dmg]);
    run('/usr/bin/xcrun', ['stapler', 'validate', dmg]);
    writeFileSync(dmg + '.sha256', `${await sha256(dmg)}  ${basename(dmg)}\n`);
  }
  mkdirSync(destination, { recursive: true });
  const result = join(destination, 'UtaLoop.app');
  const previous = join(staged, 'previous.app');
  if (existsSync(result)) renameSync(result, previous);
  try { renameSync(app, result); }
  catch (error) {
    if (existsSync(previous)) renameSync(previous, result);
    throw error;
  }
  if (release) {
    const stem = `UtaLoop-${values.version}-macos-${label}.dmg`;
    for (const name of [stem, stem + '.sha256']) renameSync(join(staged, name), join(destination, name));
  }
  console.log(result);
} finally {
  rmSync(staged, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
}
