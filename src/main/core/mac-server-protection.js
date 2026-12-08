const path = require('node:path');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createCipheriv, createDecipheriv, randomBytes, randomUUID } = require('node:crypto');

const MAGIC = Buffer.from('ONEGYEOK-MAC-SERVERS/1\n');
const KEY_LENGTH = 32;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

// A login password reset can replace the macOS login keychain. Keep this key
// in a separate, owner-only directory inside the existing app profile.
function createMacServerProtection(profile) {
  const directory = path.join(profile, '.server-list-key');
  const file = path.join(directory, 'key');
  const uid = process.getuid();

  async function checkDirectory() {
    const stats = await fs.lstat(directory);
    if (!stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o077) !== 0) {
      throw new Error('Server key directory must be private to the current user');
    }
  }

  async function readKey() {
    await checkDirectory();
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.uid !== uid || stats.size !== KEY_LENGTH || (stats.mode & 0o077) !== 0) {
        throw new Error('Server key has invalid contents or permissions');
      }
      const key = Buffer.alloc(KEY_LENGTH + 1);
      const { bytesRead } = await handle.read(key, 0, key.length, 0);
      if (bytesRead !== KEY_LENGTH) {
        key.fill(0);
        throw new Error('Server key has invalid size');
      }
      return key.subarray(0, KEY_LENGTH);
    } finally {
      await handle.close();
    }
  }

  async function getKey(create) {
    try {
      return await readKey();
    } catch (error) {
      if (!create || error.code !== 'ENOENT') throw error;
    }

    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await checkDirectory();
    const tmp = file + '.' + randomUUID() + '.tmp';
    const candidate = randomBytes(KEY_LENGTH);
    try {
      const handle = await fs.open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(candidate);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Publish a complete key without replacing one supplied by another process.
      await fs.link(tmp, file).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
    } finally {
      candidate.fill(0);
      await fs.unlink(tmp).catch(() => {});
    }
    return readKey();
  }

  return {
    async encrypt(data) {
      const key = await getKey(true);
      try {
        const nonce = randomBytes(NONCE_LENGTH);
        const cipher = createCipheriv('aes-256-gcm', key, nonce);
        cipher.setAAD(MAGIC);
        const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
        return Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), ciphertext]);
      } finally {
        key.fill(0);
      }
    },

    async decrypt(data) {
      const nonceOffset = MAGIC.length;
      const tagOffset = nonceOffset + NONCE_LENGTH;
      const ciphertextOffset = tagOffset + TAG_LENGTH;
      if (data.length <= ciphertextOffset || !data.subarray(0, nonceOffset).equals(MAGIC)) {
        throw new Error('Invalid macOS server list format');
      }
      const key = await getKey(false);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(nonceOffset, tagOffset));
        decipher.setAAD(MAGIC);
        decipher.setAuthTag(data.subarray(tagOffset, ciphertextOffset));
        return Buffer.concat([decipher.update(data.subarray(ciphertextOffset)), decipher.final()]);
      } finally {
        key.fill(0);
      }
    },
  };
}

module.exports = { createMacServerProtection };
