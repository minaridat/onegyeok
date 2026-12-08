const path = require('node:path');
const { execFile } = require('node:child_process');

// Windows PowerShell is part of Windows 10/11. Use the fixed system executable and
// a constant command. Data travels only through the child's stdin/stdout pipes.
function transform(method, data) {
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) return Promise.reject(new Error('Cannot locate Windows PowerShell'));
  const executable = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$data = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::LocalMachine',
    '$out = [System.Security.Cryptography.ProtectedData]::' + method + '($data, $null, $scope)',
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('; ');
  return new Promise((resolve, reject) => {
    const child = execFile(executable, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(command, 'utf16le').toString('base64'),
    ], { windowsHide: true, timeout: 15000, maxBuffer: 24 * 1024 * 1024 }, (error, stdout) => {
      if (error || !stdout) {
        reject(new Error('Windows could not ' + method.toLowerCase() + ' the server list'));
      } else {
        resolve(Buffer.from(stdout.trim(), 'base64'));
      }
    });
    child.stdin.on('error', reject);
    child.stdin.end(data.toString('base64'));
  });
}

module.exports = {
  encrypt: (data) => transform('Protect', data),
  decrypt: (data) => transform('Unprotect', data),
};
