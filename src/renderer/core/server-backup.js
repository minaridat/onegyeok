var serverImportButton = document.getElementById('serverImportBtn');
var serverExportButton = document.getElementById('serverExportBtn');
var serverBackupStatus = document.getElementById('serverBackupStatus');

function showServerBackupStatus(message){
  serverBackupStatus.textContent = message;
  serverBackupStatus.hidden = !message;
}

async function runServerBackup(mode){
  if(!hasServerBridge || serverImportButton.disabled) return;
  if(!Number.isSafeInteger(serverRevision)){
    showServerBackupStatus('서버 목록을 불러온 뒤 다시 시도해 주세요.');
    return;
  }
  var exporting = mode === 'export';
  serverImportButton.disabled = serverExportButton.disabled = true;
  showServerBackupStatus('');
  try {
    if((exporting || serverPersistReady) && !await persistServersNow()){
      showServerBackupStatus('현재 서버 목록을 저장하지 못했습니다. 저장 상태를 확인해 주세요.');
      return;
    }
    var title = exporting ? '내보낼 백업의 비밀번호 정하기' : '백업을 내보낼 때 정한 비밀번호';
    var password = await showTextPrompt(title, exporting ? '12자 이상' : '', { secret: true, min: exporting ? 12 : 1 });
    if(password === null) return;
    if(exporting){
      var confirmation = await showTextPrompt('백업 비밀번호 확인', '', { secret: true, min: 12 });
      if(confirmation === null) return;
      if(password !== confirmation){
        showServerBackupStatus('두 비밀번호가 일치하지 않습니다.');
        return;
      }
    }
    var result = await window.onegyeok.servers[mode](password, serverRevision);
    if(result.canceled) return;
    if(!result.ok){
      var errors = {
        'weak-password': '백업 비밀번호는 12자 이상이어야 합니다.',
        'invalid-backup': '원격 서버 목록 백업 파일을 선택해 주세요.',
        'backup-decryption-failed': '백업 비밀번호가 다르거나 파일이 손상되었습니다.',
        'empty-list': '내보낼 등록 서버가 없습니다.',
        'empty-backup': '백업에 등록된 서버가 없습니다.',
        'changed': '다른 창에서 목록이 변경됐습니다. 창을 다시 열고 시도해 주세요.'
      };
      showServerBackupStatus(errors[result.error] || '백업 파일을 처리하지 못했습니다. 목록과 파일의 위치를 확인해 주세요.');
      return;
    }
    if(exporting){
      showServerBackupStatus('서버 ' + result.count + '개를 내보냈습니다.');
      return;
    }
    serverRevision = result.revision;
    serverPersistReady = true;
    applyServerState(result.data);
    showServerStoreNotice('');
    renderTree();
    populateGroupSelectors();
    renderManageTable();
    showServerBackupStatus('서버 ' + result.added + '개를 가져왔습니다.' +
      (result.skipped ? ' 같은 이름의 기존 서버 ' + result.skipped + '개는 유지했습니다.' : ''));
  } catch(err){
    console.error('[servers] 백업 요청 실패', err);
    showServerBackupStatus('백업 작업에 실패했습니다.');
  } finally {
    serverImportButton.disabled = serverExportButton.disabled = false;
  }
}

serverImportButton.addEventListener('click', function(){ runServerBackup('import'); });
serverExportButton.addEventListener('click', function(){ runServerBackup('export'); });
