const path = require('node:path');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { emptyState, normalizeState, registeredState, mergeStates } = require('./server-state');
const backup = require('./server-backup');

const MAX_DATA = 16 * 1024 * 1024;
const MAX_FILE = MAX_DATA + 64 * 1024;
const EXT = 'onegyeok-backup';

async function readLimited(file) {
  const handle = await fs.open(file, 'r');
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MAX_FILE) throw new Error('Invalid server list file size');
    const data = await handle.readFile();
    if (data.length > MAX_FILE) throw new Error('Invalid server list file size');
    return data;
  } finally {
    await handle.close();
  }
}

async function writeAtomic(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  const handle = await fs.open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, file);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

function encode(data) {
  const bytes = Buffer.from(JSON.stringify(data));
  if (bytes.length > MAX_DATA) throw new Error('Server list too large');
  return bytes;
}

async function findReadable(file, decrypt) {
  let primaryInvalid = false;
  let found = false;
  for (const candidate of [file, file + '.tmp', file + '.bak']) {
    let raw;
    try {
      raw = await readLimited(candidate);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
    }
    found = true;
    if (raw) {
      try {
        const data = normalizeState(JSON.parse(await decrypt(raw)));
        return { data, raw, recovered: candidate !== file, primaryInvalid, found };
      } catch {
        // A missing encryption key is different from a missing server list.
      }
    }
    if (candidate === file) primaryInvalid = true;
  }
  return { found, primaryInvalid };
}

function createStore(directory, legacy, currentProtection) {
  const legacyFile = path.join(directory, 'servers.dat');
  const file = currentProtection ? path.join(directory, 'servers-v2.dat') : legacyFile;
  const protection = currentProtection || legacy;
  let pending = Promise.resolve();
  let state;
  let revision = 0;
  let previousRaw;
  let primaryInvalid = false;
  let unreadable = false;
  let warning;

  function enqueue(task) {
    const result = pending.then(task);
    pending = result.catch(() => {});
    return result;
  }

  async function replace(raw) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (primaryInvalid) {
      // Keep the damaged file for a later recovery attempt, even after importing a backup.
      await fs.copyFile(file, file + '.unreadable-' + randomUUID(), constants.COPYFILE_EXCL);
      primaryInvalid = false;
    }
    await writeAtomic(file, raw);
  }

  async function initialize() {
    if (state !== undefined) return;
    state = emptyState();
    const stored = await findReadable(file, protection.decrypt);
    primaryInvalid = stored.primaryInvalid;
    if (stored.data) {
      state = stored.data;
      previousRaw = stored.raw;
      if (stored.recovered) {
        warning = 'recovered';
        await replace(stored.raw).catch(() => { warning = 'recovery-save-failed'; });
      }
      return;
    }
    if (currentProtection && !stored.found) {
      const original = await findReadable(legacyFile, legacy.decrypt);
      if (original.data) {
        state = original.data;
        warning = original.recovered ? 'recovered' : undefined;
        try {
          const raw = await protection.encrypt(encode(state));
          await replace(raw);
          previousRaw = raw;
        } catch {
          warning = 'migration-failed';
        }
        return;
      }
      unreadable = original.found;
    } else {
      unreadable = stored.found;
    }
  }

  function snapshot() {
    if (unreadable) return { ok: false, error: 'unreadable', revision };
    return { ok: true, data: state, revision, warning };
  }

  async function commit(data) {
    const raw = await protection.encrypt(encode(data));
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (previousRaw) await writeAtomic(file + '.bak', previousRaw);
    await replace(raw);
    previousRaw = raw;
    state = data;
    unreadable = false;
    warning = undefined;
    revision++;
  }

  return {
    load: () => enqueue(async () => {
      await initialize();
      return snapshot();
    }),
    save: (value, expected) => enqueue(async () => {
      await initialize();
      if (expected !== revision) return { ok: false, error: 'changed' };
      if (unreadable) return { ok: false, error: 'unreadable' };
      await commit(normalizeState(value));
      return { ok: true, revision };
    }),
    restore: (value, expected) => enqueue(async () => {
      await initialize();
      if (expected !== revision) return { ok: false, error: 'changed' };
      const restored = registeredState(normalizeState(value));
      if (!restored.servers.length) return { ok: false, error: 'empty-backup' };
      const { data, added, skipped } = mergeStates(state, restored);
      if (added) await commit(data);
      return { ...snapshot(), added, skipped };
    }),
    drain: () => pending,
  };
}

