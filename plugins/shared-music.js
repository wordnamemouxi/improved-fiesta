/**
 * Shared Music & Lyric-Clipped Xiaomi Alarm Plugin (plugins/shared-music.js)
 *
 * 功能：
 * 1. 一起听（共享歌单 + 全局不断歌播放器 + 2 小时有效听歌期防串戏）。
 * 2. 极省 token：关闭或未在听歌时可做到 0 注入；仅在需要时注入极简状态与指令。
 * 3. AI 按热评与 LRC 时间轴歌词选副歌 → 安卓端本地裁剪 + 淡入淡出 → 写入小米系统闹钟铃声。
 * 4. 模块独立，不改动主聊天界面布局。
 */
(() => {
    if (window.__mouxiSharedMusicLoaded) return;
    window.__mouxiSharedMusicLoaded = true;

    const STATE_KEY = 'sharedMusicState';
    const LS_KEY = 'mouxi_shared_music_state';
    const DEFAULT_SERVER_URL = 'https://qty-atomic-encouraging-mistakes.trycloudflare.com';
    const LEASE_MS = 2 * 60 * 60 * 1000;
    const DEFAULT_TRIGGER_KEYWORDS = '歌,曲,唱,哼,铃,一首,这首,那首,哪首,几首,想听,听点,听下,听听,放点,放一,播点,播一,一起听,音乐,旋律,副歌,歌词,高潮,前奏,伴奏,单曲,循环,专辑,歌手,翻唱,原唱,切歌,歌单,点歌,闹钟,闹铃,叫醒,赖床,耳机,外放,音响,钢琴,吉他,电台,白噪音,助眠,网易云,qq音乐,汽水,bgm,ost,live,mv,music,song,playlist';

    const state = {
        masterEnabled: true,
        idleHintEnabled: false,
        keywordTriggerEnabled: true,
        triggerKeywords: DEFAULT_TRIGGER_KEYWORDS,
        serverUrl: DEFAULT_SERVER_URL,
        token: '',
        activeTab: 'player', // player | search | config
        playlist: [],
        currentTrack: null,
        sessionStatus: 'idle', // idle | playing | paused | closed
        leaseExpiresAt: 0,
        lastSearchQuery: '',
        lastSearchResults: [],
        serverHealth: null,
        clipModal: null
    };

    let audioEl = null;
    let heartbeatTimer = null;
    let hookedPrompt = false;
    let hookedHandleAi = false;
    let stateLoaded = false;
    let pendingNativeCbs = new Map();
    let cbSeq = 1;

    function callShowToast(msg) {
        try {
            if (typeof window.showToast === 'function') { window.showToast(msg); return; }
            if (typeof showToast === 'function') { showToast(msg); return; }
        } catch (e) {}
    }

    function callSwitchScreen(id) {
        try {
            if (typeof switchScreen === 'function') { switchScreen(id); return; }
            if (typeof window.switchScreen === 'function') { window.switchScreen(id); return; }
        } catch (e) {}
        document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
        const el = document.getElementById(id);
        if (el) el.classList.add('active');
    }

    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }

    function fmtSec(sec) {
        const s = Math.max(0, Math.floor(Number(sec) || 0));
        const m = Math.floor(s / 60);
        const r = s % 60;
        return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    }

    function cleanBaseUrl(raw) {
        try {
            const u = new URL(String(raw || '').trim());
            if (u.protocol === 'https:' && !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash) return u.origin;
        } catch {}
        return '';
    }

    function isAndroidNative() {
        return !!(window.MouxiAndroid && typeof window.MouxiAndroid.downloadAndTrimAlarmRingtone === 'function');
    }

    function getSerializableState() {
        return {
            masterEnabled: !!state.masterEnabled,
            idleHintEnabled: !!state.idleHintEnabled,
            keywordTriggerEnabled: state.keywordTriggerEnabled !== false,
            triggerKeywords: String(state.triggerKeywords || DEFAULT_TRIGGER_KEYWORDS),
            serverUrl: cleanBaseUrl(state.serverUrl) || DEFAULT_SERVER_URL,
            token: String(state.token || '').trim(),
            playlist: Array.isArray(state.playlist) ? state.playlist.slice(0, 300) : [],
            currentTrack: state.currentTrack || null,
            sessionStatus: state.sessionStatus || 'idle',
            leaseExpiresAt: Number(state.leaseExpiresAt) || 0
        };
    }

    function applyLoadedState(saved) {
        if (!saved || typeof saved !== 'object') return;
        if (typeof saved.masterEnabled === 'boolean') state.masterEnabled = saved.masterEnabled;
        if (typeof saved.idleHintEnabled === 'boolean') state.idleHintEnabled = saved.idleHintEnabled;
        if (typeof saved.keywordTriggerEnabled === 'boolean') state.keywordTriggerEnabled = saved.keywordTriggerEnabled;
        if (typeof saved.triggerKeywords === 'string' && saved.triggerKeywords.trim()) state.triggerKeywords = saved.triggerKeywords.trim();
        if (typeof saved.serverUrl === 'string' && saved.serverUrl.trim()) state.serverUrl = cleanBaseUrl(saved.serverUrl);
        if (typeof saved.token === 'string') state.token = saved.token.trim();
        if (Array.isArray(saved.playlist)) state.playlist = saved.playlist;
        if (saved.currentTrack && typeof saved.currentTrack === 'object') state.currentTrack = saved.currentTrack;
        if (typeof saved.sessionStatus === 'string') state.sessionStatus = saved.sessionStatus;
        if (Number.isFinite(Number(saved.leaseExpiresAt))) state.leaseExpiresAt = Number(saved.leaseExpiresAt);
    }

    async function saveState() {
        const data = getSerializableState();
        try { localStorage.setItem(LS_KEY, JSON.stringify(data)); } catch (e) {}
        try {
            if (typeof dexieDB !== 'undefined' && dexieDB?.globalSettings) {
                const { token, ...settings } = data;
                await dexieDB.globalSettings.put({ key: STATE_KEY, value: settings });
            }
        } catch (e) {}
    }

    async function loadState() {
        try {
            const raw = localStorage.getItem(LS_KEY);
            if (raw) applyLoadedState(JSON.parse(raw));
        } catch (e) {}
        try {
            if (typeof dexieDB !== 'undefined' && dexieDB?.globalSettings) {
                const row = await dexieDB.globalSettings.get(STATE_KEY);
                if (row?.value && !localStorage.getItem(LS_KEY)) applyLoadedState({ ...row.value, token: undefined });
            }
        } catch (e) {}
        stateLoaded = true;
        normalizeLease();
        return state;
    }

    function normalizeLease() {
        if ((state.sessionStatus === 'playing' || state.sessionStatus === 'paused') && state.leaseExpiresAt > 0 && Date.now() > state.leaseExpiresAt) {
            state.sessionStatus = 'closed';
            state.leaseExpiresAt = 0;
        }
    }

    function isActiveListening() {
        normalizeLease();
        return (state.sessionStatus === 'playing' || state.sessionStatus === 'paused')
            && !!state.currentTrack
            && Date.now() <= state.leaseExpiresAt;
    }

    // ==================== 后台 API 请求 ====================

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

    async function apiRequest(path, { method = 'GET', body = null, skipAuth = false } = {}) {
        const base = cleanBaseUrl(state.serverUrl);
        if (!base) throw new Error('请先在音乐设置中填写音乐后台地址');
        const headers = {};
        if (!skipAuth && state.token) headers['X-Music-Token'] = state.token;
        if (body !== null) headers['Content-Type'] = 'application/json';
        const resp = await fetch(`${base}${path}`, {
            method, redirect: 'error', credentials: 'omit',
            headers,
            body: body !== null ? JSON.stringify(body) : undefined
        });
        const text = await resp.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) {}
        if (!resp.ok) {
            const detail = data?.detail || data?.message || text.slice(0, 120) || `HTTP ${resp.status}`;
            throw new Error(detail);
        }
        return data;
    }

    async function syncStateFromServer(silent = true) {
        if (!cleanBaseUrl(state.serverUrl) || !state.token) return null;
        try {
            const data = await apiRequest('/api/music/state');
            if (data?.playlist?.tracks) state.playlist = data.playlist.tracks;
            if (data?.active_listening && data?.session?.track) {
                state.currentTrack = data.session.track;
                state.sessionStatus = data.session.status || 'playing';
                state.leaseExpiresAt = (Number(data.session.lease_expires_at) || 0) * 1000;
            } else if (state.sessionStatus !== 'playing') {
                state.sessionStatus = data?.session?.status || 'idle';
                state.leaseExpiresAt = 0;
            }
            await saveState();
            renderAll();
            return data;
        } catch (err) {
            if (!silent) callShowToast('同步歌单失败：' + (err.message || err));
            return null;
        }
    }

    async function pushSession(action, track = null, positionSec = null) {
        if (!cleanBaseUrl(state.serverUrl) || !state.token) return;
        try {
            await apiRequest('/api/music/session', {
                method: 'POST',
                body: {
                    action,
                    track: track || state.currentTrack,
                    position_sec: positionSec !== null ? Math.floor(positionSec) : Math.floor(audioEl?.currentTime || 0)
                }
            });
        } catch (e) {}
    }

    // ==================== 全局唯一播放器（切页不断歌） ====================

    function ensureAudio() {
        if (audioEl) return audioEl;
        audioEl = document.createElement('audio');
        audioEl.id = 'mouxi-shared-music-audio';
        audioEl.preload = 'metadata';
        audioEl.style.display = 'none';
        document.body.appendChild(audioEl);

        audioEl.addEventListener('play', () => {
            state.sessionStatus = 'playing';
            state.leaseExpiresAt = Date.now() + LEASE_MS;
            saveState();
            pushSession('play');
            startHeartbeat();
            renderMiniBar();
            renderScreenContent();
        });
        audioEl.addEventListener('pause', () => {
            if (state.sessionStatus === 'playing') {
                state.sessionStatus = 'paused';
                state.leaseExpiresAt = Date.now() + LEASE_MS;
                saveState();
                pushSession('pause');
                renderMiniBar();
                renderScreenContent();
            }
        });
        audioEl.addEventListener('ended', () => {
            const next = getNextTrack(1);
            if (next) {
                playTrack(next);
            } else {
                state.sessionStatus = 'closed';
                state.leaseExpiresAt = 0;
                saveState();
                pushSession('finish');
                stopHeartbeat();
                renderMiniBar();
                renderScreenContent();
            }
        });
        audioEl.addEventListener('timeupdate', () => {
            updateProgressUi();
        });
        audioEl.addEventListener('error', () => {
            callShowToast('该歌曲无法播放（可能需在后台配置网易云会员 Cookie 或受地区限制）');
        });
        return audioEl;
    }

    function startHeartbeat() {
        stopHeartbeat();
        heartbeatTimer = setInterval(() => {
            if (audioEl && !audioEl.paused && state.currentTrack) {
                state.leaseExpiresAt = Date.now() + LEASE_MS;
                pushSession('heartbeat');
            }
        }, 5 * 60 * 1000);
    }

    function stopHeartbeat() {
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
    }

    function getNextTrack(delta) {
        if (!state.playlist.length || !state.currentTrack) return null;
        const idx = state.playlist.findIndex(t => String(t.id) === String(state.currentTrack.id));
        if (idx < 0) return state.playlist[0] || null;
        const nextIdx = (idx + delta + state.playlist.length) % state.playlist.length;
        return state.playlist[nextIdx] || null;
    }

    let pendingSong, songBlob, coverRequest;
    async function mediaBlob(url, controller, limit) {
        if (!state.token) throw new Error('请先设置音乐口令');
        const r = await fetch(url, { headers: { 'X-Music-Token': state.token },
            credentials: 'omit', redirect: 'error', signal: controller.signal });
        if (!r.ok) throw new Error('无法获取媒体文件 (HTTP ' + r.status + ')');
        const reader = r.body.getReader();
        let size = 0;
        const parts = [];
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > limit) {
                controller.abort();
                throw new Error('媒体文件过大');
            }
            parts.push(value);
        }
        return URL.createObjectURL(new Blob(parts, {type: r.headers.get('Content-Type') || 'audio/mpeg'}));
    }

    function showCover(img, url) {
        coverRequest?.abort();
        coverRequest = new AbortController();
        mediaBlob(url, coverRequest, 6 * 1024 * 1024).then(src => {
            if (!img.isConnected) return URL.revokeObjectURL(src);
            img.onload = img.onerror = () => URL.revokeObjectURL(src);
            img.src = src;
        }).catch(() => { img.hidden = true; });
    }

    async function playTrack(track) {
        if (!track || !track.id) return;
        const url = buildStreamUrl(track.id);
        if (!url) {
            callShowToast('请先填写音乐后台地址和口令');
            return;
        }
        pendingSong?.abort();
        const request = pendingSong = new AbortController();
        let src;
        try {
            callShowToast('正在加载音乐…');
            src = await mediaBlob(url, request, 32 * 1024 * 1024);
        } catch (e) {
            if (!request.signal.aborted || e.name !== 'AbortError') callShowToast(e.message);
            return;
        }
        if (request.signal.aborted) return URL.revokeObjectURL(src);
        const a = ensureAudio();
        if (songBlob) URL.revokeObjectURL(songBlob);
        state.currentTrack = track;
        state.sessionStatus = 'paused';
        a.src = songBlob = src;
        await saveState();
        renderAll();
        try {
            await a.play();
        } catch (err) {
            callShowToast('音频已就绪，请点播放键开始播放');
        }
    }

    function togglePlayPause() {
        const a = ensureAudio();
        if (!state.currentTrack) {
            if (state.playlist.length) playTrack(state.playlist[0]);
            else callShowToast('歌单还是空的，先去搜一首歌吧');
            return;
        }
        if (!a.src) {
            playTrack(state.currentTrack);
            return;
        }
        if (a.paused) a.play().catch(() => callShowToast('请再次点击播放'));
        else a.pause();
    }

    function closeListeningSession() {
        pendingSong?.abort();
        if (songBlob) URL.revokeObjectURL(songBlob);
        songBlob = null;
        if (audioEl) {
            try { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load(); } catch (e) {}
        }
        stopHeartbeat();
        state.sessionStatus = 'closed';
        state.leaseExpiresAt = 0;
        saveState();
        pushSession('close');
        renderAll();
        callShowToast('已结束一起听，不会再向 AI 同步听歌状态');
    }

    // ==================== AI 按热评与歌词选副歌（独立调用，不污染聊天记录） ====================

    function clampChorusWindow(start, end, durationSec) {
        const dur = Math.max(0, Math.floor(Number(durationSec) || 0));
        let s = Math.max(0, Math.floor(Number(start) || 0));
        let e = Math.floor(Number(end) || 0);
        if (dur > 0 && dur <= 45) return { start: 0, end: dur };
        if (e <= s + 5) e = s + 38;
        if (e - s > 60) e = s + 45;
        if (e - s < 15) e = s + 30;
        if (dur > 0 && e > dur) {
            e = dur;
            s = Math.max(0, e - 35);
        }
        return { start: s, end: e };
    }

    function parseChorusJson(rawText) {
        const text = String(rawText || '').trim();
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) return null;
        try {
            const obj = JSON.parse(m[0]);
            const start = Number(obj.start);
            const end = Number(obj.end);
            if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
            return {
                start: Math.floor(start),
                end: Math.floor(end),
                reason: String(obj.reason || '').trim().slice(0, 40)
            };
        } catch (e) {
            return null;
        }
    }

    async function pickChorusWithAi(detail, moodNote = '') {
        const song = detail?.song || {};
        const durSec = Math.round((song.duration_ms || 0) / 1000);
        const fallback = detail?.auto_chorus || { start: 0, end: Math.min(durSec || 38, 38), reason: '自动定位副歌' };

        const api = window.db?.apiSettings;
        if (!api?.url || !api?.key || !api?.model) {
            return { ...clampChorusWindow(fallback.start, fallback.end, durSec), reason: fallback.reason, source: 'auto' };
        }

        const lines = Array.isArray(detail?.lyrics_lines) ? detail.lyrics_lines : [];
        if (!lines.length) {
            return { ...clampChorusWindow(fallback.start, fallback.end, durSec), reason: '纯音乐/无歌词，已自动取中段', source: 'auto' };
        }

        const commentsText = (detail.hot_comments || []).slice(0, 4).map(c => `- ${c.content}`).join('\n') || '无';
        const lrcText = lines.slice(0, 90).map(l => `[${l.time_tag}](${Math.floor(l.sec)}s) ${l.text}`).join('\n');

        const prompt = [
            `歌曲：《${song.name || ''}》 - ${song.artists || ''}（专辑：${song.album || '未知'}，总长 ${durSec || '未知'} 秒）`,
            `闹钟用途/风格需求：${moodNote || '适合做起床闹铃的高潮副歌'}`,
            `网易云热评参考：\n${commentsText}`,
            `带秒数歌词：\n${lrcText}`,
            `请结合歌曲风格、热评和歌词，挑出最适合做闹钟铃声的 30~45 秒高潮副歌片段（可提前 1 秒切入）。`,
            `只输出严格 JSON，不要其他解释：{"start":开始秒数整数,"end":结束秒数整数,"reason":"15字以内简短理由"}`
        ].join('\n\n');

        try {
            const base = String(api.url).trim().replace(/\/+$/, '');
            const endpoint = /\/chat\/completions$/i.test(base)
                ? base
                : (/\/v1$/i.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`);

            const resp = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${api.key}`
                },
                body: JSON.stringify({
                    model: api.model,
                    messages: [{ role: 'user', content: prompt }],
                    temperature: 0.2,
                    max_tokens: 180
                })
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const json = await resp.json();
            const content = json?.choices?.[0]?.message?.content || '';
            const parsed = parseChorusJson(content);
            if (!parsed) throw new Error('JSON parse failed');
            const clamped = clampChorusWindow(parsed.start, parsed.end, durSec);
            return { ...clamped, reason: parsed.reason || 'AI 按歌词与热评选定副歌', source: 'ai' };
        } catch (e) {
            return { ...clampChorusWindow(fallback.start, fallback.end, durSec), reason: fallback.reason || '已自动定位副歌', source: 'auto' };
        }
    }

    // ==================== 安卓原生裁剪 + 写小米闹钟 ====================

    function downloadAndTrimOnAndroid(songId, title, startSec, endSec) {
        return new Promise((resolve, reject) => {
            if (!isAndroidNative()) {
                reject(new Error('当前为网页预览模式，裁剪写入小米系统闹钟需要在安卓安装包内运行'));
                return;
            }
            const streamUrl = buildStreamUrl(songId, 'exhigh');
            if (!streamUrl || !state.token) {
                reject(new Error('未配置音乐后台地址'));
                return;
            }
            const cbId = 'mc_' + (cbSeq++) + '_' + Date.now();
            const timer = setTimeout(() => {
                pendingNativeCbs.delete(cbId);
                reject(new Error('安卓端下载裁剪超时（请检查网络与服务器连接）'));
            }, 60000);
            pendingNativeCbs.set(cbId, {
                resolve: (res) => { clearTimeout(timer); resolve(res); },
                reject: (err) => { clearTimeout(timer); reject(err); }
            });
            try {
                window.MouxiAndroid.downloadAndTrimAlarmRingtone(
                    streamUrl,
                    state.token || '',
                    String(title || '音乐闹铃'),
                    Math.max(0, Math.floor(Number(startSec) || 0)),
                    Math.max(5, Math.floor(Number(endSec) || 38)),
                    cbId
                );
            } catch (err) {
                clearTimeout(timer);
                pendingNativeCbs.delete(cbId);
                reject(err);
            }
        });
    }

    function onAlarmRingtoneReady(cbId, jsonStr) {
        const entry = pendingNativeCbs.get(cbId);
        if (!entry) return;
        pendingNativeCbs.delete(cbId);
        let parsed = null;
        try { parsed = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr; } catch (e) {}
        if (parsed?.ok && parsed.uri) {
            entry.resolve(parsed);
        } else {
            entry.reject(new Error(parsed?.error || '音频裁剪或写入闹钟目录失败'));
        }
    }

    async function createMusicAlarm({ song, startSec, endSec, hour, minute, label, daysCsv = '' }) {
        const title = `${song.name || '音乐闹铃'}${song.artists ? '-' + song.artists : ''}`;
        callShowToast(`正在下载并截取《${song.name}》(${fmtSec(startSec)}-${fmtSec(endSec)})…`);
        const clip = await downloadAndTrimOnAndroid(song.id, title, startSec, endSec);
        const alarmLabel = (label || `🎵 ${song.name}`).trim();

        let alarmResult = { ok: false };
        if (window.MouxiAndroid && typeof window.MouxiAndroid.setSystemAlarm === 'function') {
            const raw = window.MouxiAndroid.setSystemAlarm(
                Number(hour),
                Number(minute),
                alarmLabel,
                String(daysCsv || ''),
                clip.uri,
                true
            );
            try { alarmResult = JSON.parse(raw); } catch (e) {}
        }
        if (alarmResult?.ok) {
            callShowToast(`已向系统提交《${song.name}》闹铃，请在时钟中核对 ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} 和铃声`);
        } else {
            callShowToast(`铃声已存入小米闹钟目录，但自动拉起闹钟失败：${alarmResult?.reason || alarmResult?.error || '请手动选择'}`);
        }
        return { clip, alarmResult };
    }

    // ==================== AI 指令解析与无感拦截 ====================

    function extractMusicDirectives(text) {
        const raw = String(text || '');
        const playRe = /\[MUSIC_PLAY:([^\]]+)\]/gi;
        const alarmRe = /\[MUSIC_ALARM:([^\]]+)\]/gi;
        const plays = [];
        const alarms = [];
        let m;
        while ((m = playRe.exec(raw)) !== null) {
            const q = m[1].trim();
            if (q) plays.push(q);
        }
        while ((m = alarmRe.exec(raw)) !== null) {
            const parts = m[1].split('|').map(s => s.trim());
            const query = parts[0] || '';
            const timeMatch = (parts[1] || '').match(/^(\d{1,2}):(\d{2})$/);
            if (query && timeMatch) {
                const hour = Number(timeMatch[1]);
                const minute = Number(timeMatch[2]);
                if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
                    alarms.push({
                        query,
                        hour,
                        minute,
                        label: parts[2] || `🎵 ${query}`,
                        daysCsv: parts[3] || ''
                    });
                }
            }
        }
        const cleaned = raw
            .replace(playRe, '')
            .replace(alarmRe, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        return { cleaned, plays, alarms };
    }

    async function handleAiMusicPlay(query) {
        try {
            const res = await apiRequest(`/api/music/search?q=${encodeURIComponent(query)}&limit=5`);
            const song = res?.songs?.[0];
            if (!song) {
                callShowToast(`未搜到歌曲「${query}」`);
                return;
            }
            await apiRequest('/api/music/playlist/add', { method: 'POST', body: { ...song, added_by: 'ai' } }).catch(() => {});
            await syncStateFromServer(true);
            await playTrack(song);
            callShowToast(`正在一起听《${song.name}》`);
        } catch (err) {
            callShowToast('AI 点歌失败：' + (err.message || err));
        }
    }

    let alarmBusy = false;
    async function handleAiMusicAlarm(item) {
        if (alarmBusy || !isAndroidNative() || document.hidden || !state.token) return;
        alarmBusy = true;
        try {
            const when = fmtSec(item.hour * 60 + item.minute);
            if (!window.confirm('允许 AI 搜索并裁剪《' + item.query + '》，设置 ' + when +
                ' 的系统闹钟？\n重复日期：' + (item.daysCsv || '仅一次') + '\n备注：' + item.label)) return;
            const res = await apiRequest(`/api/music/search?q=${encodeURIComponent(item.query)}&limit=5`);
            const song = res?.songs?.[0];
            if (!song) {
                callShowToast(`未搜到闹铃歌曲「${item.query}」`);
                return;
            }
            const detail = await apiRequest(`/api/music/detail/${encodeURIComponent(song.id)}`);
            const picked = await pickChorusWithAi(detail, item.label);
            await createMusicAlarm({
                song: detail.song || song,
                startSec: picked.start,
                endSec: picked.end,
                hour: item.hour,
                minute: item.minute,
                label: item.label,
                daysCsv: item.daysCsv
            });
        } catch (err) {
            callShowToast('音乐闹铃设置失败：' + (err.message || err));
        } finally {
            alarmBusy = false;
        }
    }

    function parseTriggerKeywords(raw) {
        return String(raw || DEFAULT_TRIGGER_KEYWORDS)
            .split(/[,，、|\n\s]+/)
            .map(s => s.trim().toLowerCase())
            .filter(Boolean);
    }

    function collectRecentContextText(chat, historySlice) {
        const chunks = [];
        const list = [];
        if (Array.isArray(historySlice) && historySlice.length) {
            list.push(...historySlice.slice(-8));
        }
        if (chat && Array.isArray(chat.history) && chat.history.length) {
            list.push(...chat.history.slice(-8));
        }
        const seen = new Set();
        for (const msg of list) {
            if (!msg || typeof msg !== 'object' || seen.has(msg)) continue;
            seen.add(msg);
            for (const field of ['content', 'thinking', 'reasoning', 'reasoning_content', 'text']) {
                const v = msg[field];
                if (typeof v === 'string' && v.trim()) chunks.push(v);
            }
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
        if (!text) return false;
        return keywords.some(kw => text.includes(kw));
    }

    function buildPromptHint(chat, historySlice) {
        if (!state.masterEnabled || !state.token || !cleanBaseUrl(state.serverUrl)) return '';
        const count = Array.isArray(state.playlist) ? state.playlist.length : 0;
        if (isActiveListening() && state.currentTrack) {
            const verb = state.sessionStatus === 'playing' ? '正一起听' : '一起听暂停';
            const artist = state.currentTrack.artists ? `-${state.currentTrack.artists}` : '';
            return `<music_context>\n状态：${verb}《${state.currentTrack.name}》${artist}，共享歌单共${count}首。\n规则：此段仅作独立音乐参考，不要因此强行切歌或选歌，也不要影响人设与正常回复；仅在对方明确要求或对话确实需要时，才附加 [MUSIC_PLAY:歌名] 或 [MUSIC_ALARM:歌名|HH:MM|备注]。\n</music_context>`;
        }
        if (state.idleHintEnabled || (state.keywordTriggerEnabled && hasMusicKeywordMatch(chat, historySlice))) {
            return `<music_context>\n状态：当前未在播放，共享歌单共${count}首。\n规则：此段仅因对话偶然提及相关词而提供，仅供参考，不代表必须选歌、放歌或设闹铃；不要强行触发或打断正常聊天，仅在确实需要时才附加 [MUSIC_PLAY:歌名] 或 [MUSIC_ALARM:歌名|HH:MM|备注]。\n</music_context>`;
        }
        return '';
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
            if (!state.masterEnabled || !state.token || typeof rawContent !== 'string' || (!rawContent.includes('[MUSIC_PLAY:') && !rawContent.includes('[MUSIC_ALARM:'))) {
                return orig.call(this, rawContent, ...rest);
            }
            const { cleaned, plays, alarms } = extractMusicDirectives(rawContent);
            plays.forEach(q => { void handleAiMusicPlay(q); });
            if (alarms.length && !rest[3]) void handleAiMusicAlarm(alarms[0]);
            return orig.call(this, cleaned, ...rest);
        };
    }

    // ==================== 紧凑独立界面 (#shared-music-screen) ====================

    function injectStyles() {
        if (document.getElementById('mouxi-shared-music-style')) return;
        const st = document.createElement('style');
        st.id = 'mouxi-shared-music-style';
        st.textContent = `
            #shared-music-screen { background:#f6f7f9; color:#1f2328; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
            .mm-hdr { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:12px 14px; background:#fff; border-bottom:1px solid #eaeef2; position:sticky; top:0; z-index:5; }
            .mm-hdr-left { display:flex; align-items:center; gap:8px; min-width:0; }
            .mm-btn-icon { border:1px solid #d0d7de; background:#fff; border-radius:8px; padding:5px 10px; font-size:12px; cursor:pointer; color:#24292f; }
            .mm-title { font-size:15px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
            .mm-tabs { display:flex; gap:6px; padding:8px 12px; background:#fff; border-bottom:1px solid #eaeef2; }
            .mm-tab { flex:1; border:1px solid #d0d7de; background:#f6f8fa; color:#57606a; border-radius:8px; padding:6px 8px; font-size:12px; font-weight:500; cursor:pointer; }
            .mm-tab.active { background:#1f2328; color:#fff; border-color:#1f2328; }
            .mm-body { padding:12px; padding-bottom:84px; overflow-y:auto; height:calc(100% - 102px); box-sizing:border-box; }
            .mm-card { background:#fff; border:1px solid #eaeef2; border-radius:12px; padding:12px; margin-bottom:10px; }
            .mm-now { display:flex; gap:10px; align-items:center; }
            .mm-cover { width:52px; height:52px; border-radius:10px; background:#eaeef2; object-fit:cover; flex-shrink:0; display:flex; align-items:center; justify-content:center; font-size:20px; color:#8c959f; }
            .mm-meta { flex:1; min-width:0; }
            .mm-song-name { font-size:14px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
            .mm-song-sub { font-size:12px; color:#57606a; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin-top:2px; }
            .mm-controls { display:flex; align-items:center; gap:6px; margin-top:10px; flex-wrap:wrap; }
            .mm-pill { border:1px solid #d0d7de; background:#fff; color:#24292f; border-radius:999px; padding:4px 10px; font-size:12px; cursor:pointer; }
            .mm-pill.primary { background:#1f2328; color:#fff; border-color:#1f2328; }
            .mm-pill.danger { color:#cf222e; border-color:#f5c2c7; background:#fff5f5; }
            .mm-progress-row { display:flex; align-items:center; gap:8px; margin-top:8px; font-size:11px; color:#57606a; }
            .mm-progress-row input[type=range] { flex:1; min-width:0; }
            .mm-row { display:flex; align-items:center; gap:8px; padding:8px 0; border-bottom:1px solid #f0f2f5; }
            .mm-row:last-child { border-bottom:none; }
            .mm-row-info { flex:1; min-width:0; cursor:pointer; }
            .mm-row-acts { display:flex; gap:4px; flex-shrink:0; }
            .mm-mini-btn { border:1px solid #d0d7de; background:#fff; border-radius:6px; padding:3px 7px; font-size:11px; cursor:pointer; color:#24292f; }
            .mm-mini-btn.accent { background:#eef6ff; border-color:#b6d4fe; color:#0969da; }
            .mm-input { width:100%; box-sizing:border-box; padding:8px 10px; border-radius:8px; border:1px solid #d0d7de; font-size:13px; background:#fff; }
            .mm-flex { display:flex; gap:6px; align-items:center; }
            .mm-badge { display:inline-block; font-size:11px; padding:2px 7px; border-radius:999px; background:#eef6ff; color:#0969da; }
            .mm-badge.off { background:#f0f2f5; color:#57606a; }
            .mm-mini-bar { position:fixed; right:12px; bottom:74px; z-index:9990; display:none; align-items:center; gap:6px; max-width:250px; background:rgba(31,35,40,0.92); color:#fff; padding:6px 10px; border-radius:999px; box-shadow:0 4px 14px rgba(0,0,0,0.22); font-size:12px; backdrop-filter:blur(6px); }
            .mm-mini-bar.show { display:flex; }
            .mm-mini-bar-title { max-width:120px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer; }
            .mm-mini-bar button { border:none; background:rgba(255,255,255,0.16); color:#fff; border-radius:999px; width:24px; height:24px; font-size:11px; cursor:pointer; display:flex; align-items:center; justify-content:center; }
            .mm-modal-bg { position:fixed; inset:0; background:rgba(0,0,0,0.45); z-index:10050; display:flex; align-items:center; justify-content:center; padding:14px; }
            .mm-modal { background:#fff; border-radius:14px; width:100%; max-width:380px; max-height:84vh; overflow-y:auto; padding:14px; box-sizing:border-box; }
            .mm-lrc-box { max-height:130px; overflow-y:auto; background:#f6f8fa; border:1px solid #eaeef2; border-radius:8px; padding:8px; font-size:11px; line-height:1.6; color:#333; margin:8px 0; }
            .mm-comment-box { background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:7px 9px; font-size:11px; color:#78350f; margin:6px 0; }
        `;
        document.head.appendChild(st);
    }

    function ensureScreenDom() {
        injectStyles();
        if (!document.getElementById('shared-music-screen')) {
            const sc = document.createElement('div');
            sc.id = 'shared-music-screen';
            sc.className = 'screen';
            sc.innerHTML = `
                <div class="mm-hdr">
                    <div class="mm-hdr-left">
                        <button type="button" class="mm-btn-icon" id="mm-back-btn">返回</button>
                        <div class="mm-title">一起听与音乐闹铃</div>
                    </div>
                    <label style="display:flex;align-items:center;gap:6px;font-size:12px;">
                        <span id="mm-master-label">已开启</span>
                        <input type="checkbox" id="mm-master-toggle">
                    </label>
                </div>
                <div class="mm-tabs">
                    <button type="button" class="mm-tab" data-mm-tab="player">一起听</button>
                    <button type="button" class="mm-tab" data-mm-tab="search">搜歌/剪闹铃</button>
                    <button type="button" class="mm-tab" data-mm-tab="config">后台设置</button>
                </div>
                <div class="mm-body" id="mm-body"></div>
            `;
            (document.getElementById('home-screen')?.parentElement || document.body).appendChild(sc);

            sc.querySelector('#mm-back-btn').addEventListener('click', () => callSwitchScreen('home-screen'));
            sc.querySelector('#mm-master-toggle').addEventListener('change', (e) => {
                state.masterEnabled = e.target.checked;
                saveState();
                renderScreenHeader();
            });
            sc.querySelectorAll('[data-mm-tab]').forEach(btn => {
                btn.addEventListener('click', () => {
                    state.activeTab = btn.dataset.mmTab;
                    renderScreenContent();
                });
            });
        }
        if (!document.getElementById('mm-mini-bar')) {
            const bar = document.createElement('div');
            bar.id = 'mm-mini-bar';
            bar.className = 'mm-mini-bar';
            bar.innerHTML = `
                <span class="mm-mini-bar-title" id="mm-mini-title"></span>
                <button type="button" id="mm-mini-play" title="播放/暂停">▶</button>
                <button type="button" id="mm-mini-close" title="结束一起听">✕</button>
            `;
            document.body.appendChild(bar);
            bar.querySelector('#mm-mini-title').addEventListener('click', openScreen);
            bar.querySelector('#mm-mini-play').addEventListener('click', togglePlayPause);
            bar.querySelector('#mm-mini-close').addEventListener('click', closeListeningSession);
        }
    }

    function renderScreenHeader() {
        const sw = document.getElementById('mm-master-toggle');
        const lb = document.getElementById('mm-master-label');
        if (sw) sw.checked = !!state.masterEnabled;
        if (lb) lb.textContent = state.masterEnabled ? '已开启' : '已关闭';
    }

    function renderMiniBar() {
        const bar = document.getElementById('mm-mini-bar');
        if (!bar) return;
        const active = isActiveListening();
        bar.classList.toggle('show', active);
        if (!active) return;
        const titleEl = document.getElementById('mm-mini-title');
        const playBtn = document.getElementById('mm-mini-play');
        if (titleEl) titleEl.textContent = `🎵 ${state.currentTrack?.name || ''}`;
        if (playBtn) playBtn.textContent = (audioEl && !audioEl.paused) ? '❚❚' : '▶';
    }

    function updateProgressUi() {
        const curEl = document.getElementById('mm-cur-time');
        const durEl = document.getElementById('mm-dur-time');
        const slider = document.getElementById('mm-seek');
        if (!audioEl || !slider) return;
        const cur = audioEl.currentTime || 0;
        const dur = Number.isFinite(audioEl.duration) ? audioEl.duration : ((state.currentTrack?.duration_ms || 0) / 1000);
        if (curEl) curEl.textContent = fmtSec(cur);
        if (durEl) durEl.textContent = fmtSec(dur);
        if (dur > 0) slider.value = String(Math.min(1000, Math.floor((cur / dur) * 1000)));
    }

    function renderScreenContent() {
        renderScreenHeader();
        const sc = document.getElementById('shared-music-screen');
        const body = document.getElementById('mm-body');
        if (!sc || !body) return;
        sc.querySelectorAll('[data-mm-tab]').forEach(b => b.classList.toggle('active', b.dataset.mmTab === state.activeTab));

        if (state.activeTab === 'player') {
            const t = state.currentTrack;
            const active = isActiveListening();
            const playing = audioEl && !audioEl.paused;
            const coverSrc = t?.cover_url ? buildCoverUrl(t.cover_url) : '';
            body.innerHTML = `
                <div class="mm-card">
                    <div class="mm-now">
                        ${coverSrc ? `<img class="mm-cover"  alt="">` : `<div class="mm-cover">🎵</div>`}
                        <div class="mm-meta">
                            <div class="mm-song-name">${esc(t ? t.name : '当前未在播放')}</div>
                            <div class="mm-song-sub">${esc(t ? `${t.artists || '未知歌手'}${t.album ? ' · ' + t.album : ''}` : '去「搜歌」点一首，或点下方歌单播放')}</div>
                            <div style="margin-top:4px;">
                                <span class="mm-badge ${active ? '' : 'off'}">${active ? '一起听同步中（2小时有效）' : '未同步给 AI（0 token）'}</span>
                            </div>
                        </div>
                    </div>
                    <div class="mm-progress-row">
                        <span id="mm-cur-time">00:00</span>
                        <input type="range" id="mm-seek" min="0" max="1000" value="0">
                        <span id="mm-dur-time">${fmtSec((t?.duration_ms || 0) / 1000)}</span>
                    </div>
                    <div class="mm-controls">
                        <button type="button" class="mm-pill" id="mm-prev-btn">上一首</button>
                        <button type="button" class="mm-pill primary" id="mm-toggle-btn">${playing ? '暂停' : '播放'}</button>
                        <button type="button" class="mm-pill" id="mm-next-btn">下一首</button>
                        ${t ? `<button type="button" class="mm-pill" id="mm-cur-clip-btn">截副歌设闹铃</button>` : ''}
                        ${active ? `<button type="button" class="mm-pill danger" id="mm-close-btn">结束一起听</button>` : ''}
                    </div>
                </div>

                <div class="mm-card">
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                        <strong style="font-size:13px;">共享歌单（共 ${state.playlist.length} 首）</strong>
                        <div class="mm-flex">
                            <button type="button" class="mm-mini-btn" id="mm-import-pl-btn">导入网易云歌单</button>
                            <button type="button" class="mm-mini-btn" id="mm-refresh-btn">同步</button>
                        </div>
                    </div>
                    ${state.playlist.length ? state.playlist.map(item => `
                        <div class="mm-row">
                            <div class="mm-row-info" data-play-id="${esc(item.id)}">
                                <div class="mm-song-name" style="font-size:13px;">${esc(item.name)}</div>
                                <div class="mm-song-sub">${esc(item.artists || '未知歌手')}</div>
                            </div>
                            <div class="mm-row-acts">
                                <button type="button" class="mm-mini-btn accent" data-clip-id="${esc(item.id)}">剪闹铃</button>
                                <button type="button" class="mm-mini-btn" data-del-id="${esc(item.id)}">删</button>
                            </div>
                        </div>
                    `).join('') : '<div style="font-size:12px;color:#57606a;padding:8px 0;">歌单暂无歌曲，去「搜歌/剪闹铃」添加或导入网易云歌单 ID。</div>'}
                </div>
            `;
            if (coverSrc) showCover(body.querySelector('img.mm-cover'), coverSrc);
            body.querySelector('#mm-toggle-btn')?.addEventListener('click', togglePlayPause);
            body.querySelector('#mm-prev-btn')?.addEventListener('click', () => { const n = getNextTrack(-1); if (n) playTrack(n); });
            body.querySelector('#mm-next-btn')?.addEventListener('click', () => { const n = getNextTrack(1); if (n) playTrack(n); });
            body.querySelector('#mm-close-btn')?.addEventListener('click', closeListeningSession);
            body.querySelector('#mm-cur-clip-btn')?.addEventListener('click', () => openClipModal(state.currentTrack));
            body.querySelector('#mm-refresh-btn')?.addEventListener('click', () => syncStateFromServer(false));
            body.querySelector('#mm-import-pl-btn')?.addEventListener('click', async () => {
                const raw = window.prompt('输入网易云歌单 ID（或歌单分享链接里的数字 ID）：');
                if (!raw) return;
                const m = raw.match(/id=(\d+)/) || raw.match(/(\d{5,})/);
                if (!m) { callShowToast('未识别到有效的歌单数字 ID'); return; }
                try {
                    callShowToast('正在合并导入歌单…');
                    const r = await apiRequest('/api/music/playlist/import', { method: 'POST', body: { playlist_id: m[1] } });
                    await syncStateFromServer(true);
                    callShowToast(`已导入《${r.playlist_name || '歌单'}》，新增 ${r.added} 首，共 ${r.total} 首`);
                } catch (err) {
                    callShowToast('导入失败：' + (err.message || err));
                }
            });
            const seek = body.querySelector('#mm-seek');
            if (seek) {
                seek.addEventListener('input', () => {
                    if (audioEl && Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
                        audioEl.currentTime = (Number(seek.value) / 1000) * audioEl.duration;
                    }
                });
            }
            body.querySelectorAll('[data-play-id]').forEach(el => {
                el.addEventListener('click', () => {
                    const found = state.playlist.find(x => String(x.id) === el.dataset.playId);
                    if (found) playTrack(found);
                });
            });
            body.querySelectorAll('[data-clip-id]').forEach(el => {
                el.addEventListener('click', () => {
                    const found = state.playlist.find(x => String(x.id) === el.dataset.clipId);
                    if (found) openClipModal(found);
                });
            });
            body.querySelectorAll('[data-del-id]').forEach(el => {
                el.addEventListener('click', async () => {
                    const id = el.dataset.delId;
                    state.playlist = state.playlist.filter(x => String(x.id) !== id);
                    await saveState();
                    renderScreenContent();
                    apiRequest('/api/music/playlist/remove', { method: 'POST', body: { id } }).catch(() => {});
                });
            });
            updateProgressUi();
        } else if (state.activeTab === 'search') {
            body.innerHTML = `
                <div class="mm-card">
                    <div class="mm-flex">
                        <input type="text" class="mm-input" id="mm-search-input" placeholder="输入歌名或歌手，如：晴天 周杰伦" value="${esc(state.lastSearchQuery)}">
                        <button type="button" class="mm-pill primary" id="mm-search-btn" style="flex-shrink:0;padding:8px 14px;">搜索</button>
                    </div>
                </div>
                <div class="mm-card" id="mm-search-list">
                    ${state.lastSearchResults.length ? state.lastSearchResults.map((s, idx) => `
                        <div class="mm-row">
                            <div class="mm-row-info" data-sr-play="${idx}">
                                <div class="mm-song-name" style="font-size:13px;">${esc(s.name)} ${s.vip ? '<span class="mm-badge">VIP</span>' : ''}</div>
                                <div class="mm-song-sub">${esc(s.artists || '未知歌手')}${s.album ? ' · ' + esc(s.album) : ''} · ${fmtSec((s.duration_ms || 0) / 1000)}</div>
                            </div>
                            <div class="mm-row-acts">
                                <button type="button" class="mm-mini-btn" data-sr-play="${idx}">播</button>
                                <button type="button" class="mm-mini-btn" data-sr-add="${idx}">+歌单</button>
                                <button type="button" class="mm-mini-btn accent" data-sr-clip="${idx}">剪闹铃</button>
                            </div>
                        </div>
                    `).join('') : '<div style="font-size:12px;color:#57606a;padding:6px 0;">输入歌名搜索后，可直接播放、加入共享歌单，或让 AI 看热评与歌词截取副歌设为小米闹钟。</div>'}
                </div>
            `;
            const doSearch = async () => {
                const inp = body.querySelector('#mm-search-input');
                const q = (inp?.value || '').trim();
                if (!q) return;
                state.lastSearchQuery = q;
                const btn = body.querySelector('#mm-search-btn');
                if (btn) { btn.disabled = true; btn.textContent = '搜索中…'; }
                try {
                    const res = await apiRequest(`/api/music/search?q=${encodeURIComponent(q)}&limit=10`);
                    state.lastSearchResults = res?.songs || [];
                    renderScreenContent();
                } catch (err) {
                    callShowToast('搜索失败：' + (err.message || err));
                    if (btn) { btn.disabled = false; btn.textContent = '搜索'; }
                }
            };
            body.querySelector('#mm-search-btn')?.addEventListener('click', doSearch);
            body.querySelector('#mm-search-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
            body.querySelectorAll('[data-sr-play]').forEach(el => {
                el.addEventListener('click', () => {
                    const s = state.lastSearchResults[Number(el.dataset.srPlay)];
                    if (s) { state.activeTab = 'player'; playTrack(s); }
                });
            });
            body.querySelectorAll('[data-sr-add]').forEach(el => {
                el.addEventListener('click', async () => {
                    const s = state.lastSearchResults[Number(el.dataset.srAdd)];
                    if (!s) return;
                    try {
                        await apiRequest('/api/music/playlist/add', { method: 'POST', body: { ...s, added_by: 'user' } });
                        await syncStateFromServer(true);
                        callShowToast(`已加入共享歌单：《${s.name}》`);
                    } catch (err) {
                        callShowToast('加入失败：' + (err.message || err));
                    }
                });
            });
            body.querySelectorAll('[data-sr-clip]').forEach(el => {
                el.addEventListener('click', () => {
                    const s = state.lastSearchResults[Number(el.dataset.srClip)];
                    if (s) openClipModal(s);
                });
            });
        } else {
            const h = state.serverHealth;
            body.innerHTML = `
                <div class="mm-card" style="display:flex;flex-direction:column;gap:8px;">
                    <div style="font-size:13px;font-weight:600;">音乐后台连接（VPS Cloudflare Tunnel）</div>
                    <input type="text" class="mm-input" id="mm-cfg-url" placeholder="https://xxx.trycloudflare.com" value="${esc(state.serverUrl)}">
                    <input type="password" class="mm-input" id="mm-cfg-token" placeholder="粘贴 VPS 访问口令 (MUSIC_ACCESS_TOKEN)" value="${esc(state.token)}">
                    <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:#333;">
                        <input type="checkbox" id="mm-cfg-kw-enabled" ${state.keywordTriggerEnabled ? 'checked' : ''}>
                        关键词宽松触发（用户输入或 AI 思维链/回复提到歌、音乐、闹铃等词时才注入提示词，平时 0 token）
                    </label>
                    <div class="mm-flex">
                        <input type="text" class="mm-input" id="mm-cfg-keywords" placeholder="触发关键词（逗号分隔）" value="${esc(state.triggerKeywords || DEFAULT_TRIGGER_KEYWORDS)}" style="font-size:12px;flex:1;">
                        <button type="button" class="mm-mini-btn" id="mm-cfg-kw-reset" style="flex-shrink:0;padding:7px 8px;">默认词</button>
                    </div>
                    <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:#57606a;">
                        <input type="checkbox" id="mm-cfg-idle" ${state.idleHintEnabled ? 'checked' : ''}>
                        始终注入（每轮都告诉 AI 歌单数，不推荐，较费 token）
                    </label>
                    <div class="mm-flex">
                        <button type="button" class="mm-pill primary" id="mm-cfg-save" style="flex:1;padding:8px;">保存并测试连接</button>
                    </div>
                    ${h ? `<div style="font-size:12px;color:${h.ok ? '#1a7f37' : '#cf222e'};background:#f6f8fa;padding:8px;border-radius:8px;">
                        ${h.ok ? `✅ 后台在线 · 口令验证通过 · 网易云会员 Cookie：${h.cookie_configured ? '已配置' : '未配置（仅可播免费/试听曲）'}` : `❌ 连接失败：${esc(h.error || '')}`}
                    </div>` : ''}
                </div>
                <div class="mm-card" style="font-size:12px;color:#57606a;line-height:1.6;">
                    <div><strong>安卓本地裁剪能力：</strong>${isAndroidNative() ? '✅ 已就绪（可直接裁剪并写入小米系统闹钟目录）' : '⚠️ 当前在浏览器或旧版安装包内，需安装含音乐补丁的安卓 APK 才能写入小米系统闹铃'}</div>
                    <div style="margin-top:4px;"><strong>提示：</strong>Quick Tunnel 重启后如果更换了域名，直接改上面地址保存即可，歌单与聊天记录不会丢失。</div>
                </div>
            `;
            body.querySelector('#mm-cfg-kw-reset')?.addEventListener('click', () => {
                const inp = body.querySelector('#mm-cfg-keywords');
                if (inp) inp.value = DEFAULT_TRIGGER_KEYWORDS;
            });
            body.querySelector('#mm-cfg-save')?.addEventListener('click', async () => {
                const target = cleanBaseUrl(body.querySelector('#mm-cfg-url')?.value || '');
                const token = (body.querySelector('#mm-cfg-token')?.value || '').trim();
                if (!target || !token) return callShowToast('请填写 HTTPS 域名和音乐口令');
                if (target !== state.serverUrl && !window.confirm('确认将音乐口令发送到 ' + target + ' ？')) return;
                if (target !== state.serverUrl || token !== state.token) {
                    pendingSong?.abort();
                    coverRequest?.abort();
                }
                state.serverUrl = target;
                state.token = token;
                state.keywordTriggerEnabled = !!body.querySelector('#mm-cfg-kw-enabled')?.checked;
                state.triggerKeywords = (body.querySelector('#mm-cfg-keywords')?.value || '').trim() || DEFAULT_TRIGGER_KEYWORDS;
                state.idleHintEnabled = !!body.querySelector('#mm-cfg-idle')?.checked;
                await saveState();
                try {
                    const health = await apiRequest('/health', { skipAuth: true });
                    if (!health?.ok || health.service !== 'mouxi-music-server') throw new Error('音乐服务校验失败');
                    if (!(await apiRequest('/api/music/state'))?.ok) throw new Error('口令验证失败');
                    state.serverHealth = health;
                    await syncStateFromServer(true);
                    callShowToast('连接成功，已同步共享歌单');
                } catch (err) {
                    state.serverHealth = { ok: false, error: err.message || String(err) };
                    callShowToast('测试失败：' + (err.message || err));
                }
                renderScreenContent();
            });
        }
    }

    async function openClipModal(song) {
        if (!song || !song.id) return;
        const existing = document.getElementById('mm-clip-modal-bg');
        if (existing) existing.remove();

        const bg = document.createElement('div');
        bg.id = 'mm-clip-modal-bg';
        bg.className = 'mm-modal-bg';
        bg.innerHTML = `<div class="mm-modal"><div style="font-size:14px;font-weight:600;">正在拉取《${esc(song.name)}》热评与歌词…</div></div>`;
        document.body.appendChild(bg);
        bg.addEventListener('click', (e) => { if (e.target === bg) bg.remove(); });

        try {
            const detail = await apiRequest(`/api/music/detail/${encodeURIComponent(song.id)}`);
            const auto = detail.auto_chorus || { start: 0, end: 38, reason: '默认副歌段' };
            const comments = detail.hot_comments || [];
            const lines = detail.lyrics_lines || [];
            const modal = bg.querySelector('.mm-modal');
            modal.innerHTML = `
                <div style="display:flex;justify-content:space-between;align-items:center;">
                    <div style="font-size:14px;font-weight:600;">剪副歌设小米闹钟：《${esc(song.name)}》</div>
                    <button type="button" class="mm-mini-btn" id="mm-cm-close">关闭</button>
                </div>
                ${comments.length ? `<div class="mm-comment-box"><strong>热评参考：</strong>${esc(comments[0].content)}</div>` : ''}
                <div class="mm-lrc-box" id="mm-cm-lrc">
                    ${lines.length ? lines.map(l => `<div data-sec="${Math.floor(l.sec)}" style="cursor:pointer;">[${esc(l.time_tag)}] ${esc(l.text)}</div>`).join('') : '暂无带时间轴歌词（可手动调整起止秒数）'}
                </div>
                <div style="font-size:11px;color:#57606a;margin-bottom:6px;" id="mm-cm-reason">建议片段：${esc(auto.reason || '')}（点上面某句歌词可快速设为起点）</div>
                <div class="mm-flex" style="margin-bottom:8px;">
                    <label style="flex:1;font-size:12px;">开始(秒)<input type="number" class="mm-input" id="mm-cm-start" value="${auto.start}" min="0"></label>
                    <label style="flex:1;font-size:12px;">结束(秒)<input type="number" class="mm-input" id="mm-cm-end" value="${auto.end}" min="5"></label>
                    <button type="button" class="mm-pill" id="mm-cm-ai" style="align-self:flex-end;padding:8px 10px;">AI 选副歌</button>
                </div>
                <div class="mm-flex" style="margin-bottom:8px;">
                    <label style="flex:1;font-size:12px;">闹钟时间<input type="time" class="mm-input" id="mm-cm-time" value="07:30"></label>
                    <label style="flex:1.4;font-size:12px;">备注<input type="text" class="mm-input" id="mm-cm-label" value="🎵 ${esc(song.name)}"></label>
                </div>
                <button type="button" class="mm-pill primary" id="mm-cm-confirm" style="width:100%;padding:9px;">裁剪并设为小米系统闹钟</button>
            `;
            modal.querySelector('#mm-cm-close').addEventListener('click', () => bg.remove());
            modal.querySelectorAll('#mm-cm-lrc [data-sec]').forEach(row => {
                row.addEventListener('click', () => {
                    const s = Math.max(0, Number(row.dataset.sec) - 1);
                    modal.querySelector('#mm-cm-start').value = String(s);
                    modal.querySelector('#mm-cm-end').value = String(s + 38);
                });
            });
            modal.querySelector('#mm-cm-ai').addEventListener('click', async (e) => {
                const btn = e.currentTarget;
                btn.disabled = true;
                btn.textContent = 'AI 分析中…';
                const labelVal = modal.querySelector('#mm-cm-label').value.trim();
                const picked = await pickChorusWithAi(detail, labelVal);
                modal.querySelector('#mm-cm-start').value = String(picked.start);
                modal.querySelector('#mm-cm-end').value = String(picked.end);
                modal.querySelector('#mm-cm-reason').textContent = `AI 选择 ${fmtSec(picked.start)}-${fmtSec(picked.end)}：${picked.reason}`;
                btn.disabled = false;
                btn.textContent = 'AI 选副歌';
            });
            modal.querySelector('#mm-cm-confirm').addEventListener('click', async (e) => {
                const btn = e.currentTarget;
                const startSec = Number(modal.querySelector('#mm-cm-start').value || 0);
                const endSec = Number(modal.querySelector('#mm-cm-end').value || 38);
                const tVal = (modal.querySelector('#mm-cm-time').value || '07:30').split(':');
                const labelVal = modal.querySelector('#mm-cm-label').value.trim();
                btn.disabled = true;
                btn.textContent = '下载裁剪中…';
                try {
                    await createMusicAlarm({
                        song: detail.song || song,
                        startSec,
                        endSec,
                        hour: Number(tVal[0] || 7),
                        minute: Number(tVal[1] || 30),
                        label: labelVal
                    });
                    bg.remove();
                } catch (err) {
                    callShowToast(err.message || '设置闹钟失败');
                    btn.disabled = false;
                    btn.textContent = '裁剪并设为小米系统闹钟';
                }
            });
        } catch (err) {
            bg.remove();
            callShowToast('拉取歌词失败：' + (err.message || err));
        }
    }

    function renderAll() {
        renderMiniBar();
        if (document.getElementById('shared-music-screen')?.classList.contains('active')) {
            renderScreenContent();
        }
    }

    async function openScreen() {
        if (!stateLoaded) await loadState();
        ensureScreenDom();
        callSwitchScreen('shared-music-screen');
        renderScreenContent();
        if (state.token) syncStateFromServer(true);
    }

    function bindEntryClicks() {
        if (document.__mouxiSharedMusicEntryBound) return;
        document.__mouxiSharedMusicEntryBound = true;
        document.addEventListener('click', (e) => {
            const item = e.target?.closest?.('[data-action="shared-music"]');
            if (item) {
                e.preventDefault();
                e.stopPropagation();
                openScreen();
            }
        }, true);
    }

    function initPlugin() {
        bindEntryClicks();
        const tryHook = () => {
            hookBuildLivelyPostscript();
            hookHandleAiReplyContent();
        };
        tryHook();
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => {
                tryHook();
                loadState().then(() => {
                    ensureScreenDom();
                    renderMiniBar();
                }).catch(() => {});
            });
        } else {
            loadState().then(() => {
                ensureScreenDom();
                renderMiniBar();
            }).catch(() => {});
        }
        setTimeout(tryHook, 600);
        setTimeout(tryHook, 2000);
    }

    window.SharedMusicPlugin = {
        openScreen,
        playTrack,
        togglePlayPause,
        closeListeningSession,
        onAlarmRingtoneReady,
        extractMusicDirectives,
        parseChorusJson,
        clampChorusWindow,
        buildPromptHint,
        hasMusicKeywordMatch,
        getState: () => ({ ...state, token: undefined }),
        loadState,
        saveState
    };

    initPlugin();
})();