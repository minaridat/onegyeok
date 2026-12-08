const { createCipheriv, createDecipheriv, randomBytes, scrypt } = require('node:crypto');
const { promisify } = require('node:util');

const deriveKey = promisify(scrypt);
const MAGIC = Buffer.from('ONEGYEOK-SERVERS/1\n');
const SALT = 16;
const IV = 12;
const TAG = 16;
const OPTIONS = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

function validPassword(value, min = 1) {
  return typeof value === 'string' && value.trim().length >= min && Buffer.byteLength(value) <= 1024;
}

async function encrypt(data, password) {
  const salt = randomBytes(SALT);
  const iv = randomBytes(IV);
  const key = await deriveKey(password, salt, 32, OPTIONS);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(MAGIC);
    const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), ciphertext]);
  } finally {
    key.fill(0);
  }
}

async function decrypt(file, password) {
  const saltOffset = MAGIC.length;
  const ivOffset = saltOffset + SALT;
  const tagOffset = ivOffset + IV;
  const dataOffset = tagOffset + TAG;
  if (file.length <= dataOffset || !file.subarray(0, saltOffset).equals(MAGIC)) {
    throw Object.assign(new Error('Invalid server backup format'), { code: 'invalid-backup' });
  }
  const key = await deriveKey(password, file.subarray(saltOffset, ivOffset), 32, OPTIONS);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, file.subarray(ivOffset, tagOffset));
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(file.subarray(tagOffset, dataOffset));
    return Buffer.concat([decipher.update(file.subarray(dataOffset)), decipher.final()]);
  } catch {
    throw Object.assign(new Error('Cannot decrypt server backup'), { code: 'backup-decryption-failed' });
  } finally {
    key.fill(0);
  }
}

module.exports = { encrypt, decrypt, validPassword };
