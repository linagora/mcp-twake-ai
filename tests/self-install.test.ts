import { lstat, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isNpxCache, removeShortcut, selfInstall, shortcutInPath, shortcutPath, writeShortcut } from '../src/self-install.js';
import { serverDir } from '../src/installer.js';
import { dependencyVersion, fakeNpm } from './helpers/fake-mcp.js';
import { tempDir, tempPaths } from './helpers/tmp.js';

describe('self-install', () => {
  it('recognizes the npx cache', () => {
    expect(isNpxCache('/home/j/.npm/_npx/4f1c2d/node_modules/mcp-twake-ai/build/bin.js')).toBe(true);
    expect(isNpxCache('C:\\Users\\j\\AppData\\Local\\npm-cache\\_npx\\4f1c\\node_modules\\mcp-twake-ai\\build\\bin.js')).toBe(true);
    expect(isNpxCache('/usr/lib/node_modules/mcp-twake-ai/build/bin.js')).toBe(false);
  });

  it('installs its own version into the private prefix, once', async () => {
    const { paths } = await tempPaths();
    const npm = fakeNpm(paths);
    const cli = await selfInstall(paths, '1.2.3', npm);
    expect(cli).toBe(join(serverDir(paths, 'mcp-twake-ai'), 'node_modules', 'mcp-twake-ai', 'build', 'bin.js'));
    expect(npm.calls[0]).toContain('mcp-twake-ai@1.2.3');
    expect(await selfInstall(paths, '1.2.3', npm)).toBe(cli);
    expect(npm.calls).toHaveLength(1);
  });

  it('installs a new version of itself into an empty folder, so that it gets the fixes its dependencies published since', async () => {
    const { paths } = await tempPaths();
    const npm = fakeNpm(paths);
    await selfInstall(paths, '0.5.1', npm);
    npm.publish('cross-spawn', '7.1.2');
    await selfInstall(paths, '0.6.0', npm);
    expect(await dependencyVersion(serverDir(paths, 'mcp-twake-ai'), 'cross-spawn')).toBe('7.1.2');
  });

  it('writes a shortcut that starts the installed command, and says whether it is in PATH', async () => {
    const home = await tempDir();
    const place = { platform: process.platform, env: { LOCALAPPDATA: join(home, 'AppData', 'Local'), PATH: '' }, home };
    const { path, inPath } = await writeShortcut(place, '/usr/bin/node', '/prefix/mcp-twake-ai/build/bin.js');
    expect(path).toBe(shortcutPath(place));
    expect(inPath).toBe(false);
    const text = await readFile(path, 'utf8');
    expect(text).toContain('"/usr/bin/node" "/prefix/mcp-twake-ai/build/bin.js"');
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o111).not.toBe(0);
    const again = await writeShortcut({ ...place, env: { ...place.env, PATH: ['/usr/bin', join(path, '..')].join(delimiter) } }, '/usr/bin/node', '/x.js');
    expect(again.inPath).toBe(true);
    await removeShortcut(place);
    await expect(stat(path)).rejects.toThrow();
  });
  it('on Windows, refuses a path cmd.exe would misread (accents, !) rather than write a broken shortcut', async () => {
    const place = { platform: 'win32' as const, env: { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }, home: 'C:\\Users\\x' };
    for (const cli of ['C:\\Users\\Frédéric\\bin.js', 'C:\\Users\\a!b\\bin.js']) {
      await expect(writeShortcut(place, 'C:\\node.exe', cli)).rejects.toMatchObject({ code: 'unsupported' });
    }
  });

  it('leaves alone a file it did not write, and does not remove it', async () => {
    const home = await tempDir();
    const place = { platform: process.platform, env: { LOCALAPPDATA: join(home, 'AppData', 'Local'), PATH: '' }, home };
    const path = shortcutPath(place);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, 'someone else');
    expect((await writeShortcut(place, '/usr/bin/node', '/x.js')).written).toBe(false);
    await removeShortcut(place);
    expect(await readFile(path, 'utf8')).toBe('someone else');
  });

  it.skipIf(process.platform === 'win32')('never writes through a link at the shortcut path (npm link, a global prefix in ~/.local)', async () => {
    const home = await tempDir();
    const place = { platform: process.platform, env: { PATH: '' }, home };
    const path = shortcutPath(place);
    const target = join(home, 'lib', 'bin.js');
    await mkdir(join(home, 'lib'), { recursive: true });
    await writeFile(target, '#!/usr/bin/env node\n');
    await mkdir(join(path, '..'), { recursive: true });
    await symlink(target, path);
    expect((await writeShortcut(place, '/usr/bin/node', '/x.js')).written).toBe(false);
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, 'utf8')).toBe('#!/usr/bin/env node\n');
  });
  it('finds the shortcut folder in a Windows PATH whatever its case', async () => {
    const place = { platform: 'win32' as const, env: { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local', PATH: 'C:\\Windows;C:\\USERS\\X\\APPDATA\\LOCAL\\TWAKE-AI\\BIN' }, home: 'C:\\Users\\x' };
    expect(shortcutInPath(place)).toBe(true);
  });
});
