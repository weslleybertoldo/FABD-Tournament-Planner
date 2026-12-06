const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');
const XLSX = require('xlsx');
const {
  isNetworkError,
  createTimeoutFetch,
  createSingleFlight,
  withTimeout,
  hasPersistedAuthSession,
  readOfflineAuthCache,
  writeOfflineAuthCache,
  clearOfflineAuthCache,
  resolveOrganizerRefreshResult,
} = require('./network-resilience');

// === SUPABASE ===
// Anon key: publica por design (RLS protege). Embutida no .exe.
// Service role key: PRIVADA — bypassa RLS. NUNCA hardcoded; carregada de
// config.local.json (distribuida apenas para organizadores autorizados).
//
// Modos:
//   - Modo Organizador: service_role presente -> escrita liberada
//   - Modo Somente Leitura: so anon -> escrita bloqueada pelo RLS (Passo 5)
const DEFAULT_SUPABASE_URL = 'https://zwjgjtrmsqtyyjtuotuo.supabase.co';
// sb_publishable_* (modern key) substitui o anon JWT legacy. Continua publica
// por design (vai pro frontend), mas usa signing key ES256 — JWT secret HS256
// pode ser revogado sem quebrar o app.
const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable_sCMqtUOnE7McSgZelCkWJQ_cbyslJNX';

function loadSupabaseConfig() {
  const configPaths = [
    path.join(__dirname, '..', 'config.local.json'),
    path.join(process.resourcesPath, '..', 'config.local.json'),
    path.join(app.getPath('userData'), 'config.local.json'),
  ];
  for (const configPath of configPaths) {
    try {
      if (fs.existsSync(configPath)) {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        if (config.SUPABASE_URL || config.SUPABASE_ANON_KEY || config.SUPABASE_SERVICE_ROLE_KEY) {
          return {
            SUPABASE_URL: config.SUPABASE_URL || DEFAULT_SUPABASE_URL,
            SUPABASE_ANON_KEY: config.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY,
            SUPABASE_SERVICE_ROLE_KEY: config.SUPABASE_SERVICE_ROLE_KEY || ''
          };
        }
      }
    } catch (e) { /* tentar proximo */ }
  }
  // Fallback: variaveis de ambiente
  if (process.env.SUPABASE_URL || process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return {
      SUPABASE_URL: process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL,
      SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || ''
    };
  }
  // Fallback final: defaults publicos sem service_role -> modo somente leitura
  return { SUPABASE_URL: DEFAULT_SUPABASE_URL, SUPABASE_ANON_KEY: DEFAULT_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY: '' };
}
const _supaConfig = loadSupabaseConfig();
const SUPABASE_URL = _supaConfig.SUPABASE_URL;
const SUPABASE_ANON_KEY = _supaConfig.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_ROLE_KEY = _supaConfig.SUPABASE_SERVICE_ROLE_KEY;
const HAS_SERVICE_ROLE = !!SUPABASE_SERVICE_ROLE_KEY;

// === SESSION STORAGE ===
// Persiste sessao Supabase em arquivo (Node nao tem localStorage)
const SESSION_FILE = path.join(app.getPath('userData'), 'auth-session.json');
const AUTH_CACHE_FILE = path.join(app.getPath('userData'), 'auth-cache.json');
const SUPABASE_TIMEOUT_MS = 8000;
const UPDATE_CHECK_TIMEOUT_MS = 5000;
const timedSupabaseFetch = createTimeoutFetch(globalThis.fetch.bind(globalThis), SUPABASE_TIMEOUT_MS, { treatServerErrorsAsNetwork: true });
const timedUpdateFetch = createTimeoutFetch(globalThis.fetch.bind(globalThis), UPDATE_CHECK_TIMEOUT_MS);
const fileStorage = {
  getItem(key) {
    try {
      const data = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
      return data[key] != null ? data[key] : null;
    } catch (e) { return null; }
  },
  setItem(key, value) {
    let data = {};
    try { data = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8')); } catch (e) {}
    data[key] = value;
    try { fs.writeFileSync(SESSION_FILE, JSON.stringify(data), { mode: 0o600 }); } catch (e) {}
  },
  removeItem(key) {
    try {
      const data = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
      delete data[key];
      fs.writeFileSync(SESSION_FILE, JSON.stringify(data), { mode: 0o600 });
    } catch (e) {}
  }
};

// Canal do app: build beta (extraMetadata.betaChannel) usa o schema staging —
// testes nao poluem producao nem aparecem no site publico. Dev/prod = public.
const IS_BETA_CHANNEL = (() => { try { return !!require('../package.json').betaChannel; } catch (_e) { return false; } })();
const DB_SCHEMA = IS_BETA_CHANNEL ? 'staging' : 'public';

// Cliente principal: prioridade service_role (legacy/emergencia) -> sessao autenticada (login OTP) -> anon
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY, {
  db: { schema: DB_SCHEMA },
  global: { fetch: timedSupabaseFetch },
  realtime: { timeout: 15000, transport: WebSocket },
  auth: HAS_SERVICE_ROLE
    ? { persistSession: false, autoRefreshToken: false }
    : { storage: fileStorage, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
});
console.log(HAS_SERVICE_ROLE
  ? '[Supabase] Modo ADMIN (service_role detectado) — login dispensado'
  : '[Supabase] Modo padrao — login OTP por email obrigatorio para escrita');
let realtimeChannel = null;

// === AUTH STATE ===
let currentAuthUser = null;     // { id, email } depois do login
let currentOrganizer = null;    // { email, name, role, active, federation_id } da tabela organizers
let currentFederation = null;   // { id, slug, name, short_name } resolvida para esta sessao
let _defaultFedCache = null;    // cache da federacao FABD para super_admin

async function getDefaultFederation() {
  if (_defaultFedCache) return _defaultFedCache;
  try {
    const { data, error } = await supabase.from('federations').select('id,slug,name,short_name,logo_url,primary_color').eq('slug', 'fabd').maybeSingle();
    if (error || !data) return null;
    _defaultFedCache = data;
    return data;
  } catch (e) { return null; }
}

// === PATHS ===
const DB_PATH = path.join(app.getPath('userData'), 'fabd-data.json');
const BACKUP_DIR = path.join(app.getPath('userData'), 'backups');
const LOG_PATH = path.join(app.getPath('userData'), 'fabd.log');

// === LOGGING ===
function log(level, ...args) {
  const timestamp = new Date().toISOString();
  const msg = `[${timestamp}] [${level}] ${args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')}`;
  console[level === 'ERROR' ? 'error' : 'log'](msg);
  try {
    fs.appendFileSync(LOG_PATH, msg + '\n');
    const stat = fs.statSync(LOG_PATH);
    if (stat.size > 5 * 1024 * 1024) {
      const content = fs.readFileSync(LOG_PATH, 'utf-8');
      fs.writeFileSync(LOG_PATH, content.slice(-1024 * 1024), 'utf-8');
    }
  } catch (e) { /* ok */ }
}

// === BACKUP ===
function createBackup() {
  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    if (!fs.existsSync(DB_PATH)) return;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    fs.copyFileSync(DB_PATH, path.join(BACKUP_DIR, `fabd-data-${timestamp}.json`));
    const backups = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith('fabd-data-')).sort().reverse();
    backups.slice(20).forEach(f => { try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch(e){} });
  } catch (e) { log('ERROR', 'Backup erro:', e.message); }
}

// === DATABASE ===
// Estrutura: { tournament: {..., players: [...], ...}, settings: {...} }
// Agora so 1 torneio por vez, jogadores dentro do torneio
function loadDatabase() {
  try {
    if (fs.existsSync(DB_PATH)) {
      const data = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
      if (!data.settings) data.settings = {};
      if (!data.settings.gameProfiles) data.settings.gameProfiles = null;
      if (!data.settings.umpires) data.settings.umpires = null;
      if (!data.tournament) data.tournament = null;
      log('INFO', 'Banco carregado');
      return data;
    }
  } catch (e) {
    log('ERROR', 'Erro ao carregar:', e.message);
    try {
      if (fs.existsSync(BACKUP_DIR)) {
        const backups = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.json')).sort().reverse();
        if (backups.length) return JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, backups[0]), 'utf-8'));
      }
    } catch(e2) {}
  }
  return { tournament: null, settings: {} };
}

let saveTimeout = null;
let lastBackupTime = 0;

function saveDatabase(data) {
  if (saveTimeout) clearTimeout(saveTimeout);
  // Backup no máximo 1x a cada 30s (evita backup a cada keystroke)
  const now = Date.now();
  if (now - lastBackupTime > 30000) {
    createBackup();
    lastBackupTime = now;
  }
  saveTimeout = setTimeout(() => {
    // Escrita ASSINCRONA: nao bloqueia o main process (evita travar UI)
    const tmpPath = DB_PATH + '.tmp';
    const jsonStr = JSON.stringify(data, null, 2);
    fs.writeFile(tmpPath, jsonStr, 'utf-8', (err) => {
      if (err) { log('ERROR', 'Erro salvar:', err.message); return; }
      fs.rename(tmpPath, DB_PATH, (err2) => {
        if (err2) log('ERROR', 'Erro rename:', err2.message);
      });
    });
  }, 300);
}

function saveDatabaseSync(data) {
  try {
    const tmpPath = DB_PATH + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpPath, DB_PATH);
  } catch(e) { log('ERROR', 'Erro salvar sync:', e.message); }
}

