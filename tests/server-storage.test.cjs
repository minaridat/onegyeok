const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createStore, wire } = require('../src/main/core/server-store');
const { normalizeState } = require('../src/main/core/server-state');
const backup = require('../src/main/core/server-backup');
const { createMacServerProtection } = require('../src/main/core/mac-server-protection');

function state(...names) {
  return {
    version: 1,
    servers: names.map((name) => ({
      id: name, name, group: '운영', protocol: 'ssh', host: name + '.test',
      port: 22, username: 'alice', password: 'must-not-be-stored',
    })),
    groupOrder: ['운영', '빈 그룹'],
    collapsed: ['운영'],
  };
}

function fixtureCodec(label) {
  return {
    encrypt: (data) => Buffer.concat([Buffer.from(label + ':'), data]),
    decrypt: (data) => {
      if (!data.toString().startsWith(label + ':')) throw new Error('Key unavailable');
      return data.subarray(label.length + 1);
    },
  };
}

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'onegyeok-servers-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('readable Windows legacy data migrates on load and survives loss of the old key', async (t) => {
  const directory = await fixture(t);
  const account = fixtureCodec('old-account');
  const machine = fixtureCodec('machine');
  const legacyPath = path.join(directory, 'servers.dat');
  const legacyBytes = account.encrypt(Buffer.from(JSON.stringify(state('운영 서버'))));
  await fs.writeFile(legacyPath, legacyBytes);

  const migrated = await createStore(directory, account, machine).load();
  assert.deepEqual(migrated.data, normalizeState(state('운영 서버')));
  assert.deepEqual(await fs.readFile(legacyPath), legacyBytes);

  const restarted = await createStore(directory, fixtureCodec('reset-account'), machine).load();
  assert.deepEqual(restarted.data, migrated.data);
  assert.equal(restarted.data.servers[0].password, undefined);
});

test('unreadable files block automatic saves and are kept when importing a backup', async (t) => {
  const directory = await fixture(t);
  const codec = fixtureCodec('account');
  const file = path.join(directory, 'servers.dat');
  await fs.writeFile(file, 'unreadable');
  const store = createStore(directory, codec);
  assert.deepEqual(await store.load(), { ok: false, error: 'unreadable', revision: 0 });
  assert.deepEqual(await store.save(state('would-overwrite'), 0), { ok: false, error: 'unreadable' });
  assert.equal(await fs.readFile(file, 'utf8'), 'unreadable');

  const restored = await store.restore(state('restored'), 0);
  assert.equal(restored.added, 1);
  const archived = (await fs.readdir(directory)).find((name) => name.startsWith('servers.dat.unreadable-'));
  assert.equal(await fs.readFile(path.join(directory, archived), 'utf8'), 'unreadable');
  assert.deepEqual((await createStore(directory, codec).load()).data, normalizeState(state('restored')));
});

test('legacy Windows temporary file can be recovered without replacing the damaged legacy file', async (t) => {
  const directory = await fixture(t);
  const codec = fixtureCodec('account');
  const file = path.join(directory, 'servers.dat');
  await fs.writeFile(file, 'damaged');
  await fs.writeFile(file + '.tmp', codec.encrypt(Buffer.from(JSON.stringify(state('staged')))));
  const result = await createStore(directory, codec, fixtureCodec('machine')).load();
  assert.equal(result.warning, 'recovered');
  assert.equal(result.data.servers[0].id, 'staged');
  assert.equal(await fs.readFile(file, 'utf8'), 'damaged');
});

test('corrupt primary is repaired from the last saved version and that version is preserved', async (t) => {
  const directory = await fixture(t);
  const codec = fixtureCodec('account');
  const store = createStore(directory, codec);
  assert.equal((await store.save(state('before'), 0)).ok, true);
  assert.equal((await store.save(state('after'), 1)).ok, true);
  const file = path.join(directory, 'servers.dat');
  const previous = await fs.readFile(file + '.bak');
  await fs.writeFile(file, 'corrupt');

  const recovered = await createStore(directory, codec).load();
  assert.equal(recovered.warning, 'recovered');
  assert.deepEqual(recovered.data, normalizeState(state('before')));
  assert.deepEqual(await fs.readFile(file), previous);
  assert.deepEqual(await fs.readFile(file + '.bak'), previous);
});

