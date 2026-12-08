// Renderer state is saved in the main process. Each window uses the revision it
// loaded so that a detached window cannot overwrite a more recent list.
var hasServerBridge = !!(window.onegyeok && window.onegyeok.servers);
var serverPersistReady = false;
var serverRevision = null;
var lastPersistedJson = '';
var persistTimer = null;
var persistQueue = Promise.resolve(true);
var NON_PERSISTED_SERVER_FIELDS = ['status', 'since', 'auth', 'memo'];

function serializeServerState(){
  return JSON.stringify({
    version: 1,
    servers: SERVERS.filter(function(s){ return !s.temp || s.group === QUICK_GROUP; }).map(function(s){
      var copy = {};
      Object.keys(s).forEach(function(k){
        if(NON_PERSISTED_SERVER_FIELDS.indexOf(k) === -1) copy[k] = s[k];
      });
      return copy;
    }),
    groupOrder: GROUP_ORDER.filter(function(g){ return g !== QUICK_GROUP; }),
    collapsed: Array.from(collapsedGroups).filter(function(g){ return g !== QUICK_GROUP; }).sort()
  });
}

function showServerStoreNotice(message){
  ['serverStoreNotice', 'manageStoreNotice'].forEach(function(id){
    var notice = document.getElementById(id);
    notice.textContent = message || '';
    notice.hidden = !message;
  });
}

function applyServerState(data){
  var previous = new Map(SERVERS.map(function(s){ return [s.id, s]; }));
  SERVERS = data.servers.map(function(server){
    var old = previous.get(server.id);
    return Object.assign(old || { status: 'off', since: '연결 안 됨' }, server, { auth: authLabel(server) });
  });
  GROUP_ORDER = data.groupOrder.slice();
  collapsedGroups = new Set(data.collapsed);
  lastPersistedJson = serializeServerState();
}

function persistServersNow(){
  if(persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  if(!hasServerBridge || !serverPersistReady) return Promise.resolve(false);
  var json = serializeServerState();
  persistQueue = persistQueue.then(async function(){
    if(!serverPersistReady) return false;
    if(json === lastPersistedJson) return true;
    try {
      var result = await window.onegyeok.servers.save(JSON.parse(json), serverRevision);
      if(result.ok){
        lastPersistedJson = json;
        serverRevision = result.revision;
        showServerStoreNotice('');
        return true;
      }
      if(result.error === 'changed'){
        serverPersistReady = false;
        showServerStoreNotice('다른 창에서 서버 목록을 변경했습니다. 이 창을 다시 열어 주세요.');
        return false;
      }
    } catch(err){
      console.error('[servers] 저장 요청 실패', err);
    }
    showServerStoreNotice('서버 목록을 저장하지 못했습니다. 기존 저장 파일과 백업을 확인해 주세요.');
    return false;
  });
  return persistQueue;
}

function schedulePersistServers(){
  if(!hasServerBridge || !serverPersistReady) return;
  if(persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(persistServersNow, 200);
}

async function loadPersistedServers(){
  if(!hasServerBridge) return;
  try {
    var result = await window.onegyeok.servers.load();
    serverRevision = result.revision;
    if(result.ok){
      applyServerState(result.data);
      serverPersistReady = true;
      var messages = {
        recovered: '이전 저장 파일에서 서버 목록을 복구했습니다.',
        'migration-failed': '기존 목록을 불러왔지만 새 방식으로 저장하지 못했습니다. 서버 관리에서 백업을 내보내 주세요.',
        'recovery-save-failed': '백업을 읽었지만 기본 저장 파일로 복원하지 못했습니다. 서버 관리에서 백업을 내보내 주세요.'
      };
      showServerStoreNotice(messages[result.warning]);
      return;
    }
  } catch(err){
    console.error('[servers] 불러오기 요청 실패', err);
  }
  showServerStoreNotice('저장된 서버 목록을 읽지 못했습니다. 기존 파일은 보존했습니다. 서버 관리에서 백업을 가져올 수 있습니다.');
}

window.addEventListener('beforeunload', function(){ if(persistTimer) persistServersNow(); });