let mainWindow;
let db = loadDatabase();

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400, height: 900, minWidth: 1100, minHeight: 700,
    title: 'FABD - Planejador de Torneios',
    icon: path.join(__dirname, 'assets', 'logo-fabd.jpg'),
    webPreferences: { nodeIntegration: false, contextIsolation: true, preload: path.join(__dirname, 'preload.js') }
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.setMenuBarVisibility(false);

  // Alerta ao fechar com torneio aberto. Fechar o app NAO encerra o evento:
  // os jogos em quadra (live_matches/live_scores) e o torneio no site continuam —
  // o arbitro segue marcando e, ao abrir o torneio de novo ("Abrir Backup"), os
  // jogos dos arbitros voltam (live-recovery.js). Encerrar o evento e so pelo
  // botao "Fechar Torneio" (db:closeTournament). Antes este handler apagava tudo
  // isso (18/10/2026: fechar o app sem querer com 4 jogos em quadra tirou os
  // jogos do Planner). O app continua abrindo vazio (decisao do Weslley).
  mainWindow.on('close', (e) => {
    if (db.tournament) {
      const { dialog: dlg } = require('electron');
      const choice = dlg.showMessageBoxSync(mainWindow, {
        type: 'question',
        buttons: ['Exportar Backup e Sair', 'Sair', 'Cancelar'],
        defaultId: 2,
        cancelId: 2,
        title: 'Torneio Aberto',
        message: 'Sair do app?',
        detail: 'Os jogos em quadra continuam com os árbitros: o evento só encerra no botão "Fechar Torneio". Exporte o backup pra abrir o torneio de novo com tudo atualizado.'
      });
      if (choice === 2) { e.preventDefault(); return; }
      if (choice === 0) {
        // Exportar backup automatico
        try {
          const backupPath = path.join(app.getPath('desktop'), `backup-${db.tournament.name || 'torneio'}-${new Date().toISOString().slice(0,10)}.fabd`);
          fs.writeFileSync(backupPath, JSON.stringify({ _type: 'fabd-tournament-backup', tournament: db.tournament }, null, 2), 'utf-8');
          log('INFO', 'Backup exportado ao fechar:', backupPath);
        } catch(err) { log('ERROR', 'Erro backup ao fechar:', err.message); }
      }
      // Como antes, o torneio sai do banco local (o app abre vazio) — mas uma
      // copia do estado final fica em backups/ (o "Abrir Backup" aceita o .json)
      if (saveTimeout) { clearTimeout(saveTimeout); saveTimeout = null; }
      saveDatabaseSync(db);
      createBackup();
      db.tournament = null;
      saveDatabaseSync(db);
      log('INFO', 'App fechado com torneio aberto (evento continua)');
    }
  });
}

app.whenReady().then(async () => {
  const hydratedFromCache = hydrateOfflineAuthCache();
  setupAuthListener(); // v3.97: captura TOKEN_REFRESHED e SIGNED_OUT
  if (hydratedFromCache) {
    // Sessao + organizador ja validos em cache: abre a janela na hora (mesmo offline)
    // e revalida em segundo plano sem travar o startup.
    createWindow();
    restoreAuthSession().catch(e => log('WARN', 'restoreAuthSession (bg):', e.message));
  } else {
    // Sem cache local ainda: espera no max 3s pela rede antes de abrir a janela,
    // evitando travamento indefinido quando a internet esta pendurada.
    await withTimeout(restoreAuthSession(), 3000, null);
    createWindow();
  }
  // Log bootstrap apos window criada
  log('INFO', 'App iniciado');
  // Auto-updater: check pos-startup, prompt via renderer.
  setupAutoUpdater();
});
app.on('window-all-closed', () => {
  if(saveTimeout)clearTimeout(saveTimeout);
  if(realtimeChannel){supabase.removeChannel(realtimeChannel);realtimeChannel=null;}
  if(pollingInterval){clearInterval(pollingInterval);pollingInterval=null;}
  if(realtimeRetryInterval){clearInterval(realtimeRetryInterval);realtimeRetryInterval=null;}
  saveDatabaseSync(db);
  if(process.platform!=='darwin'){
    // Com debounce de 15s pode haver upsert pendente ao fechar — flush antes de
    // sair, senão a nuvem (Referee/Live) fica com o torneio desatualizado.
    if(pendingUpsert){
      if(upsertTimer){clearTimeout(upsertTimer);upsertTimer=null;}
      flushUpsert().finally(()=>app.quit());
      setTimeout(()=>app.quit(),5000); // failsafe: rede pendurada não segura o fechamento
    } else {
      app.quit();
    }
  }
});
app.on('activate', () => { if(!BrowserWindow.getAllWindows().length) createWindow(); });
process.on('uncaughtException', (e) => { log('ERROR', 'Uncaught:', e.message); });
process.on('unhandledRejection', (e) => { log('ERROR', 'Unhandled:', String(e)); });

// =====================================================================
// AUTO-UPDATER (electron-updater + GitHub Releases)
// Instalacao silenciosa (pedido do Weslley, 19/10/2026: "baixa sozinho e
// pergunta 'Reiniciar agora?'"): ao abrir, se ha versao nova, baixa sozinho em
// segundo plano; quando termina, o renderer pergunta "Reiniciar agora?".
// Sim -> instala sem as telas do instalador e abre de novo. Depois -> instala
// sem telas quando o app for fechado.
// =====================================================================
function setupAutoUpdater() {
  // Canal beta: sem atualizacao automatica (achado em 19/10/2026). A versao "-beta.N" liga o
  // allowPrerelease do electron-updater, que pega a release mais nova do GitHub — quando e a
  // oficial, o beta baixava e, ao fechar, virava o app oficial. O beta avisa versao nova so pela
  // faixa do topo (app:checkUpdate, que olha so as pre-releases).
  if (IS_BETA_CHANNEL) {
    log('INFO', '[updater] canal beta: sem atualizacao automatica');
    return;
  }
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = true; // baixa sozinho, sem perguntar
    autoUpdater.autoInstallOnAppQuit = true; // "Depois": instala ao fechar o app
    autoUpdater.logger = { info: (m) => log('INFO', '[updater]', m), warn: (m) => log('WARN', '[updater]', m), error: (m) => log('ERROR', '[updater]', m), debug: () => {} };

    autoUpdater.on('update-available', (info) => {
      log('INFO', '[updater] update disponivel:', info.version);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('updater:update-available', { version: info.version, releaseNotes: info.releaseNotes || '', releaseDate: info.releaseDate });
      }
    });
    autoUpdater.on('update-not-available', () => log('INFO', '[updater] sem update'));
    autoUpdater.on('download-progress', (p) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('updater:download-progress', { percent: Math.round(p.percent), bytesPerSecond: p.bytesPerSecond, transferred: p.transferred, total: p.total });
      }
    });
    autoUpdater.on('update-downloaded', (info) => {
      log('INFO', '[updater] baixou:', info.version);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('updater:update-downloaded', { version: info.version });
      }
    });
    autoUpdater.on('error', (err) => {
      log('ERROR', '[updater] erro:', err?.message || String(err));
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('updater:error', { message: err?.message || String(err) });
      }
    });

    ipcMain.handle('updater:install', () => {
      log('INFO', '[updater] quitAndInstall');
      setImmediate(() => {
        if (process.platform === 'linux' && process.env.APPIMAGE) {
          // AppImage (notebook Linux, pedido do Weslley em 19/10/2026: atualizar
          // sozinho igual ao Windows): o electron-updater abre o AppImage novo SEM
          // argumentos, e la o app so abre com as flags do lancador (--no-sandbox:
          // Ubuntu 26.04 com userns restrito; --disable-gpu: video Intel antigo).
          // Entao instala sem abrir e, so se instalou (before-quit-for-update),
          // abre o AppImage novo com os mesmos argumentos desta execucao. Nao da
          // pra usar o app.relaunch: no Linux ele reabre por um processo que roda
          // de dentro do AppImage velho, que desmonta quando este processo sai.
          // Um bash solto espera este processo sair (porta, arquivos e a montagem do
          // AppImage velho livres; no maximo 30 s), fecha o que herdou daqui (sem
          // isso o app novo herda sockets e arquivos abertos deste) e abre o novo.
          let novo = process.env.APPIMAGE;
          autoUpdater.once('appimage-filename-updated', (destino) => { novo = destino; });
          require('electron').autoUpdater.once('before-quit-for-update', () => {
            log('INFO', '[updater] reabrindo', novo);
            const espera = 'i=0; while kill -0 "$1" 2>/dev/null && [ $i -lt 100 ]; do sleep 0.3; i=$((i+1)); done; '
              + 'for f in /proc/$$/fd/*; do n=${f##*/}; [ "$n" -gt 2 ] && eval "exec $n>&-"; done; shift; exec "$@"';
            require('child_process').spawn('/bin/bash', ['-c', espera, 'bash', String(process.pid), novo, ...process.argv.slice(1)], {
              detached: true, stdio: 'ignore', env: { ...process.env, APPIMAGE_SILENT_INSTALL: 'true' }
            }).unref();
          });
          autoUpdater.quitAndInstall(true, false);
          return;
        }
        // isSilent: sem as telas do instalador; isForceRunAfter: abre o app de novo
        autoUpdater.quitAndInstall(true, true);
      });
      return { ok: true };
    });

    // Check inicial — apos 5s pra nao competir com bootstrap do app
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch(err => log('WARN', '[updater] checkForUpdates falhou (provavel dev mode):', err?.message));
    }, 5000);
  } catch (e) {
    log('WARN', '[updater] setup falhou (provavel dev mode):', e?.message);
  }
}

// === IPC: TORNEIO (só 1 por vez) ===
ipcMain.handle('db:getTournament', () => db.tournament);

ipcMain.handle('db:saveTournament', (_, tournament) => {
  db.tournament = tournament;
  saveDatabase(db);
  return tournament;
});

ipcMain.handle('db:newTournament', (_, tournament) => {
  tournament.id = Date.now().toString();
  tournament.createdAt = new Date().toISOString();
  tournament.players = [];
  tournament.entries = [];
  tournament.draws = [];
  tournament.matches = [];
  db.tournament = tournament;
  saveDatabase(db);
  return tournament;
});

ipcMain.handle('app:openExternal', (_, url) => {
  try {
    const { shell } = require('electron');
    // Validar URL antes de abrir (prevenir javascript: e file:)
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      log('WARN', 'openExternal: protocolo bloqueado:', parsed.protocol);
      return;
    }
    shell.openExternal(url);
  } catch(e) {
    log('ERROR', 'openExternal: URL invalida:', url, e.message);
  }
});
ipcMain.handle('app:checkUpdate', async () => {
  try {
    if (IS_BETA_CHANNEL) {
      // Canal beta: pega a pre-release mais nova (releases/latest ignora pre-releases,
      // entao o app de producao nunca ve as betas — e o beta nunca oferece stable).
      const resp = await timedUpdateFetch('https://api.github.com/repos/weslleybertoldo/FABD-Tournament-Planner/releases?per_page=20');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const list = await resp.json();
      const beta = (list || []).find(r => r.prerelease);
      if (!beta) return { beta_channel: true, up_to_date: true };
      beta.beta_channel = true;
      beta.up_to_date = beta.tag_name === 'v' + app.getVersion();
      return beta;
    }
    const resp = await timedUpdateFetch('https://api.github.com/repos/weslleybertoldo/FABD-Tournament-Planner/releases/latest');
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    return data;
  } catch (e) { return { error: e.message }; }
});

ipcMain.handle('app:info', () => ({ version: app.getVersion(), beta: IS_BETA_CHANNEL, schema: DB_SCHEMA }));