test('stale window cannot undo another save or an import, and import keeps matching records', async (t) => {
  const store = createStore(await fixture(t), fixtureCodec('account'));
  const original = state('existing');
  const [first, second] = await Promise.all([
    store.save(original, 0), store.save(state('stale'), 0),
  ]);
  assert.equal(first.ok, true);
  assert.deepEqual(second, { ok: false, error: 'changed' });

  const incoming = state('existing', 'added');
  incoming.servers[0].host = 'should-not-overwrite.test';
  incoming.groupOrder.push('빈 새 그룹');
  const result = await store.restore(incoming, first.revision);
  assert.deepEqual(result.data.servers.map((s) => s.host), ['existing.test', 'added.test']);
  assert.equal(result.added, 1);
  assert.equal(result.skipped, 1);
  assert.ok(result.data.groupOrder.includes('빈 새 그룹'));
  assert.deepEqual(await store.save(original, first.revision), { ok: false, error: 'changed' });
});

test('file dialog export and import protect list, exclude temporary sessions and preserve group metadata', async (t) => {
  const directory = await fixture(t);
  const filename = path.join(directory, 'portable.onegyeok-backup');
  const handlers = new Map();
  const codec = fixtureCodec('account');
  const origin = {
    getPath: () => directory,
  };
  const ctx = {
    app: origin,
    ipcMain: { handle: (channel, action) => handlers.set(channel, action) },
    safeStorage: { encryptString: (text) => codec.encrypt(Buffer.from(text)), decryptString: (data) => codec.decrypt(data).toString() },
    dialog: {
      showSaveDialog: async () => ({ filePath: filename }),
      showOpenDialog: async () => ({ filePaths: [filename] }),
    },
    windowForEvent: () => null,
  };
  wire(ctx);
  const invoke = (channel, ...args) => handlers.get('servers:' + channel)(null, ...args);
  const data = state('exported', 'quick');
  Object.assign(data.servers[1], { temp: true, group: '빠른 연결' });
  const pass = '목록을 위한 긴 문장 백업 비밀번호';
  assert.equal((await invoke('save', data, 0)).ok, true);
  assert.deepEqual(await invoke('export', pass, 1), { ok: true, count: 1 });
  const bytes = await fs.readFile(filename);
  assert.equal(bytes.includes('exported.test'), false);
  assert.equal(bytes.includes(pass), false);
  const portable = JSON.parse(await backup.decrypt(bytes, pass));
  assert.deepEqual(portable, normalizeState(state('exported')));

  const destination = await fixture(t);
  wire({ ...ctx, app: { getPath: () => destination } });
  assert.deepEqual(await invoke('import', 'incorrect', 0), { ok: false, error: 'backup-decryption-failed' });
  assert.deepEqual(await fs.readdir(destination), []);
  const damaged = Buffer.from(bytes);
  damaged[damaged.length - 1] ^= 1;
  await assert.rejects(backup.decrypt(damaged, pass), { code: 'backup-decryption-failed' });
  assert.equal((await invoke('import', pass, 0)).added, 1);
  assert.deepEqual((await invoke('load')).data, portable);
});