function wire(ctx) {
  const { ipcMain, app, safeStorage, dialog } = ctx;
  let store;
  function current() {
    if (!store) {
      const legacy = {
        encrypt: (bytes) => safeStorage.encryptString(bytes.toString('utf8')),
        decrypt: (bytes) => safeStorage.decryptString(bytes),
      };
      const directory = app.getPath('userData');
      let currentProtection;
      if (process.platform === 'win32') {
        currentProtection = require('./windows-server-protection');
      } else if (process.platform === 'darwin') {
        currentProtection = require('./mac-server-protection').createMacServerProtection(directory);
      }
      store = createStore(directory, legacy, currentProtection);
    }
    return store;
  }

  function handle(channel, action, fallback) {
    ipcMain.handle(channel, async (...args) => {
      try {
        return await action(...args);
      } catch (error) {
        console.error('[servers]', channel, error.code || fallback);
        return { ok: false, error: ['invalid-backup', 'backup-decryption-failed'].includes(error.code) ? error.code : fallback };
      }
    });
  }

  const filters = [{ name: '원격 서버 목록 백업', extensions: [EXT] }];
  handle('servers:load', () => current().load(), 'unreadable');
  handle('servers:save', (_event, data, revision) => current().save(data, revision), 'save-failed');

  handle('servers:export', async (event, password, expected) => {
    if (!backup.validPassword(password, 12)) return { ok: false, error: 'weak-password' };
    const saved = await current().load();
    if (!saved.ok) return saved;
    if (expected !== saved.revision) return { ok: false, error: 'changed' };
    const data = registeredState(saved.data);
    if (!data.servers.length) return { ok: false, error: 'empty-list' };
    const { canceled, filePath } = await dialog.showSaveDialog(ctx.windowForEvent(event), {
      title: '서버 목록 내보내기',
      defaultPath: 'onegyeok-servers-' + new Date().toISOString().slice(0, 10) + '.' + EXT,
      filters,
      properties: ['showOverwriteConfirmation'],
    });
    if (canceled) return { canceled: true };
    const target = filePath.toLowerCase().endsWith('.' + EXT) ? filePath : filePath + '.' + EXT;
    // The system may not append a custom extension. Do not replace a different
    // file than the one the user saw in the overwrite confirmation.
    if (target !== filePath) {
      const handle = await fs.open(target, 'wx', 0o600);
      await handle.close();
      try {
        await writeAtomic(target, await backup.encrypt(encode(data), password));
      } catch (error) {
        await fs.unlink(target).catch(() => {});
        throw error;
      }
    } else {
      await writeAtomic(target, await backup.encrypt(encode(data), password));
    }
    return { ok: true, count: data.servers.length };
  }, 'export-failed');

  handle('servers:import', async (event, password, expected) => {
    if (!backup.validPassword(password)) return { ok: false, error: 'invalid-backup' };
    const { canceled, filePaths } = await dialog.showOpenDialog(ctx.windowForEvent(event), {
      title: '서버 목록 가져오기', filters, properties: ['openFile'],
    });
    if (canceled) return { canceled: true };
    const data = await backup.decrypt(await readLimited(filePaths[0]), password);
    let parsed;
    try {
      parsed = normalizeState(JSON.parse(data));
    } catch {
      return { ok: false, error: 'invalid-backup' };
    }
    return current().restore(parsed, expected);
  }, 'import-failed');

  return { drain: () => store ? store.drain() : Promise.resolve() };
}

module.exports = { wire, createStore };