ipcMain.handle('db:closeTournament', async () => {
  // Limpar TODOS os dados do Supabase (torneio atual + residuos antigos)
  const tid = db.tournament?.id;
  // Descarta o envio atrasado do torneio (debounce de 15 s) e espera o que ja
  // saiu: sem isso ele recriava a linha de tournaments depois do delete e o
  // site voltava a mostrar o evento fechado (achado no E2E de 18/10/2026)
  if (upsertTimer) { clearTimeout(upsertTimer); upsertTimer = null; }
  if (pendingUpsert) {
    pendingUpsert = null;
    const resolvers = pendingResolvers; pendingResolvers = [];
    resolvers.forEach(r => r({ ok: false, error: 'torneio fechado' }));
  }
  const cleanupOnline = async () => {
    if (upsertInFlight) { try { await upsertInFlight; } catch (_e) { /* o delete abaixo resolve */ } }
    if (tid) {
      // Limpar torneio atual
      await supabase.from('live_scores').delete().eq('tournament_id', tid);
      await supabase.from('live_matches').delete().eq('tournament_id', tid);
      await supabase.from('tournaments').delete().eq('id', tid);
      log('INFO', 'Supabase: torneio removido', tid);
    }
    // Limpar residuos: live_matches e live_scores orfaos (sem torneio correspondente)
    const { data: allTournaments } = await supabase.from('tournaments').select('id');
    if (!allTournaments?.length) {
      // Sem torneios no Supabase - limpar tudo
      await supabase.from('live_scores').delete().neq('id', 0);
      await supabase.from('live_matches').delete().neq('id', '0');
      log('INFO', 'Supabase: limpeza completa (sem torneios ativos)');
    }
  };
  try {
    const res = await withTimeout(cleanupOnline().then(() => 'ok'), SUPABASE_TIMEOUT_MS, 'timeout');
    if (res === 'timeout') log('WARN', 'Erro cleanup Supabase: timeout (offline)');
  } catch (e) { log('ERROR', 'Erro cleanup Supabase:', e.message); }
  db.tournament = null;
  saveDatabase(db);
  return true;
});

// === IPC: JOGADORES (dentro do torneio) ===
ipcMain.handle('db:getPlayers', () => {
  return db.tournament?.players || [];
});

ipcMain.handle('db:savePlayer', (_, player) => {
  if (!db.tournament) return null;
  if (!db.tournament.players) db.tournament.players = [];
  const idx = db.tournament.players.findIndex(p => p.id === player.id);
  if (idx >= 0) { db.tournament.players[idx] = player; }
  else { player.id = Date.now().toString() + Math.random().toString(36).slice(2,6); db.tournament.players.push(player); }
  saveDatabase(db);
  return player;
});

ipcMain.handle('db:deletePlayer', (_, id) => {
  if (!db.tournament) return;
  const player = (db.tournament.players||[]).find(p => p.id === id);
  if (!player) return true;
  const playerName = `${player.firstName || ''} ${player.lastName || ''}`.trim();

  // Remove o jogador
  db.tournament.players = (db.tournament.players||[]).filter(p => p.id !== id);

  // Cascade: remove entries do jogador
  if (db.tournament.entries) {
    db.tournament.entries = db.tournament.entries.filter(e => e.playerId !== id);
  }

  // Cascade: limpa referências em matches (não deleta matches finalizadas)
  if (db.tournament.matches && playerName) {
    db.tournament.matches.forEach(m => {
      if (m.player1 === playerName) m.player1 = '';
      if (m.player2 === playerName) m.player2 = '';
    });
  }

  // Cascade: remove de draws.players
  if (db.tournament.draws && playerName) {
    db.tournament.draws.forEach(d => {
      if (d.players) d.players = d.players.filter(p => p !== playerName);
    });
  }

  saveDatabase(db);
  log('INFO', 'Player deletado com cascade:', playerName);
  return true;
});

// === IPC: ARQUIVOS ===
ipcMain.handle('dialog:selectFile', async (_, filters) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Selecionar arquivo',
    filters: filters || [{ name: 'CSV', extensions: ['csv'] }, { name: 'Todos', extensions: ['*'] }],
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('file:read', async (_, filePath) => {
  const allowed = ['.csv', '.txt', '.json', '.fabd'];
  const resolvedPath = path.resolve(filePath);
  if (!allowed.includes(path.extname(resolvedPath).toLowerCase())) throw new Error('Tipo nao permitido');
  // Bloqueia path traversal — só permite ler de diretórios seguros
  const userHome = app.getPath('home');
  const userDesktop = app.getPath('desktop');
  const userDocs = app.getPath('documents');
  const userDownloads = app.getPath('downloads');
  const safeDirs = [userHome, userDesktop, userDocs, userDownloads, app.getPath('userData')];
  if (!safeDirs.some(d => resolvedPath.startsWith(d))) throw new Error('Caminho nao permitido');
  const stat = fs.statSync(resolvedPath);
  if (stat.size > 10 * 1024 * 1024) throw new Error('Arquivo muito grande');
  return fs.readFileSync(resolvedPath, 'utf-8');
});

ipcMain.handle('dialog:saveFile', async (_, filters, content) => {
  if (typeof content !== 'string' || content.length > 50 * 1024 * 1024) throw new Error('Conteudo invalido ou muito grande');
  const result = await dialog.showSaveDialog(mainWindow, { title: 'Salvar', filters: filters || [{ name: 'CSV', extensions: ['csv'] }] });
  if (result.canceled || !result.filePath) return false;
  fs.writeFileSync(result.filePath, content, 'utf-8');
  return true;
});

// === IPC: EXCEL (XLSX) ===
ipcMain.handle('xlsx:export', async (_, playersData) => {
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Exportar Planilha de Atletas',
      defaultPath: 'jogadores-fabd.xlsx',
      filters: [{ name: 'Excel', extensions: ['xlsx'] }]
    });
    if (result.canceled || !result.filePath) return false;

    const wb = XLSX.utils.book_new();
    // v3.50+: formato estendido com DOB+Clube do parceiro inline (4 colunas novas)
    const header = ['Nome Completo','Sexo\n(M ou F)','Data de\nNascimento','Clube','Categoria','Telefone','Simples\n(marque X)','Dupla\n(marque X)','Parceiro(a)\nDupla','Nasc. Dupla','Clube Dupla','Mista\n(marque X)','Parceiro(a)\nMista','Nasc. Mista','Clube Mista'];
    const rows = [header];
    (playersData || []).forEach(p => { rows.push([p.name, p.gender, p.dob, p.club, p.categoria, p.phone, p.simples, p.dupla, p.parceiroDupla, p.parceiroDuplaDOB||'', p.parceiroDuplaClube||'', p.mista, p.parceiroMista, p.parceiroMistaDOB||'', p.parceiroMistaClube||'']); });
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{wch:28},{wch:8},{wch:14},{wch:18},{wch:14},{wch:16},{wch:10},{wch:10},{wch:22},{wch:14},{wch:16},{wch:10},{wch:22},{wch:14},{wch:16}];
    XLSX.utils.book_append_sheet(wb, ws, 'Inscricoes');
    XLSX.writeFile(wb, result.filePath);
    return true;
  } catch(e) { log('ERROR', 'xlsx:export:', e.message); return false; }
});

// Exporta relatorio generico do popup de relatorios: sheets = [{name, rows(AOA)}].
// XLSX so existe no main process — renderer manda os dados prontos via IPC.
ipcMain.handle('xlsx:exportReport', async (_, payload) => {
  try {
    const { fileName, sheets } = payload || {};
    if (!Array.isArray(sheets) || !sheets.length || sheets.length > 60) return false;
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Exportar Relatorio (XLSX)',
      defaultPath: String(fileName || 'relatorio-fabd.xlsx').replace(/[^\w.\- ]+/g, '_'),
      filters: [{ name: 'Excel', extensions: ['xlsx'] }]
    });
    if (result.canceled || !result.filePath) return false;
    const wb = XLSX.utils.book_new();
    const used = new Set();
    sheets.forEach((s, i) => {
      if (!Array.isArray(s.rows) || !s.rows.length) return;
      // Nome de sheet: max 31 chars no formato, sem \ / ? * [ ] : e sem duplicata
      let nm = String(s.name || `Tabela ${i + 1}`).replace(/[\\/?*\[\]:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 28) || `Tabela ${i + 1}`;
      const base = nm; let n = 2;
      while (used.has(nm.toLowerCase())) nm = `${base.slice(0, 25)} ${n++}`;
      used.add(nm.toLowerCase());
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.rows), nm);
    });
    if (!wb.SheetNames.length) return false;
    XLSX.writeFile(wb, result.filePath);
    return true;
  } catch(e) { log('ERROR', 'xlsx:exportReport:', e.message); return false; }
});