test('Mac legacy server list migrates, then opens after the original keychain is unavailable', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const directory = await fixture(t);
  const legacy = fixtureCodec('old-keychain');
  const first = state('운영 서버');
  const original = legacy.encrypt(Buffer.from(JSON.stringify(first)));
  const legacyPath = path.join(directory, 'servers.dat');
  await fs.writeFile(legacyPath, original);

  const store = createStore(directory, legacy, createMacServerProtection(directory));
  assert.deepEqual((await store.load()).data, normalizeState(first));
  assert.deepEqual(await fs.readFile(legacyPath), original);
  const currentFile = path.join(directory, 'servers-v2.dat');
  assert.equal((await fs.readFile(currentFile)).includes('운영 서버'), false);
  assert.equal((await fs.stat(path.join(directory, '.server-list-key'))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(directory, '.server-list-key', 'key'))).mode & 0o777, 0o600);

  const unavailable = { decrypt: () => { throw Error('Keychain has been reset'); } };
  const restarted = createStore(directory, unavailable, createMacServerProtection(directory));
  assert.deepEqual((await restarted.load()).data, normalizeState(first));
  assert.equal((await restarted.save(state('새 서버'), 0)).ok, true);
  const previous = await fs.readFile(currentFile + '.bak');
  await fs.unlink(currentFile);
  const recovered = await createStore(directory, unavailable, createMacServerProtection(directory)).load();
  assert.equal(recovered.warning, 'recovered');
  assert.deepEqual(recovered.data, normalizeState(first));
  assert.deepEqual(await fs.readFile(currentFile), previous);
});

test('missing Mac key preserves the encrypted list and portable import can recover separately', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const directory = await fixture(t);
  const keyFile = path.join(directory, '.server-list-key', 'key');
  const currentFile = path.join(directory, 'servers-v2.dat');
  const legacy = fixtureCodec('old-keychain');
  const original = createStore(directory, legacy, createMacServerProtection(directory));
  assert.equal((await original.save(state('old'), 0)).ok, true);
  const originalBytes = await fs.readFile(currentFile);
  await fs.unlink(keyFile);
  const restarted = createStore(directory, legacy, createMacServerProtection(directory));
  assert.deepEqual(await restarted.load(), { ok: false, error: 'unreadable', revision: 0 });
  assert.deepEqual(await restarted.save(state('would-overwrite'), 0), { ok: false, error: 'unreadable' });
  assert.deepEqual(await fs.readFile(currentFile), originalBytes);
  await assert.rejects(fs.stat(keyFile), { code: 'ENOENT' });

  assert.equal((await restarted.restore(state('from-portable-backup'), 0)).added, 1);
  const archived = (await fs.readdir(directory)).find((name) => name.startsWith('servers-v2.dat.unreadable-'));
  assert.deepEqual(await fs.readFile(path.join(directory, archived)), originalBytes);
  assert.deepEqual((await createStore(directory, legacy, createMacServerProtection(directory)).load()).data,
    normalizeState(state('from-portable-backup')));
});

test('Mac key with broad permissions or a symlink is rejected without replacement', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const directory = await fixture(t);
  const protection = createMacServerProtection(directory);
  const original = Buffer.from('server data');
  const encrypted = await protection.encrypt(original);
  const keyFile = path.join(directory, '.server-list-key', 'key');
  const bytes = await fs.readFile(keyFile);
  await fs.chmod(keyFile, 0o644);
  await assert.rejects(protection.decrypt(encrypted), /permissions/);
  await assert.rejects(protection.encrypt(original), /permissions/);
  await fs.chmod(keyFile, 0o600);
  await fs.rename(keyFile, keyFile + '.old');
  await fs.symlink(keyFile + '.old', keyFile);
  await assert.rejects(protection.decrypt(encrypted), { code: 'ELOOP' });
  assert.deepEqual(await fs.readFile(keyFile + '.old'), bytes);
});

test('Windows machine DPAPI encrypts and decrypts without Electron user storage', {
  skip: process.platform !== 'win32',
}, async () => {
  const protection = require('../src/main/core/windows-server-protection');
  const value = Buffer.from('한국어 Windows 서버 목록');
  const protectedBytes = await protection.encrypt(value);
  assert.equal(protectedBytes.includes(value), false);
  assert.deepEqual(await protection.decrypt(protectedBytes), value);
});
