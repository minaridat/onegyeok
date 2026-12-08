const PROTOCOLS = new Set(['ssh', 'sql', 'rdp', 'vnc', 'sftp', 'web', 'local']);
const AUTH_METHODS = new Set(['password', 'publickey']);
const TEXT_FIELDS = ['username', 'keyFilePath', 'jump', 'sqlEngine', 'database', 'fileProtocol', 'rdpDrivePath'];

function emptyState() {
  return { version: 1, servers: [], groupOrder: [], collapsed: [] };
}

function uniqueNames(value) {
  return Array.isArray(value) ? [...new Set(value.filter((name) => typeof name === 'string' && name))] : [];
}

// Select connection metadata explicitly. Session state, passwords, key contents,
// passphrases and all other properties are excluded from both storage and export.
function normalizeState(data) {
  if (!data || data.version !== 1 || !Array.isArray(data.servers)) throw new Error('Invalid server list');
  const ids = new Set();
  const groupOrder = new Set(uniqueNames(data.groupOrder));
  const servers = data.servers.map((value) => {
    if (!value || !PROTOCOLS.has(value.protocol)) throw new Error('Invalid server protocol');
    const { id, name, group, protocol, host, port } = value;
    if ([id, name, group, host].some((text) => typeof text !== 'string' || !text.trim()) || ids.has(id)) {
      throw new Error('Invalid server record');
    }
    ids.add(id);
    groupOrder.add(group);
    const record = {
      id, name, group, protocol, host, port: Number.isSafeInteger(port) ? port : null,
      authMethod: AUTH_METHODS.has(value.authMethod) ? value.authMethod : 'password',
    };
    for (const field of TEXT_FIELDS) {
      if (typeof value[field] === 'string' || value[field] === null) record[field] = value[field];
    }
    if (typeof value.rdpClipboard === 'boolean') record.rdpClipboard = value.rdpClipboard;
    if (value.temp === true) record.temp = true;
    if (Number.isFinite(value.qcAt)) record.qcAt = value.qcAt;
    return record;
  });
  return { version: 1, servers, groupOrder: [...groupOrder], collapsed: uniqueNames(data.collapsed) };
}

function registeredState(data) {
  return normalizeState({
    ...data,
    servers: data.servers.filter((server) => !server.temp),
    groupOrder: data.groupOrder.filter((group) => group !== '빠른 연결'),
    collapsed: data.collapsed.filter((group) => group !== '빠른 연결'),
  });
}

function mergeStates(current, restored) {
  const ids = new Set(current.servers.map((server) => server.id));
  const added = restored.servers.filter((server) => !ids.has(server.id));
  const groups = new Set(current.groupOrder);
  return {
    data: normalizeState({
      version: 1,
      servers: [...current.servers, ...added],
      groupOrder: [...current.groupOrder, ...restored.groupOrder],
      collapsed: [...current.collapsed, ...restored.collapsed.filter((group) => !groups.has(group))],
    }),
    added: added.length,
    skipped: restored.servers.length - added.length,
  };
}

module.exports = { emptyState, normalizeState, registeredState, mergeStates };