ipcMain.handle('xlsx:import', async () => {
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Importar Planilha de Atletas',
      filters: [{ name: 'Excel/CSV', extensions: ['xlsx', 'xls', 'csv'] }],
      properties: ['openFile']
    });
    if (result.canceled || !result.filePaths.length) return null;
    const filePath = result.filePaths[0];
    const ext = path.extname(filePath).toLowerCase();

    if (ext === '.csv') {
      return { type: 'csv', content: fs.readFileSync(filePath, 'utf-8'), fileName: path.basename(filePath) };
    }

    // cellDates:true -> datas voltam como Date objects (em vez de serial Excel).
    // R5: normalizeDate no renderer tambem trata serial como fallback.
    const wb = XLSX.readFile(filePath, { cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    if (rows.length < 2) return { type: 'xlsx', rows: [], fileName: path.basename(filePath) };

    // Encontrar linha do cabecalho (pode nao ser a primeira se tiver titulo/merge)
    let headerIdx = 0;
    const findHeader = (row) => row.some(h => {
      if (h == null) return false;
      const hl = String(h).toLowerCase().replace(/\n/g,' ');
      return hl.includes('nome') && (hl.includes('completo') || hl.includes('sobrenome'));
    }) || row.some(h => {
      if (h == null) return false;
      const hs = String(h).toLowerCase();
      return hs.includes('sexo') || hs.includes('genero');
    });
    for (let hi = 0; hi < Math.min(rows.length, 5); hi++) {
      if (findHeader(rows[hi])) { headerIdx = hi; break; }
    }
    // Se nao encontrou cabecalho valido, abortar
    if (!rows[headerIdx] || !rows[headerIdx].length) return { type: 'xlsx', rows: [], fileName: path.basename(filePath) };
    // R7: normalizar header — lowercase, trim, collapse whitespace, remove acentos, remove quebras
    const normHeader = (h) => {
      if (h == null) return '';
      return String(h)
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/\n/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    };
    const headerRow = rows[headerIdx].map(normHeader);
    // C5: findCol aceita exclusions pra evitar que "clube" bata em "clube dupla"/"clube mista".
    const findCol = (keywords, exclusions = []) => headerRow.findIndex(h =>
      keywords.some(k => h.includes(k)) && !exclusions.some(ex => h.includes(ex))
    );
    // v3.50+: colunas estendidas (Nasc./Clube do parceiro).
    const colMap = {
      nome: findCol(['nome completo','nome'], ['parceiro']),
      sexo: findCol(['sexo','genero']),
      dob: findCol(['data de nascimento','data nascimento','data de','nascimento'], ['dupla','mista','parceiro']),
      clube: findCol(['clube'], ['dupla','mista','parceiro']),
      categoria: findCol(['categoria']),
      telefone: findCol(['telefone','fone','celular']),
      email: findCol(['email','e-mail']),
      simples: findCol(['simples']),
      dupla: findCol(['dupla (','dupla (marque']),
      parceiroDupla: findCol(['parceiro(a) dupla','parceiro dupla','parceirodupla','dupla_dm','dupla_df']),
      parceiroDuplaDOB: findCol(['nasc. dupla','nasc dupla','nascimento dupla']),
      parceiroDuplaClube: findCol(['clube dupla']),
      mista: findCol(['mista (','mista (marque']),
      parceiroMista: findCol(['parceiro(a) mista','parceiro mista','parceiromista','dupla_dx']),
      parceiroMistaDOB: findCol(['nasc. mista','nasc mista','nascimento mista']),
      parceiroMistaClube: findCol(['clube mista']),
    };
    // Fallback se 'dupla'/'mista' nao foi achada com marcador: tentar generico excluindo variantes.
    if (colMap.dupla < 0) {
      colMap.dupla = headerRow.findIndex(h => (h === 'dupla' || h.startsWith('dupla ')) && !h.includes('parceiro') && !h.includes('clube') && !h.includes('nasc'));
    }
    if (colMap.mista < 0) {
      colMap.mista = headerRow.findIndex(h => (h === 'mista' || h.startsWith('mista ')) && !h.includes('parceiro') && !h.includes('clube') && !h.includes('nasc'));
    }

    const players = [];
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      if (!r || !r.length) continue;
      const get = (col) => col >= 0 && r[col] != null ? String(r[col]).trim() : '';
      // getDate: se celula vier como Date object (cellDates:true), emite ISO YYYY-MM-DD.
      // Strings (DD/MM/YYYY, serial numerico) sao normalizadas no renderer pelo normalizeDate.
      const getDate = (col) => {
        if (col < 0 || r[col] == null || r[col] === '') return '';
        const v = r[col];
        if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
        return String(v).trim();
      };
      const nome = get(colMap.nome);
      if (!nome || nome.toLowerCase().includes('exemplo') || nome.toLowerCase().includes('preencha') || nome.toLowerCase().includes('ficha de')) continue;
      players.push({
        nome: nome,
        sexo: get(colMap.sexo).toUpperCase(),
        dob: getDate(colMap.dob),
        clube: get(colMap.clube),
        categoria: get(colMap.categoria),
        telefone: get(colMap.telefone),
        email: get(colMap.email),
        simples: get(colMap.simples).toUpperCase() === 'X',
        dupla: get(colMap.dupla).toUpperCase() === 'X',
        parceiroDupla: get(colMap.parceiroDupla),
        parceiroDuplaDOB: getDate(colMap.parceiroDuplaDOB),
        parceiroDuplaClube: get(colMap.parceiroDuplaClube),
        mista: get(colMap.mista).toUpperCase() === 'X',
        parceiroMista: get(colMap.parceiroMista),
        parceiroMistaDOB: getDate(colMap.parceiroMistaDOB),
        parceiroMistaClube: get(colMap.parceiroMistaClube),
      });
    }
    return { type: 'xlsx', rows: players, fileName: path.basename(filePath) };
  } catch(e) { log('ERROR', 'xlsx:import:', e.message); return null; }
});

// === IPC: BACKUP DO TORNEIO ===
ipcMain.handle('db:exportTournament', async () => {
  if (!db.tournament) throw new Error('Nenhum torneio ativo');
  const backupData = { _type: 'fabd-tournament-backup', _version: '3.0', _exportedAt: new Date().toISOString(), tournament: db.tournament };
  const safeName = (db.tournament.name||'torneio').replace(/[^a-zA-Z0-9 _-]/g, '').replace(/\s+/g, '_');
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Salvar Backup do Torneio',
    defaultPath: `${safeName}_${new Date().toISOString().slice(0,10)}.fabd`,
    filters: [{ name: 'Backup FABD', extensions: ['fabd'] }, { name: 'JSON', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePath) return false;
  fs.writeFileSync(result.filePath, JSON.stringify(backupData, null, 2), 'utf-8');
  log('INFO', 'Backup exportado:', result.filePath);
  return true;
});

ipcMain.handle('db:importTournament', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Abrir Backup',
    filters: [{ name: 'Backup FABD', extensions: ['fabd', 'json'] }],
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths.length) return null;
  try {
    const raw = fs.readFileSync(result.filePaths[0], 'utf-8');
    if (raw.length > 50 * 1024 * 1024) throw new Error('Arquivo muito grande (max 50MB)');
    const data = JSON.parse(raw);
    if (!data.tournament && !data._type) throw new Error('Arquivo invalido');
    createBackup();
    const tournament = data.tournament || data;
    // Validação de campos obrigatórios
    if (typeof tournament !== 'object' || !tournament) throw new Error('Dados de torneio invalidos');
    if (!tournament.name || typeof tournament.name !== 'string') throw new Error('Torneio sem nome');
    if (!Array.isArray(tournament.players)) tournament.players = [];
    if (!Array.isArray(tournament.entries)) tournament.entries = [];
    if (!Array.isArray(tournament.draws)) tournament.draws = [];
    if (!Array.isArray(tournament.matches)) tournament.matches = [];
    db.tournament = tournament;
    saveDatabaseSync(db);
    log('INFO', 'Backup importado:', tournament.name);
    return { name: tournament.name };
  } catch(e) { throw new Error('Erro: ' + e.message); }
});

// === IPC: BACKUP COMPLETO (todo o banco) ===
// Sanitiza dados sensiveis antes de exportar (nao inclui sessoes/auth)
function sanitizeForBackup(obj) {
  if (!obj) return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeForBackup);
  if (typeof obj === 'object') {
    const sanitized = {};
    for (const [key, value] of Object.entries(obj)) {
      // Ignorar campos de sessao e tokens
      if (['access_token', 'refresh_token', 'session', '_supabaseSession'].includes(key)) continue;
      sanitized[key] = sanitizeForBackup(value);
    }
    return sanitized;
  }
  return obj;
}

ipcMain.handle('db:exportFullBackup', async (_, localData) => {
  const sanitizedDb = sanitizeForBackup(db);
  const backupData = { _type: 'fabd-full-backup', _version: '3.0', _exportedAt: new Date().toISOString(), ...sanitizedDb, umpires: localData?.umpires || [], gameProfiles: localData?.gameProfiles || [] };
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Exportar Backup Completo',
    defaultPath: `fabd-backup-${new Date().toISOString().slice(0,10)}.json`,
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePath) return false;
  fs.writeFileSync(result.filePath, JSON.stringify(backupData, null, 2), 'utf-8');
  log('INFO', 'Backup completo exportado:', result.filePath);
  return true;
});

ipcMain.handle('db:importFullBackup', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Importar Backup Completo',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths.length) return null;
  try {
    const data = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf-8'));
    createBackup();
    // Aceitar tanto backup completo quanto backup de torneio
    const importResult = { umpires: null, gameProfiles: null };
    if (data._type === 'fabd-full-backup') {
      db.tournament = data.tournament || null;
      db.settings = data.settings || {};
      if (data.umpires) importResult.umpires = data.umpires;
      if (data.gameProfiles) importResult.gameProfiles = data.gameProfiles;
    } else if (data._type === 'fabd-tournament-backup') {
      db.tournament = data.tournament || null;
    } else if (data.tournament) {
      db.tournament = data.tournament;
      if (data.settings) db.settings = data.settings;
    } else {
      throw new Error('Formato de backup nao reconhecido');
    }
    saveDatabaseSync(db);
    log('INFO', 'Backup completo importado');
    return importResult;
  } catch(e) { throw new Error('Erro: ' + e.message); }
});

ipcMain.handle('db:getSettings', () => db.settings);
ipcMain.handle('db:saveSettings', (_, settings) => { db.settings = settings; saveDatabase(db); return settings; });
ipcMain.on('log', (_, level, msg) => { log(level, '[renderer]', msg); });

// === IPC: SUPABASE REALTIME ===
// Debounce: agrupa syncs rapidos em 1 request (evita travar UI)
let pendingUpsert = null;
let upsertTimer = null;
let pendingResolvers = []; // promessas aguardando o proximo flush
const UPSERT_DEBOUNCE_MS = 15000; // 15s: agrupa saves do JSON inteiro p/ poupar Disk IO do Supabase (Nano); ponto-a-ponto vai por live_scores e não passa aqui. Manter < retry de 24s do live/index.html
// C4: telemetria real de sync. Antes o IPC retornava true imediatamente
// sem saber se a escrita ocorreu. Agora renderer pode obter status real.
let lastSyncStatus = { state: 'idle', at: 0, error: null };

function broadcastSyncStatus() {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('supabase:sync-status', lastSyncStatus);
    }
  } catch(_) {}
}

let upsertInFlight = null; // envio em andamento — o Fechar Torneio espera ele antes de apagar

async function flushUpsert() {
  if (!pendingUpsert) return;
  const row = pendingUpsert;
  const resolvers = pendingResolvers;
  pendingUpsert = null;
  pendingResolvers = [];
  lastSyncStatus = { state: 'syncing', at: Date.now(), error: null };
  broadcastSyncStatus();
  try {
    upsertInFlight = Promise.resolve(supabase.from('tournaments').upsert(row, { onConflict: 'id' }));
    const { error } = await upsertInFlight.finally(() => { upsertInFlight = null; });
    if (error) {
      log('ERROR', 'Supabase upsert:', error.message);
      lastSyncStatus = { state: 'error', at: Date.now(), error: error.message };
      resolvers.forEach(r => r({ ok: false, error: error.message }));
    } else {
      lastSyncStatus = { state: 'ok', at: Date.now(), error: null };
      resolvers.forEach(r => r({ ok: true }));
    }
  } catch(e) {
    log('ERROR', 'Supabase upsert:', e.message);
    lastSyncStatus = { state: 'error', at: Date.now(), error: e.message };
    resolvers.forEach(r => r({ ok: false, error: e.message }));
  }
  broadcastSyncStatus();
}

