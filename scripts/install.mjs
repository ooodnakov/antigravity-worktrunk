#!/usr/bin/env node
/**
 * Installs or updates this plugin in ~/.gemini/config/plugins/worktrunk.
 *
 * Uses an in-place file copy by default so updates work reliably on Windows
 * (where Antigravity skips symlinks/junctions and may hold the sidecar CWD open).
 * Pass `--symlink` on macOS/Linux for a symlinked dev install.
 */

import { cpSync, existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS_DIR = join(homedir(), '.gemini', 'config', 'plugins');
const TARGET = join(PLUGINS_DIR, 'worktrunk');
const SYMLINK_MODE = process.argv.includes('--symlink');

const EXCLUDE_NAMES = new Set(['.git', '.data', 'node_modules']);

if (resolve(REPO_ROOT) === resolve(TARGET)) {
  console.log(`Plugin is already installed directly at ${TARGET}`);
  process.exit(0);
}

mkdirSync(PLUGINS_DIR, { recursive: true });

if (SYMLINK_MODE) {
  if (process.platform === 'win32') {
    console.warn('Warning: Antigravity on Windows skips junctions/symlinks during plugin discovery. Copy mode is recommended.');
  }
  if (existsSync(TARGET)) rmSync(TARGET, { recursive: true, force: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(REPO_ROOT, TARGET, linkType);
  console.log(`Linked (${linkType}) ${TARGET} -> ${REPO_ROOT}`);
} else {
  try {
    if (lstatSync(TARGET).isSymbolicLink()) {
      rmSync(TARGET, { recursive: true, force: true });
    }
  } catch {
    // target does not exist yet
  }

  mkdirSync(TARGET, { recursive: true });
  cpSync(REPO_ROOT, TARGET, {
    recursive: true,
    force: true,
    filter: (src) => !EXCLUDE_NAMES.has(basename(src)),
  });
  console.log(`Installed plugin to ${TARGET}`);
}

console.log('Open Customizations in Antigravity to verify or toggle "Worktrunk".');
