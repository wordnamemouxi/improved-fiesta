/**
 * 某昔专线 · 一起听音乐 & 歌词剪辑小米闹铃插件
 * v0.3.1 — 暗色胶片风极简客户端 · 纠缠耳机线 · 写实黑胶唱臂 · 悬浮缩小 · 可选独立API · 长期记忆联动 · 纯懒加载隔离
 *
 * 核心特性：
 * 1. 分角色独立开关、独立永久歌单（点红心常驻，永不清除）、独立听歌记忆、独立闹铃记录、独立距离（默认 520km）。
 * 2. 未点红心的临时听歌 2 小时后自动清理播放状态，但保留听歌与闹铃记忆，并可自动写入角色长期记忆（memoryRepository）。
 * 3. 仿胶片暗色客户端界面：左上角纯图标缩小（悬浮条 / 迷你唱片球）、双真实头像 + 纠缠耳机线 + 520km、写实黑胶与自动落针唱臂、可更换背景图与唱片封面、实时滚动歌词。
 * 4. 正在一起听时角色实时知情（歌名、进度、当前歌词、距离、歌单与已设闹铃片段）；未播放时按宽松关键词（含思维链）触发，未命中 0 token。
 * 5. 搜歌/筛歌/副歌识别支持可选独立 AI API（留空自动沿用主 API）。
 * 6. 纯懒加载与存储隔离：未打开且未播放时不注入样式和 DOM、不打开本地音频库、不发网络请求；本地音频与自定义图片独立存 IndexedDB（mouxi_shared_music_db）。
 */