// Chaves de cada dia pro site ao vivo: dia configurado antes do sorteio fica sem
// chaves ate o Planner completar pelo modo (ensureDayScheduleDraws, schedule.js);
// aqui a mesma conta, pra o site nunca receber um dia vazio que o Planner preenche
function publishedDayDraws(day, draws) {
  if (day.draws && day.draws.length) return day.draws;
  const names = (draws || []).map(d => d.name);
  const mode = day.mode || 'todas';
  if (mode === 'simples') return names.filter(n => n.startsWith('SM ') || n.startsWith('SF '));
  if (mode === 'duplas') return names.filter(n => n.startsWith('DM ') || n.startsWith('DF ') || n.startsWith('DX '));
  return names;
}

ipcMain.handle('supabase:upsertTournament', async (_, tournamentId, name, tournamentData) => {
  try {
    if (!currentFederation?.id) {
      log('ERROR', 'upsertTournament: sem federacao ativa (login pendente?)');
      lastSyncStatus = { state: 'error', at: Date.now(), error: 'sem federacao' };
      broadcastSyncStatus();
      return { ok: false, error: 'sem federacao' };
    }
    const row = { id: tournamentId, name, federation_id: currentFederation.id, updated_at: new Date().toISOString() };
    if (tournamentData) {
      row.data = {
        // Ralis da sumula ficam so no arquivo (pedido do Weslley, 19/10/2026)
        matches: (tournamentData.matches || []).map(({ rallies, ...m }) => m),
        draws: tournamentData.draws || [],
        rankings: tournamentData._rankings || {},
        courts: tournamentData.courts,
        courtNames: tournamentData.courtNames || [],
        startDate: tournamentData.startDate,
        endDate: tournamentData.endDate,
        // Dia de cada jogo no site ao vivo (Programacao por dia): a mesma regra do
        // Planner (scheduleDayOf) precisa da data e das chaves de cada dia e das
        // rodadas por dia — so isso, sem os horarios da configuracao
        daySchedule: (tournamentData.daySchedule || []).map(d => ({ date: d.date, draws: publishedDayDraws(d, tournamentData.draws) })),
        roundDays: tournamentData.roundDays || {},
        location: tournamentData.location,
        city: tournamentData.city,
        // Apenas nome + clube — sem PII (telefone/dob/email) para nao vazar publicamente
        players: (tournamentData.players || []).map(p => ({
          name: ((p.firstName || '') + ' ' + (p.lastName || '')).trim() || p.name || '',
          club: p.club || ''
        })),
        // Scoring config para o App Referee
        scoring: tournamentData.scoring ? {
          sets: tournamentData.scoring.sets || 3,
          points: tournamentData.scoring.points || 21,
          maxPoints: tournamentData.scoring.maxPoints || (tournamentData.scoring.points === 15 ? 20 : tournamentData.scoring.points === 11 ? 15 : 30)
        } : { sets: 3, points: 21, maxPoints: 30 }
      };
    }
    // Debounce: agendar envio em 500ms (agrupa chamadas rapidas).
    // Promise resolve quando o upsert REAL completar (ou com erro).
    pendingUpsert = row;
    lastSyncStatus = { state: 'pending', at: Date.now(), error: null };
    broadcastSyncStatus();
    const result = new Promise(resolve => pendingResolvers.push(resolve));
    if (upsertTimer) clearTimeout(upsertTimer);
    upsertTimer = setTimeout(flushUpsert, UPSERT_DEBOUNCE_MS);
    return await result;
  } catch(e) {
    log('ERROR', 'Supabase upsertTournament:', e.message);
    lastSyncStatus = { state: 'error', at: Date.now(), error: e.message };
    broadcastSyncStatus();
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('supabase:getSyncStatus', () => lastSyncStatus);

// Gerar ID estavel para match (nao depende de numeracao)
function stableMatchId(tournamentId, matchData) {
  const draw = (matchData.drawName || '').replace(/[^a-zA-Z0-9]/g, '');
  const p1 = (matchData.player1 || '').replace(/[^a-zA-Z0-9]/g, '').substring(0, 20);
  const p2 = (matchData.player2 || '').replace(/[^a-zA-Z0-9]/g, '').substring(0, 20);
  return `${tournamentId}_${draw}_${p1}_${p2}`;
}

// Detecta se erro do Supabase é temporario (rede/timeout) — vale retry
function _isTransientError(err) {
  return isNetworkError(err);
}

// Retorna 'ok' | 'network' | 'permanent' — caller usa pra mostrar mensagem certa
ipcMain.handle('supabase:upsertMatch', async (_, tournamentId, matchData) => {
  if (!currentFederation?.id) {
    log('ERROR', 'upsertMatch: sem federacao ativa (login pendente?)');
    return 'permanent';
  }
  const id = stableMatchId(tournamentId, matchData);
  const row = {
    id, tournament_id: tournamentId, federation_id: currentFederation.id,
    match_num: matchData.num,
    draw_name: matchData.drawName || '', round: matchData.round || 1,
    round_name: matchData.roundName || '', player1: matchData.player1 || '',
    player2: matchData.player2 || '', court: matchData.court || '',
    umpire: matchData.umpire || '', status: matchData.status || 'Em Quadra',
    updated_at: new Date().toISOString()
  };
  const delays = [0, 1000, 3000];
  let lastErr = null;
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt] > 0) await new Promise(r => setTimeout(r, delays[attempt]));
    try {
      const { error } = await supabase.from('live_matches').upsert(row, { onConflict: 'id' });
      if (error) throw error;
      log('INFO', 'Supabase match upserted' + (attempt > 0 ? ' (retry ' + attempt + ')' : '') + ':', id);
      return 'ok';
    } catch (e) {
      lastErr = e;
      if (!_isTransientError(e)) { log('ERROR', 'Supabase upsertMatch (permanente):', e.message); return 'permanent'; }
      log('WARN', 'Supabase upsertMatch (tentativa ' + (attempt + 1) + ' falhou):', e.message);
    }
  }
  log('ERROR', 'Supabase upsertMatch: todas as tentativas falharam:', lastErr?.message);
  return 'network';
});

// Finaliza match pelo Planner: replica o fluxo que o Referee faz ao confirmar vencedor
// (UPDATE live_matches.status='Finalizada' + UPSERT live_scores com winner/final_score),
// pra que o site Ao Vivo e o Referee parem de mostrar o jogo, e ele entre no histórico
// "Partidas Finalizadas" do site.
ipcMain.handle('supabase:finalizeMatch', async (_, tournamentId, matchData, scoreData) => {
  try {
    if (!currentFederation?.id) {
      log('ERROR', 'finalizeMatch: sem federacao ativa (login pendente?)');
      return false;
    }
    const id = stableMatchId(tournamentId, matchData);
    log('INFO', 'Finalizing match (planner):', id);

    // 1. Confere se o jogo existe em live_matches (WO/DSQ podem finalizar jogo que nunca foi pra quadra)
    const { data: existing, error: selErr } = await supabase.from('live_matches').select('id').eq('id', id).maybeSingle();
    if (selErr) {
      log('ERROR', 'finalizeMatch select live_matches:', selErr.message);
      if (isNetworkError(selErr)) return false;
    }
    if (existing) {
      // 2. UPSERT live_scores com winner + final_score (mesmo shape que o Referee usa)
      const scoreRow = {
        match_id: id,
        tournament_id: tournamentId,
        federation_id: currentFederation.id,
        current_set: scoreData?.current_set ?? 1,
        score_p1: scoreData?.score_p1 ?? 0,
        score_p2: scoreData?.score_p2 ?? 0,
        sets_p1: scoreData?.sets_p1 || [],
        sets_p2: scoreData?.sets_p2 || [],
        sets_won_p1: scoreData?.sets_won_p1 ?? 0,
        sets_won_p2: scoreData?.sets_won_p2 ?? 0,
        winner: scoreData?.winner ?? null,
        final_score: scoreData?.final_score || '',
        umpire_name: matchData.umpire || '',
        updated_at: new Date().toISOString(),
      };
      const { error: scoreErr } = await supabase.from('live_scores').upsert(scoreRow, { onConflict: 'match_id' });
      if (scoreErr) {
        log('ERROR', 'finalizeMatch live_scores:', scoreErr.message);
        if (isNetworkError(scoreErr)) return false;
      }
      // 3. UPDATE live_matches.status='Finalizada'
      const { error: matchErr } = await supabase.from('live_matches')
        .update({ status: 'Finalizada', umpire: matchData.umpire || '', updated_at: new Date().toISOString() })
        .eq('id', id);
      if (matchErr) {
        log('ERROR', 'finalizeMatch live_matches:', matchErr.message);
        if (isNetworkError(matchErr)) return false;
      }
    } else {
      log('INFO', 'finalizeMatch: live_matches inexistente, skip (jogo não passou por quadra)');
    }
    return true;
  } catch(e) { log('ERROR', 'Supabase finalizeMatch:', e.message); return false; }
});

// Retorna 'ok' | 'network' | 'permanent'
ipcMain.handle('supabase:removeFromCourt', async (_, tournamentId, matchData) => {
  const id = typeof matchData === 'object' ? stableMatchId(tournamentId, matchData) : `${tournamentId}_${matchData}`;
  log('INFO', 'Removing match from court:', id);
  const delays = [0, 1000, 3000];
  let lastErr = null;
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt] > 0) await new Promise(r => setTimeout(r, delays[attempt]));
    try {
      const { error: scoreErr } = await supabase.from('live_scores').delete().eq('match_id', id);
      if (scoreErr && !_isTransientError(scoreErr)) throw scoreErr;
      const { error: matchErr } = await supabase.from('live_matches').delete().eq('id', id);
      if (matchErr) throw matchErr;
      log('INFO', 'Supabase match removed' + (attempt > 0 ? ' (retry ' + attempt + ')' : '') + ':', id);
      return 'ok';
    } catch (e) {
      lastErr = e;
      if (!_isTransientError(e)) { log('ERROR', 'Supabase removeFromCourt (permanente):', e.message); return 'permanent'; }
      log('WARN', 'Supabase removeFromCourt (tentativa ' + (attempt + 1) + ' falhou):', e.message);
    }
  }
  log('ERROR', 'Supabase removeFromCourt: todas as tentativas falharam:', lastErr?.message);
  return 'network';
});

