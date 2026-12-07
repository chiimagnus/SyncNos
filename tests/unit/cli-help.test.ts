import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../cli/syncnos.mjs';

const leaves = [
  'install',
  'uninstall',
  'instances',
  'status',
  'revision',
  'list',
  'get',
  'search',
  'stats',
  'conversation update-url',
  'conversation merge',
  'conversation delete',
  'conversation backfill-images',
  'capture',
  'comments list',
  'comments add',
  'comments reply',
  'comments delete',
  'mention search',
  'mention build',
  'open',
  'link',
  'capabilities',
  'notion auth status',
  'notion auth start',
  'notion auth disconnect',
  'notion pages list',
  'notion config get',
  'notion config set',
  'notion config reset-database',
  'feishu auth status',
  'feishu auth start',
  'feishu auth disconnect',
  'feishu config get',
  'feishu config set',
  'obsidian config get',
  'obsidian config set',
  'obsidian test',
  'github auth status',
  'github auth start',
  'github auth poll',
  'github auth cancel',
  'github auth disconnect',
  'github repos list',
  'github config get',
  'github config set',
  'github test',
  'github init',
  'siyuan config get',
  'siyuan config set',
  'siyuan notebooks list',
  'siyuan docs search',
  'siyuan test',
  'sync',
  'sync status',
  'settings schema',
  'settings get',
  'settings set',
  'export markdown',
  'export json',
  'backup export',
  'backup import',
  'doctor',
];
const paths = [
  ...new Set(
    leaves.flatMap((leaf) => {
      const words = leaf.split(' ');
      return words.map((_, i) => words.slice(0, i + 1).join(' '));
    }),
  ),
];

async function capture(args: string[], root: string, platform = process.platform) {
  let stdout = '';
  let stderr = '';
  const exit = await runCli(args, {
    homeDir: root,
    runtimeRoot: join(root, 'runtime'),
    platform,
    stdout: {
      write: (value: string) => {
        stdout += value;
        return true;
      },
    },
    stderr: {
      write: (value: string) => {
        stderr += value;
        return true;
      },
    },
    registryRunner: () => {
      throw new Error('Help must not access registration');
    },
    browserPathExists: () => {
      throw new Error('Help must not inspect browsers');
    },
  });
  return { exit, stdout, stderr };
}

describe('versioned command help', () => {
  it('discovers every declared group and leaf without creating user or runtime state on any supported platform', async () => {
    const root = await mkdtemp(join(tmpdir(), 'syncnos-help-'));
    try {
      for (const platform of ['darwin', 'linux', 'win32'] as NodeJS.Platform[]) {
        const top = await capture(['--help'], root, platform);
        expect(top.exit).toBe(0);
        for (const alias of [[], ['-h'], ['help']]) expect(await capture(alias, root, platform)).toEqual(top);
        for (const path of paths) {
          const words = path.split(' ');
          const help = await capture([...words, '--help'], root, platform);
          expect(help.exit, path).toBe(0);
          expect(help.stderr).toBe('');
          expect(help.stdout).toContain('Usage: syncnos ' + path);
          expect(help.stdout).toContain('-h, --help');
          expect(await capture([...words, '-h'], root, platform)).toEqual(help);
          expect(await capture(['help', ...words], root, platform)).toEqual(help);
          const parent = await capture([...words.slice(0, -1), '--help'], root, platform);
          expect(
            parent.stdout.split('\n').some((line) => line.trim().split(/\s+/)[0] === words.at(-1)),
            path,
          ).toBe(true);
        }
      }
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('rejects mixed help and actions or unknown paths without dispatch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'syncnos-help-invalid-'));
    try {
      for (const args of [
        ['unknown', '--help'],
        ['help', 'unknown'],
        ['help', 'sync status'],
        ['help', 'notion', 'auth', 'unknown'],
        ['capture', '--url', 'https://example.com', '--help'],
        ['backup', 'import', '/unused', '-h'],
        ['--help', 'install'],
        ['install', '--help', '--help'],
        ['--version', '--help'],
        ['comments', 'add', '1', '--text', '--help'],
        ['status', '--limit', '1'],
      ]) {
        const result = await capture(args, root);
        expect(result.exit, args.join(' ')).toBe(2);
        expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'usage_error' } });
        expect(result.stderr).toBe('');
      }
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('exposes real executable version and command-specific help', () => {
    const cli = new URL('../../cli/syncnos.mjs', import.meta.url);
    const run = (args: string[]) =>
      spawnSync(process.execPath, [decodeURIComponent(cli.pathname), ...args], { encoding: 'utf8' });
    expect(run(['--version']).stdout.trim()).toBe('0.0.0-dev');
    expect(run(['record', '--help']).status).toBe(2);
    expect(run(['sync', '--help']).stdout).toContain('sync_wait_timeout');
    expect(run(['capture', '--help']).stdout).toContain('subtitleStatus');
    expect(run(['doctor', '--help']).stdout).toContain('installationHealthy');
  });
});