(function () {
    'use strict';

    if (window.__mouxiSharedMusicLoaded) return;
    window.__mouxiSharedMusicLoaded = true;

    const STATE_KEY = 'sharedMusicState';
    const LS_KEY = 'mouxi_shared_music_state';
    const IDB_NAME = 'mouxi_shared_music_db';
    const IDB_TRACK_STORE = 'local_tracks';
    const IDB_MEDIA_STORE = 'custom_media';
    const DEFAULT_SERVER_URL = 'https://qty-atomic-encouraging-mistakes.trycloudflare.com';
    const LEASE_MS = 2 * 60 * 60 * 1000;
    const DEFAULT_DISTANCE = '520km';
    const MAX_PLAYBACK_BYTES = 32 * 1024 * 1024;
    const MAX_LOCAL_UPLOAD_BYTES = 25 * 1024 * 1024;
    const MAX_IMAGE_UPLOAD_BYTES = 8 * 1024 * 1024;
    const MAX_CONTEXT_SCAN_MESSAGES = 8;
    const DEFAULT_TRIGGER_KEYWORDS = '歌,曲,唱,哼,铃,一首,这首,那首,哪首,几首,想听,听点,听下,听听,放点,放一,播点,播一,一起听,音乐,旋律,副歌,歌词,高潮,前奏,伴奏,单曲,循环,专辑,歌手,翻唱,原唱,切歌,歌单,点歌,闹钟,闹铃,叫醒,赖床,耳机,外放,音响,钢琴,吉他,电台,白噪音,助眠,网易云,qq音乐,汽水,bgm,ost,live,mv,music,song,playlist';

    const state = {
        masterEnabled: true,
        serverUrl: DEFAULT_SERVER_URL,
        token: '',
        autoSaveMemory: true,
        keywordTriggerEnabled: true,
        idleHintEnabled: false,
        triggerKeywords: DEFAULT_TRIGGER_KEYWORDS,
        musicApi: { url: '', key: '', model: '' },
        activeCharId: '',
        charConfigs: {}, // charId -> { enabled, distance, playlist[], listenedHistory[], alarmHistory[], memorySavedKeys[], currentTrack, sessionStatus, leaseExpiresAt }
        searchResults: [],
        currentLyrics: [],
        currentLyricsSongId: '',
        minimized: false,
        miniDocked: false,
        miniHidden: false,
        miniWasDragged: false,
        lyricsOpen: false,
        playMode: 'order', // 'order' | 'single' | 'shuffle'
        bgObjectUrl: '',
        isLightBg: false,
        coverObjectUrl: '',
        avatarFrame: 'simple',
        frameObjectUrl: ''
    };

    let audioEl = null;
    let currentObjectUrl = '';
    let playRequestSeq = 0;
    let hookedPrompt = false;
    let hookedHandleAi = false;
    let pendingAlarmAction = null;
    let idbPromise = null;
    let screenDomReady = false;

    const MODE_ORDER = 'order';
    const MODE_SINGLE = 'single';
    const MODE_SHUFFLE = 'shuffle';
    const MODE_ICONS = {
    order: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
    single: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/><text x="12" y="15.2" text-anchor="middle" font-size="8.5" font-weight="700" fill="currentColor" stroke="none">1</text></svg>',
    shuffle: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>'
  };
    const MODE_LABELS = { order: '顺序循环', single: '单曲循环', shuffle: '随机播放' };
    const ICON_PLAY = '<svg width="30" height="30" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>';
    const ICON_PAUSE = '<svg width="30" height="30" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1.2"/><rect x="14" y="4" width="4" height="16" rx="1.2"/></svg>';
    const ICON_PLAY_SM = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>';
    const ICON_PAUSE_SM = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';

    // ==================== 基础工具 ====================

    function cleanBaseUrl(url) {
        const raw = String(url || '').trim().replace(/\/+$/, '');
        if (!raw) return '';
        try {
            const parsed = new URL(raw);
            if (parsed.protocol !== 'https:') return '';
            if (parsed.username || parsed.password || parsed.search || parsed.hash) return '';
            const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
            return `${parsed.origin}${cleanPath}`;
        } catch (e) {
            return '';
        }
    }

    function esc(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function fmtSec(sec) {
        const s = Math.max(0, Math.floor(Number(sec) || 0));
        return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    }

    function parseTriggerKeywords(raw) {
        const text = typeof raw === 'string' && raw.trim() ? raw : DEFAULT_TRIGGER_KEYWORDS;
        const parts = text.split(/[\n,，、;；|]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
        return Array.from(new Set(parts));
    }

    function showToast(msg) {
        const el = document.getElementById('mm-toast');
        if (el) {
            el.textContent = String(msg || '');
            el.classList.add('show');
            clearTimeout(el._t);
            el._t = setTimeout(() => el.classList.remove('show'), 2000);
            return;
        }
        try {
            if (typeof showNotification === 'function') { showNotification(msg); return; }
        } catch (e) {}
    }

    // ==================== 角色读取 & 分角色配置 ====================

    function listAllCharacters() {
        try {
            if (typeof db !== 'undefined' && Array.isArray(db.characters)) return db.characters;
            if (Array.isArray(window.db?.characters)) return window.db.characters;
        } catch (e) {}
        return [];
    }

    function getActiveCharId() {
        try {
            if (typeof currentChatId !== 'undefined' && currentChatId) return String(currentChatId);
            if (window.currentChatId) return String(window.currentChatId);
        } catch (e) {}
        if (state.activeCharId) return String(state.activeCharId);
        const chars = listAllCharacters();
        if (chars.length) return String(chars[0].id);
        return 'default';
    }

    function getCharObj(charId) {
        const id = String(charId || getActiveCharId());
        const chars = listAllCharacters();
        return chars.find(c => String(c.id) === id) || null;
    }

    const CITY_COORDS = {
        '北京': [39.90, 116.40], '上海': [31.23, 121.47], '广州': [23.13, 113.26], '深圳': [22.54, 114.06],
        '杭州': [30.27, 120.15], '南京': [32.06, 118.80], '成都': [30.57, 104.07], '重庆': [29.56, 106.55],
        '武汉': [30.59, 114.31], '西安': [34.34, 108.94], '苏州': [31.30, 120.59], '天津': [39.08, 117.20],
        '长沙': [28.23, 112.94], '郑州': [34.75, 113.62], '青岛': [36.07, 120.38], '厦门': [24.48, 118.09],
        '大连': [38.91, 121.61], '沈阳': [41.80, 123.43], '哈尔滨': [45.80, 126.53], '昆明': [25.04, 102.71],
        '福州': [26.07, 119.30], '合肥': [31.82, 117.23], '济南': [36.65, 117.12], '香港': [22.32, 114.17],
        '台北': [25.03, 121.57], '东京': [35.68, 139.65], '首尔': [37.57, 126.98], '新加坡': [1.35, 103.82],
        '伦敦': [51.51, -0.13], '巴黎': [48.86, 2.35], '纽约': [40.71, -74.01], '洛杉矶': [34.05, -118.24],
        '悉尼': [-33.87, 151.21], '多伦多': [43.65, -79.38]
    };

    function haversineKm(a, b) {
        const toRad = d => (d * Math.PI) / 180;
        const dLat = toRad(b[0] - a[0]);
        const dLon = toRad(b[1] - a[1]);
        const lat1 = toRad(a[0]);
        const lat2 = toRad(b[0]);
        const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
        return Math.round(6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h))));
    }

    function estimateDistanceForChar(charId) {
        const ch = getCharObj(charId);
        if (!ch) return DEFAULT_DISTANCE;
        const myText = String(ch.myPersona || '');
        const charText = String(ch.persona || '');
        const combined = `${myText}\n${charText}`;
        // 1. 若人设明确写了距离（如“相隔 800km / 12公里”）
        const explicit = combined.match(/(?:距离|相隔|相距)\s*([0-9]+(?:\.[0-9]+)?)\s*(km|公里|千米)/i);
        if (explicit) return `${explicit[1]}km`;
        // 2. 分别提取我和角色人设里的城市做大致估算
        const cities = Object.keys(CITY_COORDS);
        const myCity = cities.find(c => myText.includes(c));
        const charCity = cities.find(c => charText.includes(c));
        if (myCity && charCity) {
            if (myCity === charCity) return '同城';
            const km = haversineKm(CITY_COORDS[myCity], CITY_COORDS[charCity]);
            return km > 0 ? `${km}km` : DEFAULT_DISTANCE;
        }
        return DEFAULT_DISTANCE;
    }

    function getCharConfig(charId) {
        const id = String(charId || getActiveCharId() || 'default');
        if (!state.charConfigs || typeof state.charConfigs !== 'object') state.charConfigs = {};
        if (!state.charConfigs[id]) {
            state.charConfigs[id] = {
                enabled: true,
                distance: DEFAULT_DISTANCE,
                playlist: [],
                listenedHistory: [],
                alarmHistory: [],
                memorySavedKeys: [],
                currentTrack: null,
                sessionStatus: 'closed',
                leaseExpiresAt: 0
            };
        }
        const cfg = state.charConfigs[id];
        if (typeof cfg.enabled !== 'boolean') cfg.enabled = true;
        if (typeof cfg.distance !== 'string' || !cfg.distance.trim()) cfg.distance = DEFAULT_DISTANCE;
        if (!Array.isArray(cfg.playlist)) cfg.playlist = [];
        if (!Array.isArray(cfg.listenedHistory)) cfg.listenedHistory = [];
        if (!Array.isArray(cfg.alarmHistory)) cfg.alarmHistory = [];
        if (!Array.isArray(cfg.memorySavedKeys)) cfg.memorySavedKeys = [];
        if (!cfg.sessionStatus) cfg.sessionStatus = 'closed';
        if (!Number.isFinite(Number(cfg.leaseExpiresAt))) cfg.leaseExpiresAt = 0;
        return cfg;
    }

    function isInPermanentPlaylist(cfg, track) {
        if (!cfg || !track) return false;
        const tid = String(track.id || '');
        if (!tid) return !!track.permanent;
        return cfg.playlist.some(t => String(t.id) === tid);
    }

    // ==================== 本地独立 IndexedDB（音频 + 自定义背景/封面） ====================

    function openMusicDb() {
        if (idbPromise) return idbPromise;
        idbPromise = new Promise((resolve) => {
            if (typeof indexedDB === 'undefined') return resolve(null);
            try {
                const req = indexedDB.open(IDB_NAME, 2);
                req.onupgradeneeded = (e) => {
                    const idb = e.target.result;
                    if (!idb.objectStoreNames.contains(IDB_TRACK_STORE)) {
                        idb.createObjectStore(IDB_TRACK_STORE, { keyPath: 'id' });
                    }
                    if (!idb.objectStoreNames.contains(IDB_MEDIA_STORE)) {
                        idb.createObjectStore(IDB_MEDIA_STORE, { keyPath: 'key' });
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch (e) {
                resolve(null);
            }
        });
        return idbPromise;
    }

    async function saveLocalTrackBlob(id, blob, meta = {}) {
        const idb = await openMusicDb();
        if (!idb) throw new Error('浏览器不支持本地音频存储');
        return new Promise((resolve, reject) => {
            const tx = idb.transaction(IDB_TRACK_STORE, 'readwrite');
            tx.objectStore(IDB_TRACK_STORE).put({ id, blob, meta, savedAt: Date.now() });
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error || new Error('写入本地音频失败'));
        });
    }

    async function getLocalTrackBlob(id) {
        const idb = await openMusicDb();
        if (!idb) return null;
        return new Promise((resolve) => {
            try {
                const tx = idb.transaction(IDB_TRACK_STORE, 'readonly');
                const req = tx.objectStore(IDB_TRACK_STORE).get(id);
                req.onsuccess = () => resolve(req.result?.blob || null);
                req.onerror = () => resolve(null);
            } catch (e) { resolve(null); }
        });
    }

    async function deleteLocalTrackBlob(id) {
        const idb = await openMusicDb();
        if (!idb) return;
        return new Promise((resolve) => {
            try {
                const tx = idb.transaction(IDB_TRACK_STORE, 'readwrite');
                tx.objectStore(IDB_TRACK_STORE).delete(id);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
            } catch (e) { resolve(false); }
        });
    }

    async function saveCustomMediaBlob(key, blob) {
        const idb = await openMusicDb();
        if (!idb) return false;
        return new Promise((resolve) => {
            try {
                const tx = idb.transaction(IDB_MEDIA_STORE, 'readwrite');
                if (blob) tx.objectStore(IDB_MEDIA_STORE).put({ key, blob, savedAt: Date.now() });
                else tx.objectStore(IDB_MEDIA_STORE).delete(key);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
            } catch (e) { resolve(false); }
        });
    }

    async function getCustomMediaBlob(key) {
        const idb = await openMusicDb();
        if (!idb) return null;
        return new Promise((resolve) => {
            try {
                const tx = idb.transaction(IDB_MEDIA_STORE, 'readonly');
                const req = tx.objectStore(IDB_MEDIA_STORE).get(key);
                req.onsuccess = () => resolve(req.result?.blob || null);
                req.onerror = () => resolve(null);
            } catch (e) { resolve(null); }
        });
    }

    async function hydrateCustomMedia(charId) {
        const id = String(charId || getActiveCharId());
        if (state.bgObjectUrl) { try { URL.revokeObjectURL(state.bgObjectUrl); } catch (e) {} state.bgObjectUrl = ''; }
        if (state.coverObjectUrl) { try { URL.revokeObjectURL(state.coverObjectUrl); } catch (e) {} state.coverObjectUrl = ''; }
        if (state.frameObjectUrl) { try { URL.revokeObjectURL(state.frameObjectUrl); } catch (e) {} state.frameObjectUrl = ''; }
        const bgBlob = (await getCustomMediaBlob(`bg_${id}`)) || (await getCustomMediaBlob('bg_global'));
        const covBlob = (await getCustomMediaBlob(`cover_${id}`)) || (await getCustomMediaBlob('cover_global'));
        if (bgBlob) {
            state.bgObjectUrl = URL.createObjectURL(bgBlob);
            state.isLightBg = await detectBlobIsLight(state.bgObjectUrl);
        } else {
            state.isLightBg = false;
        }
        if (covBlob) state.coverObjectUrl = URL.createObjectURL(covBlob);
        const frmBlob = (await getCustomMediaBlob(`frame_${id}`)) || (await getCustomMediaBlob('frame_global'));
        if (frmBlob) state.frameObjectUrl = URL.createObjectURL(frmBlob);
    }

    function detectBlobIsLight(url) {
        return new Promise((resolve) => {
            if (!url || typeof Image === 'undefined' || typeof document === 'undefined') return resolve(false);
            const img = new Image();
            img.onload = () => {
                try {
                    const c = document.createElement('canvas');
                    c.width = 24; c.height = 24;
                    const ctx = c.getContext('2d');
                    ctx.drawImage(img, 0, 0, 24, 24);
                    const d = ctx.getImageData(0, 0, 24, 24).data;
                    let sum = 0;
                    for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
                    resolve((sum / (d.length / 4)) > 145);
                } catch (e) { resolve(false); }
            };
            img.onerror = () => resolve(false);
            img.src = url;
        });
    }

    // ==================== 持久化状态（口令与 API Key 不写入备份镜像） ====================

    function serializeState(includeSecrets = true) {
        return {
            masterEnabled: !!state.masterEnabled,
            serverUrl: state.serverUrl || '',
            token: includeSecrets ? (state.token || '') : '',
            autoSaveMemory: state.autoSaveMemory !== false,
            miniHidden: !!state.miniHidden,
            playMode: ['order', 'single', 'shuffle'].includes(state.playMode) ? state.playMode : 'order',
            avatarFrame: ['simple', 'none', 'double', 'dashed'].includes(state.avatarFrame) ? state.avatarFrame : 'simple',
            keywordTriggerEnabled: state.keywordTriggerEnabled !== false,
            idleHintEnabled: !!state.idleHintEnabled,
            triggerKeywords: state.triggerKeywords || DEFAULT_TRIGGER_KEYWORDS,
            musicApi: includeSecrets
                ? { url: state.musicApi?.url || '', key: state.musicApi?.key || '', model: state.musicApi?.model || '' }
                : { url: state.musicApi?.url || '', key: '', model: state.musicApi?.model || '' },
            activeCharId: state.activeCharId || '',
            charConfigs: state.charConfigs || {}
        };
    }

    function applyLoadedState(saved) {
        if (!saved || typeof saved !== 'object') return;
        if (typeof saved.masterEnabled === 'boolean') state.masterEnabled = saved.masterEnabled;
        else if (typeof saved.enabled === 'boolean') state.masterEnabled = saved.enabled;
        if (typeof saved.serverUrl === 'string') state.serverUrl = cleanBaseUrl(saved.serverUrl) || DEFAULT_SERVER_URL;
        if (typeof saved.token === 'string' && saved.token) state.token = saved.token;
        if (typeof saved.autoSaveMemory === 'boolean') state.autoSaveMemory = saved.autoSaveMemory;
        if (typeof saved.miniHidden === 'boolean') state.miniHidden = saved.miniHidden;
        if (['order', 'single', 'shuffle'].includes(saved.playMode)) state.playMode = saved.playMode;
        if (['simple', 'none', 'double', 'dashed'].includes(saved.avatarFrame)) state.avatarFrame = saved.avatarFrame;
        if (typeof saved.keywordTriggerEnabled === 'boolean') state.keywordTriggerEnabled = saved.keywordTriggerEnabled;
        if (typeof saved.idleHintEnabled === 'boolean') state.idleHintEnabled = saved.idleHintEnabled;
        if (typeof saved.triggerKeywords === 'string' && saved.triggerKeywords.trim()) state.triggerKeywords = saved.triggerKeywords;
        if (saved.musicApi && typeof saved.musicApi === 'object') {
            state.musicApi = {
                url: String(saved.musicApi.url || ''),
                key: String(saved.musicApi.key || state.musicApi?.key || ''),
                model: String(saved.musicApi.model || '')
            };
        }
        if (typeof saved.activeCharId === 'string') state.activeCharId = saved.activeCharId;
        if (saved.charConfigs && typeof saved.charConfigs === 'object') state.charConfigs = saved.charConfigs;

        // 兼容旧版全局 playlist 迁移
        if (Array.isArray(saved.playlist) && saved.playlist.length && !Object.keys(state.charConfigs).length) {
            const firstId = getActiveCharId();
            state.charConfigs[firstId] = {
                enabled: true,
                distance: DEFAULT_DISTANCE,
                playlist: saved.playlist.map(t => ({ ...t, permanent: true })),
                listenedHistory: [],
                alarmHistory: [],
                memorySavedKeys: [],
                currentTrack: saved.currentTrack || null,
                sessionStatus: saved.sessionStatus || 'closed',
                leaseExpiresAt: Number(saved.leaseExpiresAt) || 0
            };
        }
    }

    async function saveState() {
        try { localStorage.setItem(LS_KEY, JSON.stringify(serializeState(true))); } catch (e) {}
        try {
            if (typeof dexieDB !== 'undefined' && dexieDB.globalSettings) {
                await dexieDB.globalSettings.put({ key: STATE_KEY, value: serializeState(false) });
            }
        } catch (e) {}
    }

    async function loadState() {
        let loadedFromLs = false;
        try {
            const raw = localStorage.getItem(LS_KEY);
            if (raw) {
                applyLoadedState(JSON.parse(raw));
                loadedFromLs = true;
            }
        } catch (e) {}
        if (!loadedFromLs) {
            try {
                if (typeof dexieDB !== 'undefined' && dexieDB.globalSettings) {
                    const row = await dexieDB.globalSettings.get(STATE_KEY);
                    if (row?.value) applyLoadedState(row.value);
                }
            } catch (e) {}
        }
        Object.keys(state.charConfigs || {}).forEach(id => normalizeLease(id));
        return serializeState(false);
    }

    // 2 小时有效听歌期：仅清理未点红心的临时播放状态；已点红心常驻歌单永不清除，且听歌/闹铃记忆保留
    function normalizeLease(charId) {
        const cfg = getCharConfig(charId);
        if (!cfg.currentTrack) return false;
        if (isInPermanentPlaylist(cfg, cfg.currentTrack)) return false;
        if ((cfg.sessionStatus === 'playing' || cfg.sessionStatus === 'paused') && cfg.leaseExpiresAt > 0 && Date.now() > cfg.leaseExpiresAt) {
            cfg.sessionStatus = 'closed';
            cfg.currentTrack = null;
            cfg.leaseExpiresAt = 0;
            return true;
        }
        return false;
    }

    function isActiveListening(charId) {
        const cfg = getCharConfig(charId);
        normalizeLease(charId);
        if (!cfg.currentTrack) return false;
        if (isInPermanentPlaylist(cfg, cfg.currentTrack)) {
            return cfg.sessionStatus === 'playing' || cfg.sessionStatus === 'paused';
        }
        return (cfg.sessionStatus === 'playing' || cfg.sessionStatus === 'paused') && Date.now() <= cfg.leaseExpiresAt;
    }

    // ==================== 听歌记忆 & 角色长期记忆联动 ====================

    function recordListenedTrack(charId, track) {
        if (!track || !track.name) return;
        const cfg = getCharConfig(charId);
        const key = `${track.name}__${track.artists || ''}`;
        cfg.listenedHistory = cfg.listenedHistory.filter(x => `${x.name}__${x.artists || ''}` !== key);
        cfg.listenedHistory.unshift({
            id: String(track.id || ''),
            name: String(track.name),
            artists: String(track.artists || ''),
            permanent: isInPermanentPlaylist(cfg, track),
            listenedAt: Date.now()
        });
        if (cfg.listenedHistory.length > 30) cfg.listenedHistory.length = 30;
        if (state.autoSaveMemory) {
            void syncMusicEventToLongTermMemory(charId, 'listen', {
                songName: track.name,
                artists: track.artists || '',
                permanent: isInPermanentPlaylist(cfg, track)
            });
        }
    }

    async function syncMusicEventToLongTermMemory(charId, eventType, info) {
        try {
            if (typeof memoryRepository === 'undefined' || typeof memoryRepository.create !== 'function') return false;
            const id = String(charId || getActiveCharId());
            if (!id || id === 'default') return false;
            const cfg = getCharConfig(id);
            const dedupeKey = eventType === 'alarm'
                ? `alarm:${info.songName}:${info.hour}:${info.minute}`
                : `listen:${info.songName}:${new Date().toISOString().slice(0, 10)}`;
            if (cfg.memorySavedKeys.includes(dedupeKey)) return false;

            const isAlarm = eventType === 'alarm';
            const timeRange = isAlarm ? `${fmtSec(info.startSec)}-${fmtSec(info.endSec)}` : '';
            const clockStr = isAlarm ? `${String(info.hour).padStart(2, '0')}:${String(info.minute).padStart(2, '0')}` : '';

            await memoryRepository.create(id, {
                kind: 'event',
                title: isAlarm ? `提交《${info.songName}》闹铃请求` : `一起听过《${info.songName}》`,
                summary: isAlarm
                    ? `向系统提交了 ${clockStr} 的闹铃请求，使用《${info.songName}》的 ${timeRange} 片段。`
                    : `和用户一起听了《${info.songName}》${info.artists ? '（' + info.artists + '）' : ''}${info.permanent ? '，并收藏进了常驻歌单' : ''}。`,
                details: isAlarm
                    ? `歌曲：《${info.songName}》；剪辑片段：${timeRange}；闹铃时间：${clockStr}；备注：${info.label || '音乐闹铃'}。`
                    : `距离显示：${estimateDistanceForChar(id)}；来源：一起听。`,
                eventAt: Date.now(),
                keywords: ['一起听', '音乐', isAlarm ? '闹钟' : '听歌', String(info.songName || ''), String(info.artists || '')].filter(Boolean),
                objects: [String(info.songName || '')].filter(Boolean),
                importance: isAlarm ? 0.72 : 0.58,
                baseStrength: isAlarm ? 0.72 : 0.58,
                source: 'shared_music',
                enabled: true
            });

            cfg.memorySavedKeys.unshift(dedupeKey);
            if (cfg.memorySavedKeys.length > 80) cfg.memorySavedKeys.length = 80;
            void saveState();
            return true;
        } catch (e) {
            return false;
        }
    }

    // ==================== 后台 API 请求（严格保留头鉴权安全策略） ====================

    function buildStreamUrl(songId, level = 'exhigh') {
        const base = cleanBaseUrl(state.serverUrl);
        if (!base) return '';
        const q = new URLSearchParams();
        if (level) q.set('level', level);
        return `${base}/api/music/stream/${encodeURIComponent(songId)}?${q.toString()}`;
    }

    function buildCoverUrl(coverUrl) {
        const base = cleanBaseUrl(state.serverUrl);
        if (!base || !coverUrl) return '';
        const q = new URLSearchParams({ url: coverUrl });
        return `${base}/api/music/cover?${q.toString()}`;
    }

    const artRequests = new WeakMap();
    function paintCover(el, track) {
        const custom = state.coverObjectUrl;
        const url = custom || buildCoverUrl(track?.cover_url);
        if (artRequests.get(el)?.url === url) return;
        const request = { url };
        artRequests.set(el, request);
        el.replaceChildren();
        if (!url) return;
        const img = document.createElement('img');
        img.alt = '';
        el.appendChild(img);
        if (custom) { img.src = custom; return; }
        fetchAuthorizedBlob(url, MAX_IMAGE_UPLOAD_BYTES).then(blob => {
            if (artRequests.get(el) !== request || !img.isConnected) return;
            const src = URL.createObjectURL(blob);
            img.onload = img.onerror = () => URL.revokeObjectURL(src);
            img.src = src;
        }).catch(() => {
            if (artRequests.get(el) === request) {
                artRequests.delete(el);
                img.remove();
            }
        });
    }

    async function apiFetch(path, options = {}) {
        const base = cleanBaseUrl(state.serverUrl);
        if (!base) throw new Error('请先在设置中填写 HTTPS 音乐后台地址');
        const headers = new Headers(options.headers || {});
        if (state.token) headers.set('X-Music-Token', state.token);
        if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
        const resp = await fetch(`${base}${path}`, {
            ...options,
            headers,
            credentials: 'omit',
            redirect: 'error'
        });
        if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            throw new Error(`音乐后台错误 (${resp.status}): ${text.slice(0, 120)}`);
        }
        return resp.json();
    }

    async function fetchAuthorizedBlob(url, maxBytes = MAX_PLAYBACK_BYTES) {
        const headers = new Headers();
        if (state.token) headers.set('X-Music-Token', state.token);
        const resp = await fetch(url, { method: 'GET', headers, credentials: 'omit', redirect: 'error' });
        if (!resp.ok) throw new Error(`拉取音频失败 (${resp.status})`);
        const cl = Number(resp.headers.get('content-length') || 0);
        if (cl > maxBytes) throw new Error(`音频超过 ${Math.round(maxBytes / 1048576)} MB 上限`);
        const blob = await resp.blob();
        if (blob.size > maxBytes) throw new Error(`音频超过 ${Math.round(maxBytes / 1048576)} MB 上限`);
        return blob;
    }

    async function fetchLyricsForTrack(track) {
        if (!track || track.source === 'local' || !cleanBaseUrl(state.serverUrl)) {
            state.currentLyrics = [];
            state.currentLyricsSongId = String(track?.id || '');
            return [];
        }
        if (state.currentLyricsSongId === String(track.id) && state.currentLyrics.length) {
            return state.currentLyrics;
        }
        try {
            const detail = await apiFetch(`/api/music/detail/${encodeURIComponent(track.id)}`);
            state.currentLyrics = Array.isArray(detail?.lyrics_lines) ? detail.lyrics_lines : [];
            state.currentLyricsSongId = String(track.id);
            renderLyricsUi();
            return state.currentLyrics;
        } catch (e) {
            state.currentLyrics = [];
            state.currentLyricsSongId = String(track.id);
            return [];
        }
    }

    // ==================== 音频播放控制 ====================

    function revokeCurrentAudioUrl() {
        if (currentObjectUrl) {
            try { URL.revokeObjectURL(currentObjectUrl); } catch (e) {}
            currentObjectUrl = '';
        }
    }

    function ensureAudio() {
        if (audioEl) return audioEl;
        audioEl = new Audio();
        audioEl.preload = 'metadata';
        audioEl.addEventListener('timeupdate', () => {
            updateProgressUi();
            syncActiveLyricLine();
        });
        audioEl.addEventListener('play', () => {
            const cfg = getCharConfig(getActiveCharId());
            cfg.sessionStatus = 'playing';
            cfg.leaseExpiresAt = isInPermanentPlaylist(cfg, cfg.currentTrack) ? 0 : Date.now() + LEASE_MS;
            updatePlayUi();
            renderMiniBar();
            void saveState();
        });
        audioEl.addEventListener('pause', () => {
            const cfg = getCharConfig(getActiveCharId());
            if (cfg.sessionStatus === 'playing') {
                cfg.sessionStatus = 'paused';
                cfg.leaseExpiresAt = isInPermanentPlaylist(cfg, cfg.currentTrack) ? 0 : Date.now() + LEASE_MS;
                void saveState();
            }
            updatePlayUi();
            renderMiniBar();
        });
        audioEl.addEventListener('ended', () => {
            if (state.playMode === 'single' && audioEl) {
                audioEl.currentTime = 0;
                audioEl.play().catch(() => {});
                return;
            }
            const cfg = getCharConfig(getActiveCharId());
            if (cfg.playlist.length > 1) {
                stepPlaylistTrack(1);
            } else if (state.playMode === 'order' && audioEl) {
                audioEl.currentTime = 0;
                audioEl.play().catch(() => {});
            } else {
                cfg.sessionStatus = 'paused';
                updatePlayUi();
                renderMiniBar();
                void saveState();
            }
        });
        return audioEl;
    }

    async function playTrack(track, { charId = null, autoPlay = true, fromAi = false } = {}) {
        const targetCharId = String(charId || getActiveCharId());
        state.activeCharId = targetCharId;
        const cfg = getCharConfig(targetCharId);
        if (!cfg.enabled) cfg.enabled = true;

        const seq = ++playRequestSeq;
        const audio = ensureAudio();
        const permanent = isInPermanentPlaylist(cfg, track);
        cfg.currentTrack = { ...track, permanent };
        cfg.sessionStatus = autoPlay ? 'playing' : 'paused';
        cfg.leaseExpiresAt = permanent ? 0 : Date.now() + LEASE_MS;
        recordListenedTrack(targetCharId, cfg.currentTrack);
        await saveState();

        if (screenDomReady) renderPlayerScreen();
        renderMiniBar();

        let blob = null;
        try {
            if (track.source === 'local') {
                blob = await getLocalTrackBlob(track.id);
                if (!blob) throw new Error('本地音频文件不存在，请重新上传');
            } else {
                const url = buildStreamUrl(track.id);
                if (!url) throw new Error('请先配置 HTTPS 音乐后台地址');
                blob = await fetchAuthorizedBlob(url, MAX_PLAYBACK_BYTES);
            }
        } catch (err) {
            if (seq === playRequestSeq) {
                cfg.sessionStatus = 'paused';
                updatePlayUi();
                renderMiniBar();
                showToast(err.message || '加载音频失败');
            }
            return;
        }

        if (seq !== playRequestSeq) return;
        revokeCurrentAudioUrl();
        currentObjectUrl = URL.createObjectURL(blob);
        audio.src = currentObjectUrl;
        void fetchLyricsForTrack(track);

        if (autoPlay) {
            try {
                await audio.play();
            } catch (e) {
                cfg.sessionStatus = 'paused';
                updatePlayUi();
                renderMiniBar();
                if (fromAi) showToast(`已点播《${track.name}》，点播放键开始`);
            }
        }
    }

    function togglePlayPause() {
        const audio = ensureAudio();
        const cfg = getCharConfig(getActiveCharId());
        if (!cfg.currentTrack) {
            if (cfg.playlist.length) { void playTrack(cfg.playlist[0], { autoPlay: true }); return; }
            showToast('先搜一首歌或上传本地音频吧');
            return;
        }
        if (!audio.src) {
            void playTrack(cfg.currentTrack, { autoPlay: true });
            return;
        }
        if (audio.paused) audio.play().catch(() => showToast('播放被拦截，请再点一次'));
        else audio.pause();
    }

    function stepPlaylistTrack(delta) {
        const cfg = getCharConfig(getActiveCharId());
        if (!cfg.playlist.length) return;
        const curId = String(cfg.currentTrack?.id || '');
        if (state.playMode === 'shuffle' && cfg.playlist.length > 1) {
            const others = cfg.playlist.filter(t => String(t.id) !== curId);
            const pick = others[Math.floor(Math.random() * others.length)] || cfg.playlist[0];
            void playTrack(pick, { autoPlay: true });
            return;
        }
        const idx = cfg.playlist.findIndex(t => String(t.id) === curId);
        const nextIdx = idx < 0 ? 0 : (idx + delta + cfg.playlist.length) % cfg.playlist.length;
        void playTrack(cfg.playlist[nextIdx], { autoPlay: true });
    }

    function toggleCurrentPermanent() {
        const charId = getActiveCharId();
        const cfg = getCharConfig(charId);
        const tr = cfg.currentTrack;
        if (!tr) return;
        if (isInPermanentPlaylist(cfg, tr)) {
            cfg.playlist = cfg.playlist.filter(t => String(t.id) !== String(tr.id));
            cfg.currentTrack = { ...tr, permanent: false };
            cfg.leaseExpiresAt = Date.now() + LEASE_MS;
            showToast('已取消红心（转为 2 小时临时歌）');
        } else {
            const item = { ...tr, permanent: true, addedAt: Date.now() };
            cfg.playlist.unshift(item);
            cfg.currentTrack = item;
            cfg.leaseExpiresAt = 0;
            showToast('已点亮红心，加入常驻歌单');
        }
        void saveState();
        renderPlayerScreen();
    }

    async function addTrackToPermanent(track, charId = null) {
        const id = String(charId || getActiveCharId());
        const cfg = getCharConfig(id);
        const item = { ...track, permanent: true, addedAt: Date.now() };
        if (!cfg.playlist.some(t => String(t.id) === String(item.id))) {
            cfg.playlist.unshift(item);
        }
        if (cfg.currentTrack && String(cfg.currentTrack.id) === String(item.id)) {
            cfg.currentTrack.permanent = true;
            cfg.leaseExpiresAt = 0;
        }
        await saveState();
        renderPlayerScreen();
        return item;
    }

    async function removeTrackFromPermanent(trackId, charId = null) {
        const id = String(charId || getActiveCharId());
        const cfg = getCharConfig(id);
        const removed = cfg.playlist.find(t => String(t.id) === String(trackId));
        cfg.playlist = cfg.playlist.filter(t => String(t.id) !== String(trackId));
        if (removed?.source === 'local') await deleteLocalTrackBlob(removed.id);
        if (cfg.currentTrack && String(cfg.currentTrack.id) === String(trackId)) {
            cfg.currentTrack.permanent = false;
            cfg.leaseExpiresAt = Date.now() + LEASE_MS;
        }
        await saveState();
        renderPlayerScreen();
    }

    async function handleLocalFileUpload(file, charId = null) {
        if (!file) return;
        if (file.size > MAX_LOCAL_UPLOAD_BYTES) {
            showToast('本地音频不能超过 25 MB');
            return;
        }
        const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const cleanName = String(file.name || '本地歌曲').replace(/\.[^.]+$/, '');
        await saveLocalTrackBlob(id, file, { name: cleanName, type: file.type || 'audio/mpeg' });
        const track = {
            id,
            name: cleanName,
            artists: '本地音频',
            album: '',
            duration_ms: 0,
            cover_url: '',
            source: 'local',
            permanent: true
        };
        await addTrackToPermanent(track, charId);
        await playTrack(track, { charId, autoPlay: true });
        showToast(`已导入《${cleanName}》`);
    }

    // ==================== 可选独立 AI API（对齐主聊天世界书/人设/记录，留空自动回退主 API） ====================

    function buildMainChatAlignedMessages(charId, musicTaskInstruction, userPayload) {
        const ch = getCharObj(charId);
        const recentRaw = Array.isArray(ch?.history) ? ch.history.slice(-12) : [];
        let baseSystem = '';
        try {
            if (ch && typeof generatePrivateSystemPrompt === 'function') {
                baseSystem = String(generatePrivateSystemPrompt(ch, { history: recentRaw }) || '');
            } else if (ch?.persona) {
                baseSystem = `你的角色设定是：${ch.persona}`;
            }
        } catch (e) {}

        const systemContent = baseSystem
            ? `${baseSystem.trimEnd()}\n\n<music_task>\n${musicTaskInstruction}\n</music_task>`
            : musicTaskInstruction;

        const messages = [{ role: 'system', content: systemContent }];
        for (const m of recentRaw) {
            if (!m || typeof m.content !== 'string' || !m.content.trim()) continue;
            const role = m.role === 'assistant' ? 'assistant' : 'user';
            messages.push({ role, content: m.content });
        }
        messages.push({ role: 'user', content: userPayload });
        return messages;
    }

    async function pickBestTrackWithAi(charId, query, candidates) {
        if (!Array.isArray(candidates) || candidates.length <= 1) return candidates?.[0] || null;
        const listText = candidates.slice(0, 6)
            .map((s, i) => `${i}. 《${s.name}》 - ${s.artists || '未知'}（${s.album || ''}）`)
            .join('\n');
        try {
            const messages = buildMainChatAlignedMessages(
                charId,
                '现在需要从候选歌曲里选出最符合你人设、世界观与当下聊天氛围的一首。只输出 JSON：{"index":数字}，不要输出其他内容。',
                `搜索词：${query}\n候选歌曲：\n${listText}`
            );
            const out = await callMusicOrMainAi(messages, 60);
            const m = String(out || '').match(/\{[\s\S]*\}/);
            if (m) {
                const idx = Number(JSON.parse(m[0]).index);
                if (Number.isInteger(idx) && idx >= 0 && idx < candidates.length) return candidates[idx];
            }
        } catch (e) {}
        return candidates[0];
    }

    function completionUrl(raw) {
        const base = cleanBaseUrl(raw);
        if (!base) return '';
        if (/\/chat\/completions$/i.test(base)) return base;
        return base + (/\/v1$/i.test(base) ? '/chat/completions' : '/v1/chat/completions');
    }

    async function callMusicOrMainAi(messages, maxTokens = 160) {
        const custom = state.musicApi;
        const independent = !!(custom.url || custom.key || custom.model);
        const cfg = independent ? custom : (window.db?.apiSettings || (typeof db !== 'undefined' && db?.apiSettings) || window.apiConfig);
        const endpoint = completionUrl(cfg?.url);
        if (!endpoint || !cfg?.key || !cfg?.model) {
            if (independent) showToast('请补全独立 API 地址、密钥和模型，或全部清空使用主 API');
            return '';
        }
        const resp = await fetch(endpoint, {
            method: 'POST', credentials: 'omit', redirect: 'error',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.key },
            body: JSON.stringify({ model: cfg.model, messages, temperature: 0.2, max_tokens: maxTokens })
        });
        if (!resp.ok) {
            showToast('音乐 AI 请求失败 (' + resp.status + ')，本次使用本地选择');
            return '';
        }
        return (await resp.json())?.choices?.[0]?.message?.content || '';
    }

    // ==================== 副歌识别 & 小米闹铃联动 ====================

    function clampChorusWindow(startSec, endSec, totalSec) {
        const dur = Number.isFinite(Number(totalSec)) && Number(totalSec) > 0 ? Number(totalSec) : 180;
        let s = Math.max(0, Math.floor(Number(startSec) || 0));
        let e = Math.floor(Number(endSec) || 0);
        if (e <= s) e = s + 30;
        if (e - s < 10) e = s + 15;
        if (e - s > 45) e = s + 40;
        if (e > dur) {
            e = Math.floor(dur);
            s = Math.max(0, e - 30);
        }
        return { startSec: s, endSec: Math.max(s + 5, e) };
    }

    function parseChorusJson(raw) {
        const text = String(raw || '').trim();
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) return null;
        try {
            const obj = JSON.parse(m[0]);
            if (Number.isFinite(Number(obj.startSec)) && Number.isFinite(Number(obj.endSec))) {
                return { startSec: Number(obj.startSec), endSec: Number(obj.endSec), reason: String(obj.reason || '') };
            }
        } catch (e) {}
        return null;
    }

    async function askAiForChorusWindow(songName, lines, totalSec) {
        const fallback = clampChorusWindow(Math.floor(totalSec * 0.28), Math.floor(totalSec * 0.28) + 30, totalSec);
        if (!Array.isArray(lines) || !lines.length) return fallback;
        const lrcText = lines.slice(0, 90).map(l => `[${l.time_tag}](${Math.floor(l.sec)}s) ${l.text}`).join('\n');
        try {
            const messages = buildMainChatAlignedMessages(
                getActiveCharId(),
                '现在需要结合你们的聊天记录、人设与世界书，从下面歌词中选出最适合设为闹铃的 20-35 秒副歌/高潮片段。只输出 JSON：{"startSec":数字,"endSec":数字,"reason":"简短理由"}。',
                `歌曲：《${songName}》\n带秒数歌词：\n${lrcText}`
            );
            const out = await callMusicOrMainAi(messages, 140);
            const parsed = parseChorusJson(out);
            if (parsed) return clampChorusWindow(parsed.startSec, parsed.endSec, totalSec);
        } catch (e) {}
        return fallback;
    }

    function recordAlarmClip(charId, record) {
        const id = String(charId || getActiveCharId());
        const cfg = getCharConfig(id);
        cfg.alarmHistory.unshift({ ...record, createdAt: Date.now() });
        if (cfg.alarmHistory.length > 20) cfg.alarmHistory.length = 20;
        void saveState();
        if (state.autoSaveMemory) {
            void syncMusicEventToLongTermMemory(id, 'alarm', record);
        }
    }

    let alarmSeq = 0;
    function onAlarmRingtoneReady(callbackId, raw) {
        const act = pendingAlarmAction;
        if (!act || callbackId !== act.callbackId) return;
        pendingAlarmAction = null;
        clearTimeout(act.timer);
        try {
            const clip = JSON.parse(raw);
            if (!clip?.ok || !clip.uri?.startsWith('content://')) throw new Error(clip?.error || '音频裁剪失败');
            const r = JSON.parse(window.MouxiAndroid.setSystemAlarm(
                act.hour, act.minute, act.label, '', clip.uri, true));
            if (!r?.ok) throw new Error('铃声已保存，系统未接受闹钟请求，请手动设置');
            const { callbackId: ignored, timer, charId, ...record } = act;
            recordAlarmClip(charId, record);
            showToast('闹钟请求已提交，请到系统时钟核对时间和铃声');
        } catch (e) { showToast(e.message || '闹钟请求失败'); }
    }

    async function trimAndSetXiaomiAlarm(track, { hour, minute, label, startSec, endSec, charId } = {}) {
        const bridge = window.MouxiAndroid;
        if (pendingAlarmAction) return showToast('上一个闹铃仍在裁剪中');
        if (track.source === 'local') return showToast('本地歌曲暂不支持系统裁剪，请在时钟中手动设置');
        if (typeof bridge?.downloadAndTrimAlarmRingtone !== 'function' || typeof bridge?.setSystemAlarm !== 'function')
            return showToast('请在支持音乐裁剪的安卓客户端设置闹钟');
        if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59)
            return showToast('请选择有效的闹钟时间');
        const url = buildStreamUrl(track.id);
        if (!url || !state.token) return showToast('请先填写音乐后台地址和口令');
        const win = clampChorusWindow(startSec, endSec, (track.duration_ms || 180000) / 1000);
        const callbackId = 'music-' + Date.now() + '-' + (++alarmSeq);
        const act = pendingAlarmAction = { callbackId, charId: String(charId || getActiveCharId()),
            songName: track.name, ...win, hour, minute, label: String(label || track.name || '音乐闹铃').slice(0,40) };
        act.timer = setTimeout(() => {
            if (pendingAlarmAction !== act) return;
            pendingAlarmAction = null;
            showToast('裁剪超时，未提交闹钟');
        }, 120000);
        try {
            bridge.downloadAndTrimAlarmRingtone(url, state.token, String(track.name || '音乐闹铃'), win.startSec, win.endSec, callbackId);
            if (pendingAlarmAction === act) showToast('正在下载并裁剪闹铃…');
        } catch (e) {
            clearTimeout(act.timer);
            pendingAlarmAction = null;
            showToast('无法启动安卓裁剪，请检查客户端版本');
        }
    }

    // ==================== AI 指令解析 & 宽松触发上下文注入 ====================

    function extractMusicDirectives(raw) {
        const text = String(raw || '');
        const plays = [];
        const alarms = [];
        const playRe = /\[MUSIC_PLAY:([^\]]+)\]/gi;
        const alarmRe = /\[MUSIC_ALARM:([^\]]+)\]/gi;
        let m;
        while ((m = playRe.exec(text)) !== null) {
            const q = m[1].trim();
            if (q) plays.push(q);
        }
        while ((m = alarmRe.exec(text)) !== null) {
            const parts = m[1].split('|').map(s => s.trim());
            if (parts[0]) {
                const tm = (parts[1] || '').match(/^(\d{1,2})[:：](\d{2})$/);
                if (!tm || Number(tm[1]) > 23 || Number(tm[2]) > 59) continue;
                let startSec = null;
                let endSec = null;
                const sliceStr = parts[3] || '';
                const sm = sliceStr.match(/(\d{1,4})\s*[-~～到]\s*(\d{1,4})/);
                if (sm) {
                    startSec = Number(sm[1]);
                    endSec = Number(sm[2]);
                }
                alarms.push({
                    query: parts[0],
                    hour: Number(tm[1]),
                    minute: Number(tm[2]),
                    label: parts[2] || parts[0],
                    startSec,
                    endSec
                });
            }
        }
        const cleaned = text.replace(playRe, '').replace(alarmRe, '').replace(/\n{3,}/g, '\n\n').trim();
        return { cleaned, plays, alarms };
    }

    async function resolveTrackByQuery(query, charId) {
        const cfg = getCharConfig(charId);
        const qLower = String(query || '').trim().toLowerCase();
        // 优先联网搜歌下载（如后台已配），否则回退本地永久歌单
        if (cleanBaseUrl(state.serverUrl)) {
            try {
                const res = await apiFetch(`/api/music/search?q=${encodeURIComponent(query)}&limit=6`);
                const list = Array.isArray(res?.songs) ? res.songs : [];
                if (list.length) {
                    const picked = await pickBestTrackWithAi(charId, query, list);
                    return { ...(picked || list[0]), source: 'netease', permanent: false };
                }
            } catch (e) {}
        }
        const localHit = cfg.playlist.find(t => String(t.name || '').toLowerCase().includes(qLower));
        return localHit || null;
    }

    function collectRecentContextText(chat, historySlice) {
        const list = Array.isArray(historySlice) && historySlice.length
            ? historySlice.slice(-MAX_CONTEXT_SCAN_MESSAGES)
            : (Array.isArray(chat?.history) ? chat.history.slice(-MAX_CONTEXT_SCAN_MESSAGES) : []);
        const chunks = [];
        for (const msg of list) {
            if (!msg) continue;
            if (typeof msg.content === 'string' && msg.content.trim()) chunks.push(msg.content);
            if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim()) chunks.push(msg.reasoning_content);
            if (typeof msg.reasoning === 'string' && msg.reasoning.trim()) chunks.push(msg.reasoning);
            if (typeof msg.thinking === 'string' && msg.thinking.trim()) chunks.push(msg.thinking);
            if (Array.isArray(msg.parts)) {
                for (const part of msg.parts) {
                    if (typeof part?.text === 'string' && part.text.trim()) chunks.push(part.text);
                }
            }
        }
        return chunks.join('\n').toLowerCase();
    }

    function hasMusicKeywordMatch(chat, historySlice) {
        const keywords = parseTriggerKeywords(state.triggerKeywords);
        if (!keywords.length) return false;
        const text = collectRecentContextText(chat, historySlice);
        return !!text && keywords.some(kw => text.includes(kw));
    }

    function buildPromptHint(chat, historySlice) {
        if (!state.masterEnabled) return '';
        const charId = chat?.id ? String(chat.id) : getActiveCharId();
        const cfg = getCharConfig(charId);
        if (!cfg.enabled) return '';

        const active = isActiveListening(charId);
        const matched = state.idleHintEnabled || (state.keywordTriggerEnabled && hasMusicKeywordMatch(chat, historySlice));
        if (!active && !matched) return '';

        const count = cfg.playlist.length;
        const sampleTitles = cfg.playlist.slice(0, 5).map(t => `《${t.name}》`).join('、');
        const listenedText = cfg.listenedHistory.slice(0, 5).map(t => `《${t.name}》`).join('、');
        const alarmsText = cfg.alarmHistory.slice(0, 3)
            .map(a => `《${a.songName}》${fmtSec(a.startSec)}-${fmtSec(a.endSec)}(${String(a.hour).padStart(2, '0')}:${String(a.minute).padStart(2, '0')} ${a.label})`)
            .join('；');

        let liveDetail = '';
        if (active && cfg.currentTrack) {
            const isSameAudio = !!(audioEl && String(state.activeCharId || '') === String(charId));
            const curSec = isSameAudio && Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0;
            const durSec = isSameAudio && Number.isFinite(audioEl.duration) && audioEl.duration > 0
                ? audioEl.duration
                : ((cfg.currentTrack.duration_ms || 0) / 1000);
            if (curSec > 0 && durSec > 0) liveDetail += `，进度 ${fmtSec(curSec)}/${fmtSec(durSec)}`;
            if (state.currentLyricsSongId === String(cfg.currentTrack.id) && Array.isArray(state.currentLyrics) && state.currentLyrics.length) {
                let lrcIdx = -1;
                for (let i = 0; i < state.currentLyrics.length; i++) {
                    if (curSec >= (Number(state.currentLyrics[i].sec) || 0) - 0.3) lrcIdx = i;
                }
                const curLine = lrcIdx >= 0 ? String(state.currentLyrics[lrcIdx]?.text || '').trim() : '';
                if (curLine) liveDetail += `，当前唱到「${curLine.slice(0, 40)}」`;
            }
        }

        const statusLine = active && cfg.currentTrack
            ? `状态：你们正在一起听（${cfg.sessionStatus === 'playing' ? '播放中' : '已暂停'}）《${cfg.currentTrack.name}》${cfg.currentTrack.artists ? '-' + cfg.currentTrack.artists : ''}${liveDetail}（距离 ${estimateDistanceForChar(charId)}）；常驻歌单共${count}首${sampleTitles ? '（含' + sampleTitles + '）' : ''}。`
            : `状态：当前未在播放（距离 ${estimateDistanceForChar(charId)}）；常驻歌单共${count}首${sampleTitles ? '（含' + sampleTitles + '）' : ''}。`;

        const histLine = listenedText ? `\n曾一起听过：${listenedText}。` : '';
        const alarmLine = alarmsText ? `\n已提交的闹铃请求：${alarmsText}。` : '';
        const ruleLine = `\n规则：此段仅作独立音乐参考，不代表必须选歌、放歌或设闹铃，不要强行触发或打断正常聊天；仅在确实需要时在回复末尾附加 [MUSIC_PLAY:歌名]（可从歌单选，更推荐直接联网搜歌下载）或 [MUSIC_ALARM:歌名|HH:MM|备注|起始秒-结束秒]（若要自己指定切割片段可写秒数如 65-95，不写则自动取副歌）。`;

        return `<music_context>\n${statusLine}${histLine}${alarmLine}${ruleLine}\n</music_context>`;
    }

    function hookBuildLivelyPostscript() {
        if (hookedPrompt || typeof window.buildLivelyPostscript !== 'function') return;
        hookedPrompt = true;
        const orig = window.buildLivelyPostscript;
        window.buildLivelyPostscript = function (...args) {
            const base = orig.apply(this, args);
            const hint = buildPromptHint(args[0], args[1]);
            if (!hint) return base;
            const trimmedBase = typeof base === 'string' ? base.trimEnd() : '';
            return trimmedBase ? `${trimmedBase}\n\n${hint}` : hint;
        };
    }

    function hookHandleAiReplyContent() {
        if (hookedHandleAi || typeof window.handleAiReplyContent !== 'function') return;
        hookedHandleAi = true;
        const orig = window.handleAiReplyContent;
        window.handleAiReplyContent = function (rawContent, ...rest) {
            if (!state.masterEnabled || typeof rawContent !== 'string' || (!rawContent.includes('[MUSIC_PLAY:') && !rawContent.includes('[MUSIC_ALARM:'))) {
                return orig.call(this, rawContent, ...rest);
            }
            const charId = String(rest[1] || rest[0]?.id || getActiveCharId());
            const cfg = getCharConfig(charId);
            const { cleaned, plays, alarms } = extractMusicDirectives(rawContent);
            const isBackground = !!rest[3];

            if (cfg.enabled) {
                if (plays.length && !isBackground) {
                    void (async () => {
                        const track = await resolveTrackByQuery(plays[0], charId);
                        if (track) await playTrack(track, { charId, autoPlay: !isBackground, fromAi: true });
                    })();
                }
                if (alarms.length && !isBackground && !document.hidden) {
                    const al = alarms[0];
                    void (async () => {
                        const ok = typeof window.confirm === 'function'
                            ? window.confirm(`角色想把《${al.query}》剪辑设为 ${String(al.hour).padStart(2, '0')}:${String(al.minute).padStart(2, '0')} 的闹铃（${al.label}），确认继续？`)
                            : false;
                        if (!ok) return;
                        const track = await resolveTrackByQuery(al.query, charId);
                        if (!track) { showToast(`未找到歌曲《${al.query}》`); return; }
                        let win;
                        if (Number.isFinite(al.startSec) && Number.isFinite(al.endSec) && al.endSec > al.startSec) {
                            win = clampChorusWindow(al.startSec, al.endSec, (track.duration_ms || 180000) / 1000);
                        } else {
                            const lines = await fetchLyricsForTrack(track);
                            win = await askAiForChorusWindow(track.name, lines, (track.duration_ms || 180000) / 1000);
                        }
                        await trimAndSetXiaomiAlarm(track, { ...al, startSec: win.startSec, endSec: win.endSec, charId });
                    })();
                }
            }
            return orig.call(this, cleaned, ...rest);
        };
    }

    // ==================== 暗色胶片风极简客户端 UI（纯懒加载） ====================

    function injectStyles() {
        if (document.getElementById('mouxi-shared-music-style')) return;
        const st = document.createElement('style');
        st.id = 'mouxi-shared-music-style';
        st.textContent = `
            #shared-music-screen { position:fixed; inset:0; z-index:9990; display:none; flex-direction:column; background:#0b0c0f; color:rgba(255,255,255,0.92); font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif; overflow:hidden; }
            #shared-music-screen.active { display:flex; }
            .mm-bg-layer { position:absolute; inset:0; z-index:0; background:radial-gradient(circle at 22% 18%, rgba(255,255,255,0.16) 0%, transparent 22%), radial-gradient(circle at 78% 58%, rgba(255,255,255,0.12) 0%, transparent 26%), linear-gradient(180deg, #16171b 0%, #242529 52%, #121316 100%); background-size:cover; background-position:center; }
            .mm-bg-scrim { position:absolute; inset:0; z-index:1; background:linear-gradient(180deg, rgba(8,9,12,0.68) 0%, rgba(10,11,14,0.42) 45%, rgba(8,9,12,0.88) 100%); backdrop-filter:blur(2px); }
            .mm-shell { position:relative; z-index:2; display:flex; flex-direction:column; height:100%; padding:14px 18px 24px; box-sizing:border-box; }
            .mm-top-bar { display:flex; align-items:center; justify-content:space-between; height:44px; flex-shrink:0; touch-action:none; cursor:grab; }
            .mm-icon-btn { width:38px; height:38px; border-radius:50%; border:none; background:transparent; color:rgba(255,255,255,0.88); display:flex; align-items:center; justify-content:center; cursor:pointer; }
            .mm-top-titles { flex:1; min-width:0; text-align:center; padding:0 8px; }
            .mm-top-song { font-size:16px; font-weight:600; color:rgba(255,255,255,0.94); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
            .mm-top-artist { font-size:12px; color:rgba(255,255,255,0.52); margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
            .mm-duo-area { display:flex; flex-direction:column; align-items:center; margin-top:10px; flex-shrink:0; }
            .mm-tiny-heart { color:rgba(255,255,255,0.72); margin-bottom:5px; }
            .mm-ava-cord-stage { position:relative; width:224px; height:88px; display:flex; flex-direction:column; align-items:center; }
            .mm-cord-svg { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; z-index:1; overflow:visible; }
            .mm-ava-pair { position:relative; z-index:2; display:flex; align-items:center; justify-content:center; }
            .mm-duo-ava { position:relative; width:58px; height:58px; border-radius:50%; border:1.5px solid rgba(255,255,255,0.72); background:#232429; color:#fff; display:flex; align-items:center; justify-content:center; font-size:18px; font-weight:600; overflow:visible; box-shadow:0 6px 20px rgba(0,0,0,0.5); }
            .mm-duo-ava-in { width:100%; height:100%; border-radius:50%; overflow:hidden; display:flex; align-items:center; justify-content:center; }
            .mm-duo-ava-in img { width:100%; height:100%; object-fit:cover; display:block; }
            .mm-duo-frame-img { position:absolute; inset:-16%; width:132%; height:132%; object-fit:contain; pointer-events:none; z-index:3; }
            .mm-ava-pair.frame-none .mm-duo-ava { border:none; box-shadow:0 4px 14px rgba(0,0,0,0.35); }
            .mm-ava-pair.frame-simple .mm-duo-ava { border:1.5px solid rgba(255,255,255,0.68); }
            .mm-ava-pair.frame-double .mm-duo-ava { border:1.5px solid rgba(255,255,255,0.82); box-shadow:0 0 0 3px rgba(255,255,255,0.14), 0 6px 20px rgba(0,0,0,0.45); }
            .mm-ava-pair.frame-dashed .mm-duo-ava { border:1.5px dashed rgba(255,255,255,0.72); padding:2px; background-clip:content-box; }
            #shared-music-screen.light-bg .mm-ava-pair.frame-simple .mm-duo-ava { border-color:rgba(18,20,26,0.28); }
            #shared-music-screen.light-bg .mm-ava-pair.frame-double .mm-duo-ava { border-color:rgba(18,20,26,0.42); box-shadow:0 0 0 3px rgba(18,20,26,0.08), 0 6px 18px rgba(0,0,0,0.12); }
            #shared-music-screen.light-bg .mm-ava-pair.frame-dashed .mm-duo-ava { border-color:rgba(18,20,26,0.38); }
            .mm-duo-ava.right { margin-left:-8px; }
            .mm-duo-ava img { width:100%; height:100%; object-fit:cover; display:block; }
            .mm-dist-pill { position:relative; z-index:3; margin-top:8px; background:transparent; border:none; padding:0; color:rgba(255,255,255,0.56); font-size:12px; font-weight:500; letter-spacing:0.6px; pointer-events:none; user-select:none; }
            #shared-music-screen.light-bg { color:rgba(18,20,26,0.92); }
            #shared-music-screen.light-bg .mm-bg-scrim { background:linear-gradient(180deg, rgba(255,255,255,0.34) 0%, rgba(255,255,255,0.16) 48%, rgba(255,255,255,0.46) 100%); }
            #shared-music-screen.light-bg .mm-top-song, #shared-music-screen.light-bg .mm-icon-btn, #shared-music-screen.light-bg .mm-tiny-heart, #shared-music-screen.light-bg .mm-cord-svg, #shared-music-screen.light-bg .mm-tr-btn, #shared-music-screen.light-bg .mm-tr-btn.play, #shared-music-screen.light-bg .mm-act-btn:not(.liked), #shared-music-screen.light-bg .mm-mini-lrc, #shared-music-screen.light-bg .mm-lrc-row.active { color:rgba(18,20,26,0.92); }
            #shared-music-screen.light-bg .mm-top-artist, #shared-music-screen.light-bg .mm-dist-pill, #shared-music-screen.light-bg .mm-times, #shared-music-screen.light-bg .mm-lrc-row { color:rgba(18,20,26,0.56); }
            #shared-music-screen.light-bg .mm-duo-ava { border-color:rgba(18,20,26,0.22); box-shadow:0 6px 18px rgba(0,0,0,0.14); }
            #shared-music-screen.light-bg .mm-act-pill { background:rgba(18,20,26,0.08); border-color:rgba(18,20,26,0.1); }
            #shared-music-screen.light-bg .mm-pill-icon { background:rgba(18,20,26,0.1); color:rgba(18,20,26,0.88); }
            #shared-music-screen.light-bg .mm-pill-icon.active { background:rgba(18,20,26,0.9); color:#fff; }
            #shared-music-screen.light-bg .mm-range { background:rgba(18,20,26,0.22); }
            #shared-music-screen.light-bg .mm-range::-webkit-slider-thumb { background:#14161c; }
            .mm-center-stage { flex:1; min-height:0; display:flex; flex-direction:column; align-items:center; justify-content:center; position:relative; margin:6px 0; }
            .mm-vinyl-view { display:flex; flex-direction:column; align-items:center; width:100%; }
            .mm-vinyl-stage { position:relative; width:256px; height:256px; display:flex; align-items:center; justify-content:center; }
            .mm-tonearm { position:absolute; top:-10px; right:10px; z-index:6; width:72px; height:112px; pointer-events:none; transform-origin:54px 16px; transform:rotate(-18deg); transition:transform 0.55s cubic-bezier(0.22,1,0.36,1); filter:drop-shadow(0 6px 12px rgba(0,0,0,0.6)); }
            .mm-tonearm.engaged { transform:rotate(4deg); }
            .mm-vinyl-platter { position:relative; width:244px; height:244px; border-radius:50%; padding:4px; background:radial-gradient(circle, rgba(255,255,255,0.14) 0%, rgba(255,255,255,0.04) 68%, rgba(255,255,255,0.12) 100%); box-shadow:0 22px 56px rgba(0,0,0,0.68); display:flex; align-items:center; justify-content:center; }
            .mm-vinyl-sheen { position:absolute; inset:4px; border-radius:50%; z-index:3; pointer-events:none; background:conic-gradient(from 32deg, rgba(255,255,255,0) 0deg, rgba(255,255,255,0.14) 24deg, rgba(255,255,255,0.02) 56deg, rgba(255,255,255,0) 150deg, rgba(255,255,255,0.12) 204deg, rgba(255,255,255,0.02) 236deg, rgba(255,255,255,0) 360deg); mix-blend-mode:screen; }
            .mm-vinyl-outer { width:236px; height:236px; border-radius:50%; background:repeating-radial-gradient(circle at center, #0c0d10 0px, #0c0d10 1.6px, #181a1f 2.2px, #0f1014 3.4px); border:2px solid #090a0c; display:flex; align-items:center; justify-content:center; position:relative; cursor:pointer; z-index:2; animation:mmSpin 20s linear infinite; animation-play-state:paused; }
            .mm-vinyl-outer.spinning { animation-play-state:running; }
            .mm-vinyl-art { width:128px; height:128px; border-radius:50%; overflow:hidden; background:radial-gradient(circle at 68% 36%, rgba(212,175,122,0.55) 0%, #111114 70%); border:3px solid #101115; display:flex; align-items:center; justify-content:center; }
            .mm-vinyl-art img { width:100%; height:100%; object-fit:cover; display:block; }
            .mm-vinyl-spindle { position:absolute; top:50%; left:50%; transform:translate(-50%,-50%); width:16px; height:16px; border-radius:50%; background:radial-gradient(circle, #090a0d 45%, #2c2e36 65%, #121318 100%); border:1.5px solid rgba(255,255,255,0.28); z-index:4; pointer-events:none; }
            @keyframes mmSpin { from { transform:rotate(0deg); } to { transform:rotate(360deg); } }
            .mm-mini-lrc { margin-top:20px; padding:0 14px; text-align:center; font-size:13px; color:rgba(255,255,255,0.72); max-width:100%; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer; }
            .mm-lyrics-view { display:none; width:100%; height:100%; max-height:330px; overflow-y:auto; text-align:center; padding:28px 10px; mask-image:linear-gradient(180deg, transparent, #000 18%, #000 82%, transparent); -webkit-mask-image:linear-gradient(180deg, transparent, #000 18%, #000 82%, transparent); }
            .mm-lyrics-view.show { display:block; }
            .mm-lrc-row { font-size:14px; line-height:2.3; color:rgba(255,255,255,0.42); cursor:pointer; }
            .mm-lrc-row.active { color:#fff; font-size:15.5px; font-weight:600; }
            .mm-action-bar { display:flex; align-items:center; justify-content:space-between; margin:6px 2px 16px; flex-shrink:0; }
            .mm-act-btn { width:38px; height:38px; border-radius:50%; border:none; background:transparent; color:rgba(255,255,255,0.82); display:flex; align-items:center; justify-content:center; cursor:pointer; }
            .mm-act-btn.liked { color:#e04f5f; }
            .mm-act-pill { display:flex; align-items:center; gap:18px; background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.09); backdrop-filter:blur(12px); border-radius:999px; padding:6px 20px; }
            .mm-pill-icon { width:32px; height:32px; border-radius:50%; border:none; background:rgba(255,255,255,0.14); color:rgba(255,255,255,0.9); display:flex; align-items:center; justify-content:center; cursor:pointer; font-size:12px; font-weight:600; }
            .mm-pill-icon.active { background:#fff; color:#121316; }
            .mm-progress { flex-shrink:0; margin-bottom:14px; }
            .mm-range { -webkit-appearance:none; appearance:none; width:100%; height:2px; background:rgba(255,255,255,0.24); border-radius:999px; outline:none; cursor:pointer; }
            .mm-range::-webkit-slider-thumb { -webkit-appearance:none; width:9px; height:9px; border-radius:50%; background:#fff; }
            .mm-times { display:flex; justify-content:space-between; font-size:10.5px; color:rgba(255,255,255,0.38); margin-top:7px; }
            .mm-transport { display:flex; align-items:center; justify-content:space-between; padding:0 4px; flex-shrink:0; }
            .mm-tr-btn { width:44px; height:44px; border-radius:50%; border:none; background:transparent; color:rgba(255,255,255,0.86); display:flex; align-items:center; justify-content:center; cursor:pointer; }
            .mm-tr-btn.play { width:56px; height:56px; color:#fff; }
            /* 极简悬浮小胶囊 & 侧边隐藏耳标 */
            #mm-mini-bar { position:fixed; right:10px; bottom:126px; z-index:9985; max-width:206px; height:38px; touch-action:none; user-select:none; background:rgba(18,19,22,0.88); backdrop-filter:blur(16px); border:1px solid rgba(255,255,255,0.14); border-radius:999px; padding:4px 6px 4px 5px; display:none; align-items:center; gap:7px; box-shadow:0 8px 24px rgba(0,0,0,0.3); color:#fff; transition:all 0.24s ease; }
            #mm-mini-bar.show { display:flex; }
            #mm-mini-bar.dragging { transition:none !important; }
            #mm-mini-bar.docked { right:0; bottom:132px; width:24px; height:46px; max-width:24px; padding:0; gap:0; justify-content:center; border-radius:12px 0 0 12px; border-right:none; background:rgba(18,19,22,0.72); }
            #mm-mini-bar.docked .mm-mini-disc, #mm-mini-bar.docked .mm-mini-meta, #mm-mini-bar.docked .mm-mini-btn { display:none; }
            .mm-mini-peek { display:none; width:100%; height:100%; align-items:center; justify-content:center; cursor:pointer; color:rgba(255,255,255,0.88); }
            #mm-mini-bar.docked .mm-mini-peek { display:flex; }
            .mm-mini-disc { width:28px; height:28px; border-radius:50%; flex-shrink:0; background:radial-gradient(circle, #111 0%, #26282e 48%, #111 100%); border:1px solid rgba(255,255,255,0.2); display:flex; align-items:center; justify-content:center; cursor:pointer; overflow:hidden; animation:mmSpin 16s linear infinite; animation-play-state:paused; }
            .mm-mini-disc.spinning { animation-play-state:running; }
            .mm-mini-disc-in { width:16px; height:16px; border-radius:50%; overflow:hidden; background:radial-gradient(circle at 65% 35%,#7c654a,#1a1918); }
            .mm-mini-disc-in img { width:100%; height:100%; object-fit:cover; }
            .mm-mini-meta { flex:1; min-width:0; cursor:pointer; }
            .mm-mini-title { font-size:11.5px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
            .mm-mini-btn { width:24px; height:24px; border-radius:50%; border:none; background:rgba(255,255,255,0.1); color:#fff; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0; }
            /* 底部抽屉 */
            .mm-sheet-mask { position:fixed; inset:0; z-index:9995; background:rgba(0,0,0,0.56); display:none; align-items:flex-end; }
            .mm-sheet-mask.show { display:flex; }
            .mm-sheet { width:100%; max-height:78vh; background:rgba(22,23,27,0.96); backdrop-filter:blur(22px); border-top:1px solid rgba(255,255,255,0.12); border-radius:24px 24px 0 0; padding:14px 18px 26px; overflow-y:auto; color:#fff; box-sizing:border-box; }
            .mm-sheet-handle { width:36px; height:4px; border-radius:999px; background:rgba(255,255,255,0.2); margin:0 auto 14px; }
            .mm-sheet-hdr { display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; }
            .mm-sheet-btn { border:1px solid rgba(255,255,255,0.16); background:rgba(255,255,255,0.1); color:#fff; border-radius:999px; padding:5px 12px; font-size:12px; cursor:pointer; }
            .mm-sheet-btn.solid { background:#fff; color:#121316; border-color:transparent; font-weight:600; }
            .mm-row { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px 2px; border-bottom:1px solid rgba(255,255,255,0.07); }
            .mm-input, .mm-select, .mm-textarea { width:100%; background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.14); color:#fff; border-radius:12px; padding:8px 12px; font-size:13px; outline:none; margin-top:6px; box-sizing:border-box; }
            .mm-select option { background:#1c1d22; color:#fff; }
            .mm-switch { width:42px; height:24px; border-radius:999px; border:none; background:rgba(255,255,255,0.2); position:relative; cursor:pointer; flex-shrink:0; }
            .mm-switch::after { content:""; position:absolute; top:3px; left:3px; width:18px; height:18px; border-radius:50%; background:#fff; transition:transform 0.2s; }
            .mm-switch.on { background:#fff; }
            .mm-switch.on::after { background:#121316; transform:translateX(18px); }
            #mm-toast { position:fixed; top:60px; left:50%; transform:translateX(-50%); z-index:9999; background:rgba(24,25,30,0.94); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:999px; padding:7px 14px; font-size:12px; opacity:0; pointer-events:none; transition:opacity 0.2s; }
            #mm-toast.show { opacity:1; }
        `;
        document.head.appendChild(st);
    }

    function ensureScreenDom() {
        if (screenDomReady && document.getElementById('shared-music-screen')) return;
        injectStyles();
        screenDomReady = true;

        if (!document.getElementById('mm-mini-bar')) {
            const mini = document.createElement('div');
            mini.id = 'mm-mini-bar';
            mini.innerHTML = `
                <div class="mm-mini-peek" id="mm-mini-peek"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 18 9 12 15 6"/></svg></div>
                <div class="mm-mini-disc" id="mm-mini-disc"><div class="mm-mini-disc-in" id="mm-mini-art"></div></div>
                <div class="mm-mini-meta" id="mm-mini-meta"><div class="mm-mini-title" id="mm-mini-title"></div></div>
                <button type="button" class="mm-mini-btn mm-mini-play" id="mm-mini-play">${ICON_PLAY_SM}</button>
                <button type="button" class="mm-mini-btn" id="mm-mini-dock" title="收到侧边"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"/></svg></button>
                <button type="button" class="mm-mini-btn" id="mm-mini-hide" title="完全隐藏"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
            `;
            document.body.appendChild(mini);
            mini.querySelector('#mm-mini-play').addEventListener('click', (e) => { e.stopPropagation(); togglePlayPause(); });
            mini.querySelector('#mm-mini-dock').addEventListener('click', (e) => {
                e.stopPropagation(); state.miniDocked = true;
                mini.style.left = ''; mini.style.right = '0px';
                renderMiniBar();
            });
            mini.querySelector('#mm-mini-hide').addEventListener('click', (e) => {
                e.stopPropagation(); state.miniHidden = true;
                void saveState(); renderMiniBar();
                showToast('已完全隐藏，点 + → 一起听可随时进入');
            });
            mini.querySelector('#mm-mini-peek').addEventListener('click', (e) => {
                e.stopPropagation();
                if (state.miniWasDragged) return;
                state.miniDocked = false;
                mini.style.left = ''; mini.style.right = '10px';
                renderMiniBar();
            });
            mini.querySelector('#mm-mini-meta').addEventListener('click', () => { if (!state.miniWasDragged) void openScreen(); });
            mini.querySelector('#mm-mini-disc').addEventListener('click', () => { if (!state.miniWasDragged) void openScreen(); });

            // 悬浮胶囊 & 侧边耳标均可自由拖动
            let mDrag = false, mMoved = false, mSx = 0, mSy = 0, mOl = 0, mOt = 0;
            mini.addEventListener('pointerdown', (e) => {
                if (e.target.closest('button')) return;
                const r = mini.getBoundingClientRect();
                mDrag = true; mMoved = false; state.miniWasDragged = false;
                mSx = e.clientX; mSy = e.clientY; mOl = r.left; mOt = r.top;
            });
            mini.addEventListener('pointermove', (e) => {
                if (!mDrag) return;
                const dx = e.clientX - mSx, dy = e.clientY - mSy;
                if (!mMoved && (Math.abs(dx) > 6 || Math.abs(dy) > 6)) {
                    mMoved = true;
                    mini.classList.add('dragging');
                    try { mini.setPointerCapture(e.pointerId); } catch (err) {}
                }
                if (!mMoved) return;
                const vw = window.innerWidth || 390, vh = window.innerHeight || 800;
                const bw = mini.offsetWidth || 40, bh = mini.offsetHeight || 40;
                const nt = Math.max(44, Math.min(vh - bh - 56, mOt + dy));
                mini.style.bottom = 'auto';
                mini.style.top = `${nt}px`;
                if (state.miniDocked) {
                    mini.style.left = ''; mini.style.right = '0px';
                } else {
                    const nl = Math.max(6, Math.min(vw - bw - 6, mOl + dx));
                    mini.style.right = 'auto';
                    mini.style.left = `${nl}px`;
                }
            });
            const endMDrag = () => {
                if (!mDrag) return;
                mDrag = false;
                mini.classList.remove('dragging');
                if (mMoved) {
                    state.miniWasDragged = true;
                    setTimeout(() => { state.miniWasDragged = false; }, 120);
                }
            };
            mini.addEventListener('pointerup', endMDrag);
            mini.addEventListener('pointercancel', endMDrag);
        }

        if (!document.getElementById('mm-toast')) {
            const t = document.createElement('div');
            t.id = 'mm-toast';
            document.body.appendChild(t);
        }

        if (!document.getElementById('shared-music-screen')) {
            const scr = document.createElement('div');
            scr.id = 'shared-music-screen';
            scr.innerHTML = `
                <div class="mm-bg-layer" id="mm-bg-layer"></div>
                <div class="mm-bg-scrim"></div>
                <div class="mm-shell">
                    <div class="mm-top-bar">
                        <button type="button" class="mm-icon-btn" id="mm-min-btn" aria-label="缩小"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></button>
                        <div class="mm-top-titles">
                            <div class="mm-top-song" id="mm-top-song">一起听</div>
                            <div class="mm-top-artist" id="mm-top-artist"></div>
                        </div>
                        <button type="button" class="mm-icon-btn" id="mm-more-btn" aria-label="设置"><svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg></button>
                    </div>
                    <div class="mm-duo-area">
                        <div class="mm-ava-cord-stage">
                            <div class="mm-ava-pair frame-simple" id="mm-ava-pair">
                                <div class="mm-duo-ava"><div class="mm-duo-ava-in" id="mm-my-ava">我</div></div>
                                <div class="mm-duo-ava right"><div class="mm-duo-ava-in" id="mm-char-ava">Ta</div></div>
                            </div>
                            <div class="mm-dist-pill" id="mm-dist-btn" style="cursor:default;">520km</div>
                        </div>
                    </div>
                    <div class="mm-center-stage">
                        <div class="mm-vinyl-view" id="mm-vinyl-view">
                            <div class="mm-vinyl-stage">
                                <svg class="mm-tonearm" id="mm-tonearm" viewBox="0 0 72 112" fill="none">
                                    <circle cx="54" cy="16" r="10" fill="rgba(255,255,255,0.14)" stroke="rgba(255,255,255,0.45)" stroke-width="1.4"/>
                                    <circle cx="54" cy="16" r="4" fill="rgba(255,255,255,0.82)"/>
                                    <path d="M 52 24 L 44 68 L 28 94" stroke="rgba(255,255,255,0.78)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
                                    <rect x="21" y="90" width="10" height="14" rx="2.5" transform="rotate(32 21 90)" fill="rgba(255,255,255,0.88)"/>
                                </svg>
                                <div class="mm-vinyl-platter">
                                    <div class="mm-vinyl-outer" id="mm-vinyl-disc"><div class="mm-vinyl-art" id="mm-vinyl-art"></div></div>
                                    <div class="mm-vinyl-sheen"></div>
                                    <div class="mm-vinyl-spindle"></div>
                                </div>
                            </div>
                            <div class="mm-mini-lrc" id="mm-mini-lrc"></div>
                        </div>
                        <div class="mm-lyrics-view" id="mm-lyrics-view"></div>
                    </div>
                    <div class="mm-action-bar">
                        <button type="button" class="mm-act-btn" id="mm-like-btn" aria-label="常驻歌单"><svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg></button>
                        <div class="mm-act-pill">
                            <button type="button" class="mm-pill-icon" id="mm-search-open"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg></button>
                            <button type="button" class="mm-pill-icon" id="mm-lrc-toggle">词</button>
                            <button type="button" class="mm-pill-icon" id="mm-upload-quick" aria-label="上传本地音频"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg></button>
                        </div>
                        <button type="button" class="mm-act-btn" id="mm-bg-pick"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg></button>
                    </div>
                    <div class="mm-progress">
                        <input type="range" class="mm-range" id="mm-seek" min="0" max="1000" value="0" />
                        <div class="mm-times"><span id="mm-cur-time">00:00</span><span id="mm-dur-time">00:00</span></div>
                    </div>
                    <div class="mm-transport">
                        <button type="button" class="mm-tr-btn" id="mm-loop-btn"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg></button>
                        <button type="button" class="mm-tr-btn" id="mm-prev-btn"><svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2.2v12H6zm3.8 6 8.2 6V6z"/></svg></button>
                        <button type="button" class="mm-tr-btn play" id="mm-play-btn">${ICON_PLAY}</button>
                        <button type="button" class="mm-tr-btn" id="mm-next-btn"><svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M6 18 14.2 12 6 6v12zM15.8 6v12H18V6h-2.2z"/></svg></button>
                        <button type="button" class="mm-tr-btn" id="mm-pl-open"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="14" y2="18"/></svg></button>
                    </div>
                </div>
                <input type="file" id="mm-file-bg" accept="image/*" style="display:none;" />
                <input type="file" id="mm-file-cover" accept="image/*" style="display:none;" />
                <input type="file" id="mm-file-frame" accept="image/png,image/webp,image/gif" style="display:none;" />
                <input type="file" id="mm-file-audio" accept="audio/*" style="display:none;" />
                <div class="mm-sheet-mask" id="mm-sheet-mask"><div class="mm-sheet" id="mm-sheet-body"></div></div>
            `;
            document.body.appendChild(scr);
            bindScreenEvents(scr);
        }
    }

    function closeSheet() {
        const mask = document.getElementById('mm-sheet-mask');
        if (mask) mask.classList.remove('show');
    }

    function openSheetHtml(html, bindFn) {
        const mask = document.getElementById('mm-sheet-mask');
        const body = document.getElementById('mm-sheet-body');
        if (!mask || !body) return;
        body.innerHTML = `<div class="mm-sheet-handle"></div>${html}`;
        mask.classList.add('show');
        if (typeof bindFn === 'function') bindFn(body);
    }

    function bindScreenEvents(scr) {
        const topBarEl = scr.querySelector('.mm-top-bar');
        let fDrag = false, fSy = 0, fDy = 0;
        topBarEl.addEventListener('pointerdown', (e) => {
            if (e.target.closest('button')) return;
            fDrag = true; fSy = e.clientY; fDy = 0;
            scr.style.transition = 'none';
            try { topBarEl.setPointerCapture(e.pointerId); } catch (err) {}
        });
        topBarEl.addEventListener('pointermove', (e) => {
            if (!fDrag) return;
            fDy = Math.max(0, e.clientY - fSy);
            scr.style.transform = `translateY(${fDy}px)`;
        });
        const endFDrag = () => {
            if (!fDrag) return;
            fDrag = false; scr.style.transition = ''; scr.style.transform = '';
            if (fDy > 90) { scr.classList.remove('active'); state.minimized = true; state.miniDocked = false; renderMiniBar(); }
        };
        topBarEl.addEventListener('pointerup', endFDrag);
        topBarEl.addEventListener('pointercancel', endFDrag);

        scr.querySelector('#mm-min-btn').addEventListener('click', () => {
            scr.classList.remove('active');
            state.minimized = true;
            state.miniDocked = false;
            renderMiniBar();
        });
        scr.querySelector('#mm-play-btn').addEventListener('click', togglePlayPause);
        scr.querySelector('#mm-prev-btn').addEventListener('click', () => stepPlaylistTrack(-1));
        scr.querySelector('#mm-next-btn').addEventListener('click', () => stepPlaylistTrack(1));
        scr.querySelector('#mm-like-btn').addEventListener('click', toggleCurrentPermanent);
        scr.querySelector('#mm-loop-btn').addEventListener('click', () => {
            const modes = ['order', 'single', 'shuffle'];
            state.playMode = modes[(modes.indexOf(state.playMode) + 1) % modes.length];
            const btn = scr.querySelector('#mm-loop-btn');
            btn.innerHTML = MODE_ICONS[state.playMode] || MODE_ICONS.order;
            btn.style.opacity = state.playMode === 'order' ? '0.68' : '1';
            showToast(MODE_LABELS[state.playMode]);
            void saveState();
        });
        scr.querySelector('#mm-lrc-toggle').addEventListener('click', () => { state.lyricsOpen = !state.lyricsOpen; renderPlayerScreen(); });
        scr.querySelector('#mm-mini-lrc').addEventListener('click', () => { state.lyricsOpen = true; renderPlayerScreen(); });
        scr.querySelector('#mm-vinyl-disc').addEventListener('click', () => scr.querySelector('#mm-file-cover').click());
        scr.querySelector('#mm-bg-pick').addEventListener('click', () => scr.querySelector('#mm-file-bg').click());
        scr.querySelector('#mm-seek').addEventListener('input', (e) => {
            if (!audioEl || !Number.isFinite(audioEl.duration) || audioEl.duration <= 0) return;
            audioEl.currentTime = (Number(e.target.value) / 1000) * audioEl.duration;
        });

        scr.querySelector('#mm-file-bg').addEventListener('change', async (e) => {
            const f = e.target.files?.[0]; e.target.value = '';
            if (!f || f.size > MAX_IMAGE_UPLOAD_BYTES) { if (f) showToast('图片请小于 8 MB'); return; }
            await saveCustomMediaBlob(`bg_${getActiveCharId()}`, f);
            await hydrateCustomMedia(getActiveCharId());
            renderPlayerScreen();
            showToast('背景已更换');
        });
        scr.querySelector('#mm-file-cover').addEventListener('change', async (e) => {
            const f = e.target.files?.[0]; e.target.value = '';
            if (!f || f.size > MAX_IMAGE_UPLOAD_BYTES) { if (f) showToast('图片请小于 8 MB'); return; }
            await saveCustomMediaBlob(`cover_${getActiveCharId()}`, f);
            await hydrateCustomMedia(getActiveCharId());
            renderPlayerScreen();
            showToast('唱片封面已更换');
        });
        scr.querySelector('#mm-file-frame').addEventListener('change', async (e) => {
            const f = e.target.files?.[0]; e.target.value = '';
            if (!f || f.size > MAX_IMAGE_UPLOAD_BYTES) { if (f) showToast('头像框图片请小于 8 MB'); return; }
            await saveCustomMediaBlob(`frame_${getActiveCharId()}`, f);
            await hydrateCustomMedia(getActiveCharId());
            renderPlayerScreen();
            showToast('头像框已更新');
        });
        scr.querySelector('#mm-file-audio').addEventListener('change', async (e) => {
            const f = e.target.files?.[0]; e.target.value = '';
            if (f) await handleLocalFileUpload(f, getActiveCharId());
        });

        scr.querySelector('#mm-pl-open').addEventListener('click', openPlaylistSheet);
        scr.querySelector('#mm-search-open').addEventListener('click', openSearchSheet);
        scr.querySelector('#mm-upload-quick').addEventListener('click', () => scr.querySelector('#mm-file-audio').click());
        scr.querySelector('#mm-more-btn').addEventListener('click', openSettingsSheet);
        scr.querySelector('#mm-sheet-mask').addEventListener('click', (e) => { if (e.target.id === 'mm-sheet-mask') closeSheet(); });
    }

    function openPlaylistSheet() {
        const charId = getActiveCharId();
        const cfg = getCharConfig(charId);
        const charName = getCharObj(charId)?.remarkName || getCharObj(charId)?.realName || '角色';
        const rows = cfg.playlist.map(t => `
            <div class="mm-row" data-play-id="${esc(t.id)}">
                <div style="flex:1;min-width:0;cursor:pointer;">
                    <div style="font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(t.name)}</div>
                    <div style="font-size:11px;color:rgba(255,255,255,0.5);">${esc(t.artists || '')}</div>
                </div>
                <button type="button" class="mm-sheet-btn" data-rm-id="${esc(t.id)}">移出</button>
            </div>
        `).join('') || '<div style="font-size:12px;color:rgba(255,255,255,0.5);padding:12px 0;">常驻歌单为空，点左侧红心或上传本地音频即可常驻</div>';

        openSheetHtml(`
            <div class="mm-sheet-hdr"><b>${esc(charName)}的常驻歌单（${cfg.playlist.length}）</b><button type="button" class="mm-sheet-btn solid" id="mm-up-btn">+ 本地上传</button></div>
            <div>${rows}</div>
        `, (b) => {
            b.querySelector('#mm-up-btn').addEventListener('click', () => {
                closeSheet();
                document.getElementById('mm-file-audio')?.click();
            });
            b.addEventListener('click', (e) => {
                const rm = e.target.closest('[data-rm-id]');
                if (rm) { void removeTrackFromPermanent(rm.dataset.rmId, charId).then(openPlaylistSheet); return; }
                const row = e.target.closest('[data-play-id]');
                if (row) {
                    const tr = cfg.playlist.find(x => String(x.id) === row.dataset.playId);
                    if (tr) { closeSheet(); void playTrack(tr, { charId, autoPlay: true }); }
                }
            });
        });
    }

    function openSearchSheet() {
        openSheetHtml(`
            <div class="mm-sheet-hdr"><b>搜歌</b><button type="button" class="mm-sheet-btn" id="mm-sr-close">关闭</button></div>
            <div style="display:flex;gap:8px;margin-bottom:10px;">
                <input type="text" class="mm-input" id="mm-sr-in" style="margin-top:0;border-radius:999px;" placeholder="输入歌名或歌手" />
                <button type="button" class="mm-sheet-btn solid" id="mm-sr-go">搜索</button>
            </div>
            <div id="mm-sr-res"></div>
        `, (b) => {
            b.querySelector('#mm-sr-close').addEventListener('click', closeSheet);
            const run = async () => {
                const q = b.querySelector('#mm-sr-in').value.trim();
                const box = b.querySelector('#mm-sr-res');
                if (!q) return;
                box.innerHTML = '<div style="font-size:12px;color:rgba(255,255,255,0.5);padding:10px 0;">搜索中...</div>';
                try {
                    const res = await apiFetch(`/api/music/search?q=${encodeURIComponent(q)}&limit=10`);
                    const songs = Array.isArray(res?.songs) ? res.songs : [];
                    state.searchResults = songs;
                    box.innerHTML = songs.map((s, i) => `
                        <div class="mm-row" data-sr-idx="${i}">
                            <div style="flex:1;min-width:0;cursor:pointer;">
                                <div style="font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(s.name)}</div>
                                <div style="font-size:11px;color:rgba(255,255,255,0.5);">${esc(s.artists || '')}</div>
                            </div>
                            <button type="button" class="mm-sheet-btn" data-sr-add="${i}">+ 常驻</button>
                        </div>
                    `).join('') || '<div style="font-size:12px;color:rgba(255,255,255,0.5);padding:10px 0;">未找到结果</div>';
                } catch (err) {
                    box.innerHTML = `<div style="font-size:12px;color:#fca5a5;padding:10px 0;">${esc(err.message)}</div>`;
                }
            };
            b.querySelector('#mm-sr-go').addEventListener('click', run);
            b.querySelector('#mm-sr-in').addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
            b.querySelector('#mm-sr-res').addEventListener('click', (e) => {
                const add = e.target.closest('[data-sr-add]');
                if (add) {
                    const song = state.searchResults[Number(add.dataset.srAdd)];
                    if (song) { void addTrackToPermanent({ ...song, source: 'netease' }).then(() => showToast('已加入常驻歌单')); }
                    return;
                }
                const row = e.target.closest('[data-sr-idx]');
                if (row) {
                    const song = state.searchResults[Number(row.dataset.srIdx)];
                    if (song) { closeSheet(); void playTrack({ ...song, source: 'netease', permanent: false }, { autoPlay: true }); }
                }
            });
        });
    }

    function openAlarmSheet() {
        const charId = getActiveCharId();
        const cfg = getCharConfig(charId);
        const tr = cfg.currentTrack;
        if (!tr) { showToast('请先播放一首歌'); return; }
        const cur = audioEl && Number.isFinite(audioEl.currentTime) ? Math.floor(audioEl.currentTime) : 30;
        openSheetHtml(`
            <div class="mm-sheet-hdr"><b>设为小米闹铃</b><button type="button" class="mm-sheet-btn" id="mm-al-close">关闭</button></div>
            <div style="font-size:12px;color:rgba(255,255,255,0.65);margin-bottom:8px;">《${esc(tr.name)}》</div>
            <input type="time" class="mm-input" id="mm-al-time" value="07:30" />
            <input type="text" class="mm-input" id="mm-al-label" value="${esc(tr.name)}" placeholder="闹铃备注" />
            <div style="display:flex;gap:8px;margin-top:8px;">
                <input type="number" class="mm-input" id="mm-al-s" value="${cur}" placeholder="起始秒" />
                <input type="number" class="mm-input" id="mm-al-e" value="${cur + 30}" placeholder="结束秒" />
            </div>
            <div style="margin-top:14px;display:flex;justify-content:space-between;">
                <button type="button" class="mm-sheet-btn" id="mm-al-ai">AI 选副歌</button>
                <button type="button" class="mm-sheet-btn solid" id="mm-al-ok">确认设置</button>
            </div>
        `, (b) => {
            b.querySelector('#mm-al-close').addEventListener('click', closeSheet);
            b.querySelector('#mm-al-ai').addEventListener('click', async () => {
                showToast('正在识别副歌...');
                const lines = await fetchLyricsForTrack(tr);
                const win = await askAiForChorusWindow(tr.name, lines, (tr.duration_ms || 180000) / 1000);
                b.querySelector('#mm-al-s').value = String(win.startSec);
                b.querySelector('#mm-al-e').value = String(win.endSec);
                showToast(`已定位 ${fmtSec(win.startSec)}-${fmtSec(win.endSec)}`);
            });
            b.querySelector('#mm-al-ok').addEventListener('click', () => {
                const [hh, mm] = String(b.querySelector('#mm-al-time').value).split(':').map(Number);
                const startSec = Number(b.querySelector('#mm-al-s').value) || 0;
                const endSec = Number(b.querySelector('#mm-al-e').value) || (startSec + 30);
                const label = b.querySelector('#mm-al-label').value.trim() || tr.name;
                closeSheet();
                void trimAndSetXiaomiAlarm(tr, { hour: hh, minute: mm, label, startSec, endSec, charId });
            });
        });
    }

    function openSettingsSheet() {
        const charId = getActiveCharId();
        const cfg = getCharConfig(charId);
        const chars = listAllCharacters();
        const charOptions = chars.length
            ? chars.map(c => `<option value="${esc(c.id)}" ${String(c.id) === charId ? 'selected' : ''}>${esc(c.remarkName || c.realName || c.id)}</option>`).join('')
            : `<option value="${esc(charId)}" selected>当前角色</option>`;

        openSheetHtml(`
            <div class="mm-sheet-hdr"><b>设置</b><button type="button" class="mm-sheet-btn" id="mm-st-close">完成</button></div>
            <div class="mm-row"><span>当前角色</span><select class="mm-select" id="mm-st-char" style="width:130px;margin-top:0;">${charOptions}</select></div>
            <div class="mm-row"><span>该角色一起听开关</span><button type="button" class="mm-switch ${cfg.enabled ? 'on' : ''}" id="mm-st-char-en"></button></div>
            <div class="mm-row"><span>听歌与闹铃自动写入长期记忆</span><button type="button" class="mm-switch ${state.autoSaveMemory ? 'on' : ''}" id="mm-st-mem"></button></div>
            <div class="mm-row"><span>缩小时完全隐藏悬浮条</span><button type="button" class="mm-switch ${state.miniHidden ? 'on' : ''}" id="mm-st-hide-mini"></button></div>
            <div class="mm-row"><span>背景图</span><div style="display:flex;gap:6px;"><button type="button" class="mm-sheet-btn" id="mm-st-bg">更换</button><button type="button" class="mm-sheet-btn" id="mm-st-bg-rst">恢复</button></div></div>
            <div class="mm-row"><span>头像框样式</span><select class="mm-select" id="mm-st-frame" style="width:130px;margin-top:0;"><option value="simple" ${state.avatarFrame === 'simple' ? 'selected' : ''}>基础细环</option><option value="none" ${state.avatarFrame === 'none' ? 'selected' : ''}>无边框</option><option value="double" ${state.avatarFrame === 'double' ? 'selected' : ''}>柔光双环</option><option value="dashed" ${state.avatarFrame === 'dashed' ? 'selected' : ''}>虚线胶片</option></select></div>
            <div class="mm-row"><span>自定义头像框图</span><div style="display:flex;gap:6px;"><button type="button" class="mm-sheet-btn" id="mm-st-frm-up">上传</button><button type="button" class="mm-sheet-btn" id="mm-st-frm-rst">清除</button></div></div>
            <div class="mm-row"><span>唱片封面</span><div style="display:flex;gap:6px;"><button type="button" class="mm-sheet-btn" id="mm-st-cov">更换</button><button type="button" class="mm-sheet-btn" id="mm-st-cov-rst">恢复</button></div></div>
            <div style="margin-top:12px;">
                <div style="font-size:12px;color:rgba(255,255,255,0.65);">音乐后台（搜歌、歌词和播放，HTTPS）</div>
                <input type="text" class="mm-input" id="mm-st-srv" value="${esc(state.serverUrl)}" placeholder="${DEFAULT_SERVER_URL}" />
                <button type="button" class="mm-sheet-btn" id="mm-default-url">恢复默认地址</button>
                <input type="password" class="mm-input" id="mm-st-tok" value="${esc(state.token)}" placeholder="访问口令" />
            </div>
            <div style="margin-top:12px;">
                <div style="font-size:12px;color:rgba(255,255,255,0.65);">筛歌和选副歌的独立 AI（全部留空使用主 API，填写时需完整配置）</div>
                <input type="text" class="mm-input" id="mm-st-aurl" value="${esc(state.musicApi?.url || '')}" placeholder="API 地址（选填）" />
                <input type="password" class="mm-input" id="mm-st-akey" value="${esc(state.musicApi?.key || '')}" placeholder="API Key（选填）" />
                <input type="text" class="mm-input" id="mm-st-amod" value="${esc(state.musicApi?.model || '')}" placeholder="模型名（选填）" />
            </div>
            <div style="margin-top:12px;">
                <div style="font-size:12px;color:rgba(255,255,255,0.65);">宽松触发关键词（逗号分隔）</div>
                <textarea class="mm-textarea" id="mm-st-kw" rows="2">${esc(state.triggerKeywords)}</textarea>
            </div>
            <div style="margin-top:14px;display:flex;justify-content:flex-end;">
                <button type="button" class="mm-sheet-btn solid" id="mm-st-save">保存设置</button>
            </div>
        `, (b) => {
            b.querySelector('#mm-st-close').addEventListener('click', closeSheet);
            b.querySelector('#mm-st-char').addEventListener('change', async (e) => {
                state.activeCharId = e.target.value;
                await hydrateCustomMedia(state.activeCharId);
                closeSheet();
                renderPlayerScreen();
            });
            b.querySelector('#mm-st-char-en').addEventListener('click', (e) => {
                cfg.enabled = !cfg.enabled;
                e.currentTarget.classList.toggle('on', cfg.enabled);
                void saveState();
            });
            b.querySelector('#mm-st-hide-mini').addEventListener('click', (e) => {
                state.miniHidden = !state.miniHidden;
                e.currentTarget.classList.toggle('on', state.miniHidden);
                void saveState();
                renderMiniBar();
            });
            b.querySelector('#mm-st-mem').addEventListener('click', (e) => {
                state.autoSaveMemory = !state.autoSaveMemory;
                e.currentTarget.classList.toggle('on', state.autoSaveMemory);
                void saveState();
            });
            b.querySelector('#mm-st-bg').addEventListener('click', () => document.getElementById('mm-file-bg')?.click());
            b.querySelector('#mm-st-bg-rst').addEventListener('click', async () => {
                await saveCustomMediaBlob(`bg_${charId}`, null);
                await hydrateCustomMedia(charId);
                renderPlayerScreen();
                showToast('已恢复默认背景');
            });
            b.querySelector('#mm-st-frame').addEventListener('change', (e) => {
                state.avatarFrame = e.target.value;
                void saveState();
                renderPlayerScreen();
            });
            b.querySelector('#mm-st-frm-up').addEventListener('click', () => document.getElementById('mm-file-frame')?.click());
            b.querySelector('#mm-st-frm-rst').addEventListener('click', async () => {
                await saveCustomMediaBlob(`frame_${charId}`, null);
                await hydrateCustomMedia(charId);
                renderPlayerScreen();
                showToast('已清除自定义头像框');
            });
            b.querySelector('#mm-st-cov').addEventListener('click', () => document.getElementById('mm-file-cover')?.click());
            b.querySelector('#mm-st-cov-rst').addEventListener('click', async () => {
                await saveCustomMediaBlob(`cover_${charId}`, null);
                await hydrateCustomMedia(charId);
                renderPlayerScreen();
                showToast('已恢复默认封面');
            });
            b.querySelector('#mm-default-url').onclick = () => { b.querySelector('#mm-st-srv').value = DEFAULT_SERVER_URL; };
            b.querySelector('#mm-st-save').addEventListener('click', async () => {
                const target = cleanBaseUrl(b.querySelector('#mm-st-srv').value.trim() || DEFAULT_SERVER_URL);
                if (!target || new URL(target).pathname !== '/') return showToast('请填写音乐后台的 HTTPS 域名，不带路径');
                const token = b.querySelector('#mm-st-tok').value.trim();
                const api = {
                    url: b.querySelector('#mm-st-aurl').value.trim(),
                    key: b.querySelector('#mm-st-akey').value.trim(),
                    model: b.querySelector('#mm-st-amod').value.trim()
                };
                if ((api.url || api.key || api.model) && !(completionUrl(api.url) && api.key && api.model))
                    return showToast('请填全独立 API 的 HTTPS 地址、密钥和模型，或全部清空');
                if (target !== state.serverUrl && token && !window.confirm('确认向 ' + target + ' 发送音乐口令？')) return;
                if (api.url && api.url !== state.musicApi.url && !window.confirm('使用 ' + new URL(api.url).origin + ' 进行 AI 筛歌和选副歌？将发送独立密钥、角色设定和最近最多 12 条聊天内容。')) return;
                state.serverUrl = target;
                state.token = token;
                state.musicApi = api;
                state.triggerKeywords = b.querySelector('#mm-st-kw').value.trim() || DEFAULT_TRIGGER_KEYWORDS;
                await saveState();
                closeSheet();
                showToast('设置已保存');
            });
        });
    }

    function updatePlayUi() {
        const playing = !!(audioEl && !audioEl.paused);
        const disc = document.getElementById('mm-vinyl-disc');
        const arm = document.getElementById('mm-tonearm');
        const btn = document.getElementById('mm-play-btn');
        const miniDisc = document.getElementById('mm-mini-disc');
        const miniPlay = document.getElementById('mm-mini-play');
        if (disc) disc.classList.toggle('spinning', playing);
        if (arm) arm.classList.toggle('engaged', playing);
        if (btn) btn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
        if (miniDisc) miniDisc.classList.toggle('spinning', playing);
        if (miniPlay) miniPlay.innerHTML = playing ? ICON_PAUSE_SM : ICON_PLAY_SM;
    }

    function updateProgressUi() {
        const curEl = document.getElementById('mm-cur-time');
        const durEl = document.getElementById('mm-dur-time');
        const slider = document.getElementById('mm-seek');
        if (!audioEl || !slider) return;
        const cfg = getCharConfig(getActiveCharId());
        const cur = audioEl.currentTime || 0;
        const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : ((cfg.currentTrack?.duration_ms || 0) / 1000);
        if (curEl) curEl.textContent = fmtSec(cur);
        if (durEl) durEl.textContent = fmtSec(dur);
        if (dur > 0) slider.value = String(Math.min(1000, Math.floor((cur / dur) * 1000)));
    }

    function renderLyricsUi() {
        const box = document.getElementById('mm-lyrics-view');
        if (!box) return;
        const lines = state.currentLyrics || [];
        if (!lines.length) {
            box.innerHTML = '<div class="mm-lrc-row active">暂无歌词</div>';
            return;
        }
        box.innerHTML = lines.map((l, i) => `<div class="mm-lrc-row" data-idx="${i}" data-sec="${Number(l.sec) || 0}">${esc(l.text)}</div>`).join('');
        box.onclick = (e) => {
            const row = e.target.closest('[data-sec]');
            if (row && audioEl) { audioEl.currentTime = Number(row.dataset.sec) || 0; syncActiveLyricLine(); }
            else { state.lyricsOpen = false; renderPlayerScreen(); }
        };
        syncActiveLyricLine();
    }

    function syncActiveLyricLine() {
        const lines = state.currentLyrics || [];
        const cur = audioEl ? (audioEl.currentTime || 0) : 0;
        let idx = -1;
        for (let i = 0; i < lines.length; i++) {
            if (cur >= (Number(lines[i].sec) || 0) - 0.25) idx = i;
        }
        const curText = idx >= 0 ? (lines[idx]?.text || '') : '';
        const miniLrc = document.getElementById('mm-mini-lrc');
        const barSub = document.getElementById('mm-mini-sub');
        if (miniLrc) miniLrc.textContent = curText;
        if (barSub && curText) barSub.textContent = curText;

        const box = document.getElementById('mm-lyrics-view');
        if (!box || !lines.length) return;
        const rows = box.querySelectorAll('.mm-lrc-row');
        rows.forEach((r, i) => r.classList.toggle('active', i === idx));
        const act = rows[idx];
        if (act && state.lyricsOpen) {
            box.scrollTop = Math.max(0, act.offsetTop - box.offsetTop - box.clientHeight / 2 + act.clientHeight / 2);
        }
    }

    function renderMiniBar() {
        const charId = getActiveCharId();
        const cfg = getCharConfig(charId);
        const active = isActiveListening(charId);
        const scrOpen = !!document.getElementById('shared-music-screen')?.classList.contains('active');
        let bar = document.getElementById('mm-mini-bar');
        if (!active || scrOpen || state.miniHidden) {
            if (bar) bar.classList.remove('show');
            return;
        }
        if (!bar) {
            ensureScreenDom();
            bar = document.getElementById('mm-mini-bar');
            if (!bar) return;
        }
        bar.classList.add('show');
        bar.classList.toggle('docked', !!state.miniDocked);
        const titleEl = document.getElementById('mm-mini-title');
        const subEl = document.getElementById('mm-mini-sub');
        const artEl = document.getElementById('mm-mini-art');
        if (titleEl) titleEl.textContent = cfg.currentTrack?.name || '一起听';
        if (subEl && !subEl.textContent) subEl.textContent = cfg.currentTrack?.artists || '';
        if (artEl) {
            paintCover(artEl, cfg.currentTrack);
        }
        updatePlayUi();
    }

    function renderPlayerScreen() {
        if (!screenDomReady) return;
        const charId = getActiveCharId();
        const cfg = getCharConfig(charId);
        const ch = getCharObj(charId);
        const tr = cfg.currentTrack;

        const scrEl = document.getElementById('shared-music-screen');
        if (scrEl) scrEl.classList.toggle('light-bg', !!state.isLightBg);
        const bgEl = document.getElementById('mm-bg-layer');
        if (bgEl) bgEl.style.backgroundImage = state.bgObjectUrl ? `url(${state.bgObjectUrl})` : '';

        const songEl = document.getElementById('mm-top-song');
        const artistEl = document.getElementById('mm-top-artist');
        if (songEl) songEl.textContent = tr?.name || '一起听';
        if (artistEl) artistEl.textContent = tr?.artists || '';

        const myAvaEl = document.getElementById('mm-my-ava');
        const charAvaEl = document.getElementById('mm-char-ava');
        const myName = ch?.myName || '我';
        const charName = ch?.remarkName || ch?.realName || 'Ta';
        if (myAvaEl) myAvaEl.innerHTML = ch?.myAvatar ? `<img src="${esc(ch.myAvatar)}" alt="" />` : esc(myName.slice(0, 1));
        if (charAvaEl) charAvaEl.innerHTML = ch?.avatar ? `<img src="${esc(ch.avatar)}" alt="" />` : esc(charName.slice(0, 1));
        const pairEl = document.getElementById('mm-ava-pair');
        if (pairEl) {
            pairEl.className = `mm-ava-pair frame-${state.frameObjectUrl ? 'none' : (state.avatarFrame || 'simple')}`;
            pairEl.querySelectorAll('.mm-duo-frame-img').forEach(n => n.remove());
            if (state.frameObjectUrl) {
                pairEl.querySelectorAll('.mm-duo-ava').forEach(slot => {
                    const im = document.createElement('img');
                    im.className = 'mm-duo-frame-img';
                    im.src = state.frameObjectUrl;
                    im.alt = '';
                    slot.appendChild(im);
                });
            }
        }

        const distEl = document.getElementById('mm-dist-btn');
        if (distEl) distEl.textContent = estimateDistanceForChar(charId);

        const artEl = document.getElementById('mm-vinyl-art');
        if (artEl) {
            paintCover(artEl, tr);
        }

        const likeBtn = document.getElementById('mm-like-btn');
        if (likeBtn) { const isPerm = isInPermanentPlaylist(cfg, tr); likeBtn.classList.toggle('liked', isPerm); likeBtn.innerHTML = isPerm ? '<svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>' : '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>'; }

        const vinylView = document.getElementById('mm-vinyl-view');
        const lrcView = document.getElementById('mm-lyrics-view');
        const lrcBtn = document.getElementById('mm-lrc-toggle');
        const loopBtn = document.getElementById('mm-loop-btn');
        if (loopBtn) { loopBtn.innerHTML = MODE_ICONS[state.playMode] || MODE_ICONS.order; loopBtn.style.opacity = state.playMode === 'order' ? '0.68' : '1'; }
        if (vinylView) vinylView.style.display = state.lyricsOpen ? 'none' : 'flex';
        if (lrcView) lrcView.classList.toggle('show', state.lyricsOpen);
        if (lrcBtn) lrcBtn.classList.toggle('active', state.lyricsOpen);

        updatePlayUi();
        updateProgressUi();
        renderLyricsUi();
    }

    async function openScreen() {
        try {
            if (typeof currentChatId !== 'undefined' && currentChatId) state.activeCharId = String(currentChatId);
        } catch (e) {}
        ensureScreenDom();
        await hydrateCustomMedia(getActiveCharId());
        state.minimized = false;
        const scr = document.getElementById('shared-music-screen');
        if (scr) scr.classList.add('active');
        renderMiniBar();
        renderPlayerScreen();
        const cfg = getCharConfig(getActiveCharId());
        if (cfg.currentTrack) void fetchLyricsForTrack(cfg.currentTrack);
    }

    function bindEntryClicks() {
        if (document.__mouxiSharedMusicEntryBound) return;
        document.__mouxiSharedMusicEntryBound = true;
        document.addEventListener('click', (e) => {
            const item = e.target?.closest?.('[data-action="shared-music"]');
            if (item) { e.preventDefault(); e.stopPropagation(); void openScreen(); }
        }, true);
    }

    function initPlugin() {
        bindEntryClicks();
        const tryHook = () => {
            hookBuildLivelyPostscript();
            hookHandleAiReplyContent();
        };
        tryHook();
        const hydrateLazy = () => {
            loadState().then(() => {
                // 纯懒加载：未播放时不注入任何样式与 DOM，不打开音频库，不发网络请求
                if (isActiveListening(getActiveCharId())) renderMiniBar();
            }).catch(() => {});
        };
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => { tryHook(); hydrateLazy(); });
        } else {
            hydrateLazy();
        }
        setTimeout(tryHook, 600);
        setTimeout(tryHook, 2000);
    }

    window.SharedMusicPlugin = {
        openScreen,
        playTrack,
        togglePlayPause,
        toggleCurrentPermanent,
        addTrackToPermanent,
        removeTrackFromPermanent,
        handleLocalFileUpload,
        recordAlarmClip,
        onAlarmRingtoneReady,
        syncMusicEventToLongTermMemory,
        extractMusicDirectives,
        parseChorusJson,
        clampChorusWindow,
        buildPromptHint,
        hasMusicKeywordMatch,
        estimateDistanceForChar,
        getCharConfig,
        getState: () => serializeState(false),
        loadState,
        saveState
    };

    initPlugin();
})();