let pollingInterval = null;
let lastPollData = {};
let realtimeRetryInterval = null;

// === RECONCILIATION WORKER (v3.97) ===
// A cada 30s, se ha matches Em Quadra "registrados" pelo renderer, faz SELECT
// em live_matches por IDs especificos pra detectar divergencias (ex: jogo
// foi colocado em quadra mas upsert falhou silenciosamente — fica fora de sync).
// Renderer envia a lista de Em Quadra via supabase:registerEmQuadra.
let reconcileInterval = null;
let _emQuadraIds = new Set(); // IDs estaveis dos matches Em Quadra (do renderer)
let _reconcileTournamentId = null;

ipcMain.handle('supabase:registerEmQuadra', async (_, tournamentId, ids) => {
  _reconcileTournamentId = tournamentId;
  _emQuadraIds = new Set(Array.isArray(ids) ? ids : []);
  if (!_emQuadraIds.size) {
    if (reconcileInterval) { clearInterval(reconcileInterval); reconcileInterval = null; log('INFO', 'Reconcile parado (0 jogos em quadra)'); }
    return true;
  }
  if (!reconcileInterval) {
    log('INFO', 'Reconcile iniciado (interval 30s)');
    const runReconcile = createSingleFlight(async () => {
      if (!_emQuadraIds.size || !_reconcileTournamentId) return;
      try {
        const ids = [..._emQuadraIds];
        const { data, error } = await supabase.from('live_matches')
          .select('id,status').in('id', ids);
        if (error) { log('WARN', 'Reconcile select falhou:', error.message); return; }
        const found = new Map((data || []).map(r => [r.id, r.status]));
        const missing = ids.filter(id => !found.has(id));
        const wrongStatus = ids.filter(id => found.has(id) && found.get(id) !== 'Em Quadra');
        if (missing.length || wrongStatus.length) {
          log('WARN', 'Reconcile divergencia:', JSON.stringify({ missing, wrongStatus }));
          // wrongStatus pode ser o REFEREE que finalizou o jogo enquanto o local
          // ainda esta Em Quadra. Nesse caso ADOTA o resultado (re-envia o score
          // final pro renderer) em vez de re-upsertar Em Quadra por cima — antes
          // isso revertia a finalizacao do arbitro no site/referee.
          let staleWrong = wrongStatus;
          if (wrongStatus.length) {
            try {
              const { data: scores } = await supabase.from('live_scores')
                .select('*').in('match_id', wrongStatus);
              // final = vencedor + final_score; o "Sem jogo" (ambos ausentes) vem sem vencedor
              const finished = new Map((scores || []).filter(s => s.final_score && (s.winner || /^sem jogo$/i.test(String(s.final_score).trim()))).map(s => [s.match_id, s]));
              staleWrong = wrongStatus.filter(id => !finished.has(id));
              finished.forEach(s => {
                log('INFO', 'Reconcile: adotando resultado do referee p/', s.match_id);
                if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('supabase:scoreUpdate', s);
              });
            } catch (e) { log('WARN', 'Reconcile adote-resultado falhou:', e.message); }
          }
          // Notificar renderer pra re-sincronizar (re-emite supabaseUpsertMatch)
          if ((missing.length || staleWrong.length) && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('supabase:reconcile-needed', { missing, wrongStatus: staleWrong });
          }
        }
      } catch (e) { log('WARN', 'Reconcile erro:', e.message); }
    });
    reconcileInterval = setInterval(runReconcile, 30000);
  }
  return true;
});

// === AUTH IPC ===
function hydrateOfflineAuthCache() {
  if (HAS_SERVICE_ROLE) {
    currentOrganizer = { email: 'admin@local', name: 'Admin (service_role)', role: 'super_admin', active: true, federation_id: null };
    const cached = readOfflineAuthCache(AUTH_CACHE_FILE);
    if (cached?.federation?.id) currentFederation = cached.federation;
    return true;
  }
  if (!hasPersistedAuthSession(SESSION_FILE)) return false;
  const cached = readOfflineAuthCache(AUTH_CACHE_FILE);
  if (!cached) return false;
  currentAuthUser = cached.user;
  currentOrganizer = cached.organizer;
  currentFederation = cached.federation;
  log('INFO', 'Sessao restaurada do cache offline:', cached.user.email, '| federacao:', cached.federation.slug || 'NENHUMA');
  return true;
}

async function refreshOrganizerStatus() {
  const cached = (currentOrganizer && currentFederation)
    ? { user: currentAuthUser, organizer: currentOrganizer, federation: currentFederation }
    : readOfflineAuthCache(AUTH_CACHE_FILE);

  if (HAS_SERVICE_ROLE) {
    currentOrganizer = { email: 'admin@local', name: 'Admin (service_role)', role: 'super_admin', active: true, federation_id: null };
    const fed = await getDefaultFederation();
    currentFederation = fed || cached?.federation || null;
    if (currentFederation) {
      writeOfflineAuthCache(AUTH_CACHE_FILE, {
        user: { id: 'admin-local', email: 'admin@local' },
        organizer: currentOrganizer,
        federation: currentFederation,
      });
    }
    return currentOrganizer;
  }
  if (!currentAuthUser?.email) { currentOrganizer = null; currentFederation = null; return null; }
  const hadAuthBefore = Boolean(currentOrganizer && currentFederation);
  try {
    const { data, error } = await supabase.from('organizers')
      .select('email,name,role,active,federation_id')
      .eq('email', currentAuthUser.email.toLowerCase())
      .maybeSingle();

    const resolution = resolveOrganizerRefreshResult({ cached, queryData: data, queryError: error });
    if (resolution.status === 'network-error' || resolution.status === 'query-error') {
      log('WARN', 'organizers lookup offline/erro:', error?.message || resolution.status, '— mantendo cache:', resolution.keepCache);
      currentOrganizer = resolution.organizer;
      currentFederation = resolution.federation;
      return currentOrganizer;
    }
    if (resolution.status === 'unauthorized') {
      clearOfflineAuthCache(AUTH_CACHE_FILE);
      currentOrganizer = null;
      currentFederation = null;
      if (hadAuthBefore && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('auth:signed-out');
      }
      return null;
    }

    currentOrganizer = data;
    // Resolver federacao efetiva: super_admin usa FABD como default; demais usam a propria
    let resolvedFed = null;
    if (data.role === 'super_admin') {
      resolvedFed = await getDefaultFederation();
    } else if (data.federation_id) {
      const { data: fed } = await supabase.from('federations').select('id,slug,name,short_name,logo_url,primary_color').eq('id', data.federation_id).maybeSingle();
      resolvedFed = fed || null;
    }
    currentFederation = resolvedFed || cached?.federation || null;
    if (currentOrganizer && currentFederation) {
      writeOfflineAuthCache(AUTH_CACHE_FILE, {
        user: currentAuthUser,
        organizer: currentOrganizer,
        federation: currentFederation,
      });
    }
    log('INFO', 'Organizador autenticado:', data.email, '| federacao:', currentFederation?.slug || 'NENHUMA');
    // Atualiza last_login_at (best-effort)
    supabase.from('organizers').update({ last_login_at: new Date().toISOString() }).eq('email', currentAuthUser.email.toLowerCase()).then(() => {}, () => {});
    return data;
  } catch (e) {
    const resolution = resolveOrganizerRefreshResult({ cached, thrownError: e });
    log('WARN', 'refreshOrganizerStatus erro:', e.message, '— mantendo cache:', resolution.keepCache);
    currentOrganizer = resolution.organizer;
    currentFederation = resolution.federation;
    return currentOrganizer;
  }
}

// Boot: tenta restaurar sessao persistida
async function restoreAuthSession() {
  if (HAS_SERVICE_ROLE) {
    await refreshOrganizerStatus();
    return;
  }
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (session?.user) {
      currentAuthUser = { id: session.user.id, email: session.user.email };
      await refreshOrganizerStatus();
      log('INFO', 'Sessao restaurada:', session.user.email, 'organizador:', !!currentOrganizer);
    } else if (currentOrganizer && currentFederation) {
      log('INFO', 'Sem internet para renovar sessao no boot — mantendo cache offline:', currentAuthUser?.email);
    }
  } catch (e) { log('ERROR', 'restoreAuthSession:', e.message); }
}

// Listener de auth — captura refresh silencioso e logout (v3.97).
// TOKEN_REFRESHED: atualiza currentAuthUser sem deslogar — antes, refresh
//   ocorria mas variaveis em memoria ficavam stale → queries falhavam apos exp.
// SIGNED_OUT: token revogado/refresh falhou → limpa state e notifica renderer
//   pra mostrar tela de login antes que upsertMatch comece a falhar silently.
function setupAuthListener() {
  if (HAS_SERVICE_ROLE) return;
  supabase.auth.onAuthStateChange(async (event, session) => {
    log('INFO', 'auth event:', event, '| user:', session?.user?.email || '(none)');
    if ((event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') && session?.user) {
      currentAuthUser = { id: session.user.id, email: session.user.email };
      if (!currentOrganizer || !currentFederation) {
        await refreshOrganizerStatus();
      }
    } else if (event === 'USER_UPDATED' && session?.user) {
      currentAuthUser = { id: session.user.id, email: session.user.email };
      await refreshOrganizerStatus();
    } else if (event === 'SIGNED_OUT') {
      clearOfflineAuthCache(AUTH_CACHE_FILE);
      currentAuthUser = null;
      currentOrganizer = null;
      currentFederation = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('auth:signed-out');
      }
    }
  });
}

ipcMain.handle('auth:status', async () => ({
  hasServiceRole: HAS_SERVICE_ROLE,
  user: currentAuthUser,
  organizer: currentOrganizer,
  federation: currentFederation,
  isAuthorized: !!currentOrganizer && !!currentFederation
}));

ipcMain.handle('auth:sendOtp', async (_, email) => {
  if (HAS_SERVICE_ROLE) return { ok: true, skipped: true };
  if (!email || !email.includes('@')) return { ok: false, error: 'Email invalido' };
  try {
    const { error } = await supabase.auth.signInWithOtp({
      email: email.trim().toLowerCase(),
      options: { shouldCreateUser: true }
    });
    if (error) return { ok: false, error: error.message };
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('auth:verifyOtp', async (_, email, token) => {
  if (HAS_SERVICE_ROLE) return { ok: true, skipped: true };
  if (!email || !token) return { ok: false, error: 'Email e codigo obrigatorios' };
  try {
    const { data, error } = await supabase.auth.verifyOtp({
      email: email.trim().toLowerCase(),
      token: String(token).trim(),
      type: 'email'
    });
    if (error) return { ok: false, error: error.message };
    if (!data?.session?.user) return { ok: false, error: 'Sessao nao retornada' };
    currentAuthUser = { id: data.session.user.id, email: data.session.user.email };
    const org = await refreshOrganizerStatus();
    if (!org) {
      // Email autenticado mas nao esta em organizers -> bloquear
      await supabase.auth.signOut();
      currentAuthUser = null;
      return { ok: false, error: 'Email nao autorizado. Solicite acesso a um administrador.' };
    }
    return { ok: true, user: currentAuthUser, organizer: currentOrganizer };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('auth:signOut', async () => {
  try { await supabase.auth.signOut(); } catch (e) {}
  clearOfflineAuthCache(AUTH_CACHE_FILE);
  currentAuthUser = null;
  currentOrganizer = null;
  currentFederation = null;
  return { ok: true };
});

// Legacy IPC mantido para compatibilidade
ipcMain.handle('supabase:isOrganizer', () => HAS_SERVICE_ROLE || !!currentOrganizer);

// === IPC: Federacoes (lista) ===
ipcMain.handle('federations:list', async () => {
  try {
    const { data, error } = await supabase.from('federations').select('id,slug,name,short_name,state,city,active,logo_url').order('short_name');
    if (error) throw error;
    return { ok: true, federations: data || [] };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Re-valida a sessao Supabase (forca refresh do JWT se proximo de expirar).
// Operacoes RLS-sensitive devem chamar isto antes pra evitar silent-deny.
async function ensureFreshSession() {
  if (HAS_SERVICE_ROLE) return true;
  try {
    const { data: { session }, error } = await supabase.auth.getSession();
    if (error || !session) { log('WARN', 'ensureFreshSession: sem sessao'); return false; }
    // Re-aplicar a session forca o supabase-js a usar o JWT no proximo request
    await supabase.auth.setSession({
      access_token: session.access_token,
      refresh_token: session.refresh_token
    });
    return true;
  } catch (e) { log('ERROR', 'ensureFreshSession:', e.message); return false; }
}

// Upload de logo da federacao (chamado pelo renderer com ArrayBuffer + mimeType)
ipcMain.handle('federations:uploadLogo', async (_, arrayBuffer, mimeType) => {
  try {
    if (!currentOrganizer || !['super_admin','admin'].includes(currentOrganizer.role)) {
      return { ok: false, error: 'Apenas admin/super_admin pode fazer upload' };
    }
    if (!currentFederation?.id || !currentFederation?.slug) return { ok: false, error: 'Federacao nao definida' };
    await ensureFreshSession();
    const buffer = Buffer.from(arrayBuffer);
    if (buffer.length > 2 * 1024 * 1024) return { ok: false, error: 'Arquivo maior que 2MB' };
    const extMap = { 'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp', 'image/svg+xml':'svg' };
    const ext = extMap[mimeType];
    if (!ext) return { ok: false, error: 'Formato invalido (use PNG, JPG, WebP ou SVG)' };
    // Remove arquivos antigos desta federacao (pode haver .png e .jpg antigos)
    try {
      const { data: existing } = await supabase.storage.from('federation-logos').list(currentFederation.slug);
      if (existing?.length) {
        const paths = existing.map(f => `${currentFederation.slug}/${f.name}`);
        await supabase.storage.from('federation-logos').remove(paths);
      }
    } catch (e) { /* se falhar remocao, ignora */ }
    const storagePath = `${currentFederation.slug}/logo.${ext}`;
    const { error: upErr } = await supabase.storage.from('federation-logos').upload(storagePath, buffer, {
      contentType: mimeType, upsert: true, cacheControl: '3600'
    });
    if (upErr) throw upErr;
    // Adiciona cache-buster na URL pra forcar refresh
    const { data: urlData } = supabase.storage.from('federation-logos').getPublicUrl(storagePath);
    const publicUrl = `${urlData.publicUrl}?v=${Date.now()}`;
    // .select() apos .update() retorna rows afetadas — RLS silent-deny retorna 0 rows sem error
    const { data: updated, error: updErr } = await supabase
      .from('federations')
      .update({ logo_url: publicUrl })
      .eq('id', currentFederation.id)
      .select('id,logo_url');
    if (updErr) throw updErr;
    if (!updated || updated.length === 0) {
      throw new Error('UPDATE federations bloqueado por RLS (sessao nao reconhecida como super_admin/admin). Faca logout e login novamente.');
    }
    currentFederation.logo_url = publicUrl;
    log('INFO', 'Logo upload OK:', storagePath, 'rows:', updated.length);
    return { ok: true, url: publicUrl };
  } catch (e) { log('ERROR', 'uploadLogo:', e.message); return { ok: false, error: e.message }; }
});

ipcMain.handle('federations:removeLogo', async () => {
  try {
    if (!currentOrganizer || !['super_admin','admin'].includes(currentOrganizer.role)) {
      return { ok: false, error: 'Apenas admin/super_admin' };
    }
    if (!currentFederation?.id || !currentFederation?.slug) return { ok: false, error: 'Federacao nao definida' };
    await ensureFreshSession();
    try {
      const { data: existing } = await supabase.storage.from('federation-logos').list(currentFederation.slug);
      if (existing?.length) {
        const paths = existing.map(f => `${currentFederation.slug}/${f.name}`);
        await supabase.storage.from('federation-logos').remove(paths);
      }
    } catch (e) { log('WARN', 'removeLogo storage:', e.message); }
    const { data: updated, error: updErr } = await supabase
      .from('federations')
      .update({ logo_url: null })
      .eq('id', currentFederation.id)
      .select('id,logo_url');
    if (updErr) throw updErr;
    if (!updated || updated.length === 0) {
      throw new Error('UPDATE bloqueado por RLS — refaca login');
    }
    currentFederation.logo_url = null;
    return { ok: true };
  } catch (e) { log('ERROR', 'removeLogo:', e.message); return { ok: false, error: e.message }; }
});

// === IPC: Organizadores (CRUD pela federacao do admin/super_admin) ===
ipcMain.handle('organizers:list', async (_, federationId) => {
  try {
    const fid = federationId || currentFederation?.id;
    if (!fid) return { ok: false, error: 'Federacao nao definida' };
    const { data, error } = await supabase.from('organizers')
      .select('email,name,role,active,federation_id,created_at,last_login_at')
      .eq('federation_id', fid)
      .order('email');
    if (error) throw error;
    return { ok: true, organizers: data || [] };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('organizers:add', async (_, payload) => {
  try {
    if (!currentOrganizer) return { ok: false, error: 'Login necessario' };
    if (currentOrganizer.role !== 'admin' && currentOrganizer.role !== 'super_admin') {
      return { ok: false, error: 'Apenas admin/super_admin pode adicionar organizadores' };
    }
    const email = (payload?.email || '').trim().toLowerCase();
    const name = (payload?.name || '').trim();
    const role = ['admin','organizer'].includes(payload?.role) ? payload.role : 'organizer';
    const fid = payload?.federation_id || currentOrganizer.federation_id || currentFederation?.id;
    if (!email || !email.includes('@') || !name) return { ok: false, error: 'Email e nome obrigatorios' };
    if (!fid) return { ok: false, error: 'Federacao nao definida' };
    // Admin de federacao so pode adicionar na propria federacao (RLS reforca)
    if (currentOrganizer.role === 'admin' && fid !== currentOrganizer.federation_id) {
      return { ok: false, error: 'Voce so pode adicionar organizadores na sua federacao' };
    }
    // R2: .select('email') para validar que INSERT passou RLS (0 rows sem erro = silent deny).
    const { data, error } = await supabase.from('organizers').insert({
      email, name, role, federation_id: fid, active: true
    }).select('email');
    if (error) {
      if (error.code === '23505') return { ok: false, error: 'Email ja cadastrado' };
      throw error;
    }
    if (!data || data.length === 0) {
      return { ok: false, error: 'RLS bloqueou insert — sem permissao para esta federacao' };
    }
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('organizers:update', async (_, email, patch) => {
  try {
    if (!currentOrganizer) return { ok: false, error: 'Login necessario' };
    if (currentOrganizer.role !== 'admin' && currentOrganizer.role !== 'super_admin') {
      return { ok: false, error: 'Apenas admin/super_admin' };
    }
    const safePatch = {};
    if (typeof patch?.active === 'boolean') safePatch.active = patch.active;
    if (typeof patch?.name === 'string') safePatch.name = patch.name.trim();
    if (['organizer','admin'].includes(patch?.role)) safePatch.role = patch.role;
    if (currentOrganizer.role === 'super_admin' && patch?.federation_id !== undefined) {
      safePatch.federation_id = patch.federation_id;
    }
    // R1: .select('email') para detectar RLS silent-deny (0 rows afetadas sem erro).
    const { data, error } = await supabase.from('organizers')
      .update(safePatch).eq('email', email.toLowerCase()).select('email');
    if (error) throw error;
    if (!data || data.length === 0) {
      return { ok: false, error: 'Nenhuma linha atualizada (organizador inexistente ou RLS bloqueou)' };
    }
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Aba Configuracoes > Eventos: listar torneios publicados no site ao vivo
ipcMain.handle('supabase:listLiveTournaments', async () => {
  try {
    if (!currentFederation?.id) return { ok: false, error: 'Login necessario' };
    const { data, error } = await supabase.from('tournaments')
      .select('id,name,updated_at')
      .eq('federation_id', currentFederation.id)
      .order('updated_at', { ascending: false });
    if (error) throw error;
    return { ok: true, tournaments: data || [] };
  } catch (e) { log('ERROR', 'listLiveTournaments:', e.message); return { ok: false, error: e.message }; }
});

// Fechar evento do site ao vivo: remove tournament + live_matches + live_scores.
// Reabrir o torneio no Planner re-publica (upsert normal do fluxo existente).
ipcMain.handle('supabase:closeLiveEvent', async (_, tournamentId) => {
  try {
    if (!currentFederation?.id) return { ok: false, error: 'Login necessario' };
    const tid = String(tournamentId);
    await supabase.from('live_scores').delete().eq('tournament_id', tid);
    await supabase.from('live_matches').delete().eq('tournament_id', tid);
    const { error } = await supabase.from('tournaments').delete()
      .eq('id', tid).eq('federation_id', currentFederation.id);
    if (error) throw error;
    log('INFO', 'Evento fechado no site ao vivo:', tid);
    return { ok: true };
  } catch (e) { log('ERROR', 'closeLiveEvent:', e.message); return { ok: false, error: e.message }; }
});

ipcMain.handle('organizers:remove', async (_, email) => {
  try {
    if (!currentOrganizer) return { ok: false, error: 'Login necessario' };
    if (currentOrganizer.role !== 'admin' && currentOrganizer.role !== 'super_admin') {
      return { ok: false, error: 'Apenas admin/super_admin' };
    }
    if (email.toLowerCase() === currentOrganizer.email?.toLowerCase()) {
      return { ok: false, error: 'Voce nao pode remover seu proprio acesso' };
    }
    const { error } = await supabase.from('organizers').delete().eq('email', email.toLowerCase());
    if (error) throw error;
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// O que esta com os arbitros (live_matches + live_scores do torneio). So
// leitura: ao abrir o torneio o renderer recupera jogos em quadra e resultados
// (live-recovery.js). Substitui o supabase:cleanup, que apagava tudo isso
// quando o local nao tinha jogo em quadra. 3 tentativas: internet de ginasio cai.
ipcMain.handle('supabase:getLiveState', async (_, tournamentId) => {
  const delays = [0, 1500];
  let lastErr = null;
  for (const delay of delays) {
    if (delay) await new Promise(r => setTimeout(r, delay));
    try {
      const [lm, ls] = await Promise.all([
        supabase.from('live_matches').select('id,status,court,umpire,created_at,updated_at').eq('tournament_id', tournamentId),
        supabase.from('live_scores').select('*').eq('tournament_id', tournamentId)
      ]);
      if (lm.error) throw lm.error;
      if (ls.error) throw ls.error;
      return { ok: true, matches: lm.data || [], scores: ls.data || [] };
    } catch (e) {
      lastErr = e;
      if (!_isTransientError(e)) break;
    }
  }
  log('WARN', 'getLiveState falhou:', lastErr?.message);
  return { ok: false, error: lastErr?.message || 'erro desconhecido' };
});

// Ao abrir o torneio: devolve ao site os jogos finalizados que faltam em
// live_matches/live_scores (live-history.js escolhe quais). ignoreDuplicates
// = ON CONFLICT DO NOTHING: nunca pisa no que ja esta la (o arbitro manda).
// updated_at = hora do fim do jogo: o site ordena "Partidas Finalizadas" por ele.
ipcMain.handle('supabase:republishHistory', async (_, tournamentId, entries) => {
  if (!entries?.length) return { ok: true, count: 0 };
  if (!currentFederation?.id) {
    log('ERROR', 'republishHistory: sem federacao ativa (login pendente?)');
    return { ok: false, error: 'sem federacao ativa' };
  }
  const now = new Date().toISOString();
  const matchRows = [], scoreRows = [];
  for (const { match, score } of entries) {
    const id = stableMatchId(tournamentId, match);
    const at = match.finishedAt || now;
    matchRows.push({
      id, tournament_id: tournamentId, federation_id: currentFederation.id,
      match_num: match.num,
      draw_name: match.drawName || '', round: match.round || 1,
      round_name: match.roundName || '', player1: match.player1 || '',
      player2: match.player2 || '', court: match.court || '',
      umpire: match.umpire || '', status: 'Finalizada',
      created_at: match.startedAt || at, updated_at: at
    });
    scoreRows.push({ ...score, match_id: id, tournament_id: tournamentId, federation_id: currentFederation.id, updated_at: at });
  }
  const delays = [0, 2000, 5000];
  let lastErr = null;
  for (const delay of delays) {
    if (delay) await new Promise(r => setTimeout(r, delay));
    try {
      const lm = await supabase.from('live_matches').upsert(matchRows, { onConflict: 'id', ignoreDuplicates: true });
      if (lm.error) throw lm.error;
      const ls = await supabase.from('live_scores').upsert(scoreRows, { onConflict: 'match_id', ignoreDuplicates: true });
      if (ls.error) throw ls.error;
      log('INFO', `Historico do site: ${entries.length} jogo(s) finalizado(s) devolvido(s)`);
      return { ok: true, count: entries.length };
    } catch (e) {
      lastErr = e;
      if (!_isTransientError(e)) break;
    }
  }
  log('WARN', 'republishHistory falhou:', lastErr?.message);
  return { ok: false, error: lastErr?.message || 'erro desconhecido' };
});

ipcMain.handle('supabase:subscribe', async (_, tournamentId) => {
  try {
    // Parar polling e retry anteriores
    if (pollingInterval) { clearInterval(pollingInterval); pollingInterval = null; }
    if (realtimeRetryInterval) { clearInterval(realtimeRetryInterval); realtimeRetryInterval = null; }
    lastPollData = {};

    // Tentar Realtime primeiro
    if (realtimeChannel) { supabase.removeChannel(realtimeChannel); realtimeChannel = null; }
    realtimeChannel = supabase.channel(`scores_${tournamentId}`)
      .on('postgres_changes', { event: '*', schema: DB_SCHEMA, table: 'live_scores', filter: `tournament_id=eq.${tournamentId}` },
        (payload) => {
          log('INFO', 'Realtime score update:', JSON.stringify(payload.new?.match_id));
          if (mainWindow && !mainWindow.isDestroyed() && payload && payload.new) {
            mainWindow.webContents.send('supabase:scoreUpdate', payload.new);
          }
        })
      .subscribe((status) => {
        log('INFO', 'Realtime status:', status);
        if (status === 'SUBSCRIBED') {
          // Realtime funcionou, parar polling se estiver rodando
          if (pollingInterval) { clearInterval(pollingInterval); pollingInterval = null; log('INFO', 'Polling parado (Realtime ativo)'); }
        }
        if (status === 'TIMED_OUT' || status === 'CHANNEL_ERROR') {
          // Fallback: usar polling a cada 3 segundos (sem empilhar requisicoes)
          if (!pollingInterval) {
            log('INFO', 'Realtime indisponivel, usando polling (3s)');
            const runPoll = createSingleFlight(async () => {
              try {
                const { data } = await supabase.from('live_scores').select('*').eq('tournament_id', tournamentId);
                if (data) {
                  data.forEach(row => {
                    const key = row.match_id;
                    const prev = lastPollData[key];
                    if (!prev || prev.updated_at !== row.updated_at || prev.score_p1 !== row.score_p1 || prev.score_p2 !== row.score_p2 || prev.winner !== row.winner) {
                      lastPollData[key] = row;
                      if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('supabase:scoreUpdate', row);
                      }
                    }
                  });
                }
              } catch(e) { /* silencioso */ }
            });
            pollingInterval = setInterval(runPoll, 3000);
          }
          // Tentar reconectar realtime a cada 30s
          if (!realtimeRetryInterval) {
            realtimeRetryInterval = setInterval(() => {
              log('INFO', 'Tentando reconectar Realtime...');
              if (realtimeChannel) { supabase.removeChannel(realtimeChannel); realtimeChannel = null; }
              realtimeChannel = supabase.channel(`scores_retry_${tournamentId}_${Date.now()}`)
                .on('postgres_changes', { event: '*', schema: DB_SCHEMA, table: 'live_scores', filter: `tournament_id=eq.${tournamentId}` },
                  (payload) => {
                    log('INFO', 'Realtime score update:', JSON.stringify(payload.new?.match_id));
                    if (mainWindow && !mainWindow.isDestroyed() && payload && payload.new) {
                      mainWindow.webContents.send('supabase:scoreUpdate', payload.new);
                    }
                  })
                .subscribe((retryStatus) => {
                  log('INFO', 'Realtime retry status:', retryStatus);
                  if (retryStatus === 'SUBSCRIBED') {
                    log('INFO', 'Realtime reconectado! Parando polling.');
                    if (pollingInterval) { clearInterval(pollingInterval); pollingInterval = null; }
                    if (realtimeRetryInterval) { clearInterval(realtimeRetryInterval); realtimeRetryInterval = null; }
                  }
                });
            }, 30000);
          }
        }
      });
    return true;
  } catch(e) { log('ERROR', 'Supabase subscribe:', e.message); return false; }
});

ipcMain.handle('supabase:unsubscribe', async () => {
  if (realtimeChannel) { supabase.removeChannel(realtimeChannel); realtimeChannel = null; }
  if (pollingInterval) { clearInterval(pollingInterval); pollingInterval = null; }
  if (realtimeRetryInterval) { clearInterval(realtimeRetryInterval); realtimeRetryInterval = null; }
  lastPollData = {};
  return true;
});

ipcMain.handle('supabase:getReferees', async () => {
  try {
    if (!currentOrganizer) { log('WARN', 'getReferees: sem login'); return []; }
    // Super_admin ve todos; outros so da propria federacao
    let q = supabase.from('referees').select('*').order('created_at', { ascending: false });
    if (currentOrganizer.role !== 'super_admin' && currentFederation?.id) {
      q = q.eq('federation_id', currentFederation.id);
    }
    const { data, error } = await q;
    if (error) throw error;
    return data || [];
  } catch(e) { log('ERROR', 'getReferees:', e.message); return []; }
});

ipcMain.handle('supabase:updateRefereeStatus', async (_, id, status) => {
  try {
    if (!currentOrganizer) { log('WARN', 'updateRefereeStatus: sem login'); return false; }
    if (!['admin','super_admin'].includes(currentOrganizer.role)) {
      log('WARN', 'updateRefereeStatus: role insuficiente:', currentOrganizer.role);
      return false;
    }
    // Admin de federacao so pode atualizar arbitros da propria federacao
    // RLS reforca server-side, mas validamos client-side tambem para feedback rapido
    if (currentOrganizer.role === 'admin' && currentFederation?.id) {
      const { data: ref } = await supabase.from('referees').select('federation_id').eq('id', id).maybeSingle();
      if (ref && ref.federation_id && ref.federation_id !== currentFederation.id) {
        log('WARN', 'updateRefereeStatus: arbitro de outra federacao');
        return false;
      }
    }
    const { error } = await supabase.from('referees').update({ status, updated_at: new Date().toISOString() }).eq('id', id);
    if (error) throw error;
    return true;
  } catch(e) { log('ERROR', 'updateRefereeStatus:', e.message); return false; }
});

ipcMain.handle('supabase:getRefereeByName', async (_, refereeId) => {
  try {
    if (!refereeId) return null;
    const { data } = await supabase.from('referees').select('name').eq('id', refereeId).single();
    return data?.name || null;
  } catch(e) { return null; }
});
