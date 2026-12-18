/**
 * Cycle Tracker & Dual Mood Calendar Plugin (独立插件：生理期与双人心情日历)
 * - 同时支持用户与 AI 角色双人记录、自定义周期与经期天数范围、小米健康(Health Connect)直读预留
 * - 独立副 API 生成 TA 的当日心情/关怀便签（不占主聊天额度）
 * - 主聊天系统提示词轻量动态注入 + 隐藏标记无感识别（仅调试模式显示同步标签）
 */
(() => {
    'use strict';

    if (window.__mouxiCycleTrackerLoaded) return;
    window.__mouxiCycleTrackerLoaded = true;

    const LS_KEY = 'mouxi_cycle_tracker_v1';
    const DB_KEY = 'cycleTrackerState';
    const STYLE_ID = 'mouxi-cycle-tracker-style';
    const MODAL_ID = 'mouxi-cycle-modal';
    const MOOD_PRESETS = ['平静', '开心', '想被贴贴', '有点委屈', '烦躁', '困倦', '元气'];
    const FLOW_PRESETS = ['少量', '中等', '较多'];

    function defaultProfile() {
        return {
            cycleLength: 28,
            periodMin: 4,
            periodMax: 6,
            periods: [], // [{ start: 'YYYY-MM-DD', end: 'YYYY-MM-DD' | null }]
            moods: {},   // { 'YYYY-MM-DD': { mood: '', note: '', updatedAt: 0 } }
            flows: {}    // { 'YYYY-MM-DD': '少量' | '中等' | '较多' }
        };
    }

    function defaultCharEntry() {
        return {
            syncUser: false,
            syncChar: false,
            autoDailyNote: false,
            profile: defaultProfile(),
            aiDailyCache: {}
        };
    }

    function defaultState() {
        return {
            version: 1,
            user: defaultProfile(),
            chars: {},
            subApi: { enabled: false, url: '', key: '', model: '' }
        };
    }

    let state = defaultState();
    let uiState = {
        charId: '',
        who: 'user',
        year: new Date().getFullYear(),
        month: new Date().getMonth(), // 0-indexed
        selectedDate: formatDate(new Date()),
        showSettings: false,
        inlineNotice: '',
        fetchedModels: []
    };

    function pad2(n) { return String(n).padStart(2, '0'); }
    let noticeTimer = null;
    function notifyInModal(msg) {
        uiState.inlineNotice = String(msg || '');
        const bar = document.getElementById('mc-inline-msg');
        if (bar) {
            bar.textContent = uiState.inlineNotice;
            bar.style.display = uiState.inlineNotice ? 'block' : 'none';
        }
        if (noticeTimer) clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => {
            uiState.inlineNotice = '';
            const b = document.getElementById('mc-inline-msg');
            if (b) b.style.display = 'none';
        }, 4500);
    }

    function apiBase(value) {
        const clean = String(value || '').trim().replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/i, '');
        return /^https?:\/\/[^/]+$/i.test(clean) ? clean + '/v1' : clean;
    }

    async function fetchSubApiModels(baseUrl, apiKey) {
        const clean = apiBase(baseUrl);
        uiState.fetchedModels = [];
        if (!clean || !apiKey) {
            notifyInModal('请先填写副 API 的 Base URL 和 API Key');
            return [];
        }
        const endpoint = clean + '/models';
        notifyInModal('正在拉取模型列表...');
        try {
            const resp = await fetch(endpoint, {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${String(apiKey).trim()}` }
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            const rawList = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
            const ids = rawList.map(m => typeof m === 'string' ? m : (m?.id || m?.name || '')).filter(Boolean).sort();
            uiState.fetchedModels = ids;
            notifyInModal(ids.length ? `已拉取 ${ids.length} 个模型，请在下方选择` : '接口未返回可用模型列表');
            return ids;
        } catch (e) {
            notifyInModal('拉取模型失败：' + (e.message || '请检查地址与密钥'));
            return [];
        }
    }

    function escHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function formatDate(d) {
        const dt = d instanceof Date ? d : new Date(d);
        return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
    }
    function parseDate(str) {
        if (!str || typeof str !== 'string') return null;
        const m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!m) return null;
        const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        return formatDate(date) === str ? date : null;
    }
    function diffDays(startStr, endStr) {
        const a = parseDate(startStr);
        const b = parseDate(endStr);
        if (!a || !b) return 0;
        return Math.round((b.getTime() - a.getTime()) / 86400000);
    }
    function addDays(dateStr, days) {
        const d = parseDate(dateStr);
        if (!d) return dateStr;
        d.setDate(d.getDate() + days);
        return formatDate(d);
    }
    function formatShortMd(dateStr) {
        const d = parseDate(dateStr);
        if (!d) return dateStr;
        return `${d.getMonth() + 1}月${d.getDate()}日`;
    }

    function normalizeProfile(raw) {
        const base = defaultProfile();
        if (!raw || typeof raw !== 'object') return base;
        base.cycleLength = Math.max(18, Math.min(60, Number(raw.cycleLength) || 28));
        base.periodMin = Math.max(1, Math.min(12, Number(raw.periodMin) || 4));
        base.periodMax = Math.max(base.periodMin, Math.min(14, Number(raw.periodMax) || 6));
        if (Array.isArray(raw.periods)) {
            base.periods = raw.periods
                .filter(p => p && parseDate(p.start))
                .map(p => ({ start: p.start, end: p.end && parseDate(p.end) ? p.end : null, ...(p.estimated ? {estimated: true} : {}) }))
                .sort((a, b) => a.start.localeCompare(b.start));
        }
        if (raw.moods && typeof raw.moods === 'object') {
            Object.entries(raw.moods).forEach(([k, v]) => {
                if (parseDate(k) && v && typeof v === 'object') {
                    base.moods[k] = {
                        mood: String(v.mood || '').slice(0, 16),
                        note: String(v.note || '').slice(0, 120),
                        updatedAt: Number(v.updatedAt) || 0
                    };
                }
            });
        }
        if (raw.flows && typeof raw.flows === 'object') {
            Object.entries(raw.flows).forEach(([k, v]) => {
                const label = normalizeFlowLabel(v);
                if (parseDate(k) && label) base.flows[k] = label;
            });
        }
        return base;
    }

    function normalizeFlowLabel(raw) {
        if (raw === null || raw === undefined) return '';
        const s = String(raw).trim().toLowerCase();
        if (!s) return '';
        if (s === '1' || s === 'light' || s === '少' || s === '少量' || s === '偏少') return '少量';
        if (s === '2' || s === 'medium' || s === '中' || s === '中等' || s === '适中') return '中等';
        if (s === '3' || s === 'heavy' || s === '多' || s === '较多' || s === '偏多') return '较多';
        return '';
    }

    function setFlow(who, charId, dateStr, flow) {
        const prof = getProfile(who, charId);
        const label = normalizeFlowLabel(flow);
        if (!label) delete prof.flows[dateStr];
        else prof.flows[dateStr] = label;
        saveState();
    }

    function ensureAiTodayFlow(charId, dateStr = formatDate(new Date())) {
        const cfg = getCharConfig(charId);
        const st = getCycleStatus(cfg.profile, dateStr);
        if (!st.isActive) return '';
        return cfg.profile.flows[dateStr] || '';
    }

    function applyLoadedState(saved) {
        if (!saved || typeof saved !== 'object') return;
        state.user = normalizeProfile(saved.user);
        state.chars = {};
        if (saved.chars && typeof saved.chars === 'object') {
            Object.entries(saved.chars).forEach(([cid, entry]) => {
                if (!entry || typeof entry !== 'object') return;
                state.chars[cid] = {
                    syncUser: Boolean(entry.syncUser),
                    syncChar: Boolean(entry.syncChar),
                    autoDailyNote: Boolean(entry.autoDailyNote),
                    profile: normalizeProfile(entry.profile),
                    aiDailyCache: entry.aiDailyCache && typeof entry.aiDailyCache === 'object' ? { ...entry.aiDailyCache } : {}
                };
            });
        }
        if (saved.subApi && typeof saved.subApi === 'object') {
            state.subApi = {
                enabled: Boolean(saved.subApi.enabled),
                url: String(saved.subApi.url || ''),
                key: String(saved.subApi.key || ''),
                model: String(saved.subApi.model || '')
            };
        }
    }

    function serializeState(includeSecrets = false) {
        const copy = JSON.parse(JSON.stringify(state));
        if (!includeSecrets && copy.subApi) copy.subApi.key = '';
        return copy;
    }

    // A single reply can update the date, mood and flow in the same turn.
    let pendingWrite;
    function saveState() {
        if (!pendingWrite) pendingWrite = Promise.resolve().then(() => {
            pendingWrite = null;
            return persistState();
        });
        return pendingWrite;
    }
    async function persistState() {
        try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) {}
        try {
            if (typeof dexieDB !== 'undefined' && dexieDB.globalSettings) {
                await dexieDB.globalSettings.put({ key: DB_KEY, value: serializeState(false) });
            }
        } catch (e) {}
    }

    async function loadState() {
        let loaded = false;
        try {
            const raw = localStorage.getItem(LS_KEY);
            if (raw) {
                applyLoadedState(JSON.parse(raw));
                loaded = true;
            }
        } catch (e) {}
        if (!loaded) {
            try {
                if (typeof dexieDB !== 'undefined' && dexieDB.globalSettings) {
                    const row = await dexieDB.globalSettings.get(DB_KEY);
                    if (row?.value) applyLoadedState(row.value);
                }
            } catch (e) {}
        }
        return serializeState(false);
    }

    function getCharConfig(charId) {
        const key = String(charId || '');
        if (!key) return defaultCharEntry();
        if (!state.chars[key]) state.chars[key] = defaultCharEntry();
        return state.chars[key];
    }

    function getProfile(who, charId) {
        return who === 'char' ? getCharConfig(charId).profile : state.user;
    }

    // 计算周期状态（支持自定义最短~最长天数，兼容不准时与超期温和提示）
    function getCycleStatus(profile, todayStr = formatDate(new Date())) {
        // Cycle status only needs dates and lengths, never the mood/flow archives.
        const p = normalizeProfile({ ...profile, moods: null, flows: null });
        const periods = p.periods;
        const avgCycle = computeAverageCycle(p);
        const minLen = p.periodMin;
        const maxLen = p.periodMax;
        const midLen = Math.round((minLen + maxLen) / 2);

        if (!periods.length) {
            return {
                phase: 'unset',
                isActive: false,
                day: 0,
                avgCycle,
                minLen,
                maxLen,
                daysUntilNext: null,
                nextStart: null,
                expectedEndMin: null,
                expectedEndMax: null,
                isOverdue: false,
                needsConfirmEnd: false
            };
        }

        const latest = periods[periods.length - 1];
        const daysSinceStart = diffDays(latest.start, todayStr);

        // 1. 当前处于未结束的经期中
        if (!latest.end && daysSinceStart >= 0) {
            const day = daysSinceStart + 1;
            const expectedEndMin = addDays(latest.start, minLen - 1);
            const expectedEndMax = addDays(latest.start, maxLen - 1);
            return {
                phase: 'period',
                isActive: true,
                start: latest.start,
                day,
                avgCycle,
                minLen,
                maxLen,
                remainMin: Math.max(0, minLen - day),
                remainMax: Math.max(0, maxLen - day),
                expectedEndMin,
                expectedEndMax,
                isOverdue: day > maxLen,
                needsConfirmEnd: day > Math.max(10, maxLen + 3),
                nextStart: addDays(latest.start, avgCycle),
                daysUntilNext: null
            };
        }

        // 2. 已手动标记结束但今天仍在起止区间内
        if (latest.end && daysSinceStart >= 0 && diffDays(todayStr, latest.end) >= 0) {
            const day = daysSinceStart + 1;
            const total = diffDays(latest.start, latest.end) + 1;
            return {
                phase: 'period',
                isActive: true,
                start: latest.start,
                end: latest.end,
                day,
                avgCycle,
                minLen,
                maxLen,
                remainMin: Math.max(0, total - day),
                remainMax: Math.max(0, total - day),
                expectedEndMin: latest.end,
                expectedEndMax: latest.end,
                isOverdue: false,
                needsConfirmEnd: false,
                nextStart: addDays(latest.start, avgCycle),
                daysUntilNext: null
            };
        }

        // 3. 非经期：推算下次预计经期与排卵期
        const nextStart = addDays(latest.start, avgCycle);
        const daysUntilNext = diffDays(todayStr, nextStart);
        const ovulationDay = addDays(nextStart, -14);
        const diffOvu = Math.abs(diffDays(todayStr, ovulationDay));

        let phase = 'safe';
        if (daysUntilNext <= 0 && daysUntilNext >= -(midLen - 1)) phase = 'predicted_period';
        else if (daysUntilNext > 0 && daysUntilNext <= 3) phase = 'pms';
        else if (diffOvu <= 2) phase = 'ovulation';

        return {
            phase,
            isActive: false,
            lastStart: latest.start,
            lastEnd: latest.end,
            day: 0,
            avgCycle,
            minLen,
            maxLen,
            nextStart,
            ovulationDay,
            daysUntilNext,
            expectedEndMin: addDays(nextStart, minLen - 1),
            expectedEndMax: addDays(nextStart, maxLen - 1),
            isOverdue: daysUntilNext < 0,
            needsConfirmEnd: false
        };
    }

    function computeAverageCycle(profile) {
        const ps = profile.periods || [];
        if (ps.length < 2) return profile.cycleLength || 28;
        const gaps = [];
        for (let i = Math.max(1, ps.length - 4); i < ps.length; i++) {
            const g = diffDays(ps[i - 1].start, ps[i].start);
            if (g >= 18 && g <= 55) gaps.push(g);
        }
        if (!gaps.length) return profile.cycleLength || 28;
        return Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length);
    }

    function isDateInPeriod(profile, dateStr) {
        return (profile.periods || []).some(p => {
            if (!p.start) return false;
            if (p.end) return dateStr >= p.start && dateStr <= p.end;
            const today = formatDate(new Date());
            const capEnd = dateStr <= today ? today : p.start;
            return dateStr >= p.start && dateStr <= capEnd;
        });
    }

    function startPeriod(who, charId, dateStr = formatDate(new Date())) {
        const prof = getProfile(who, charId);
        const existingOpen = prof.periods.find(p => !p.end);
        if (existingOpen) {
            const gap = diffDays(existingOpen.start, dateStr);
            if (gap >= 0 && gap <= 12) return false; // 已经在本次经期中
            existingOpen.end = addDays(existingOpen.start, Math.max(0, prof.periodMin - 1));
        }
        if (!prof.periods.some(p => p.start === dateStr)) {
            prof.periods.push({ start: dateStr, end: null });
            prof.periods.sort((a, b) => a.start.localeCompare(b.start));
        }
        saveState();
        return true;
    }

    function endPeriod(who, charId, dateStr = formatDate(new Date())) {
        const prof = getProfile(who, charId);
        const open = [...prof.periods].reverse().find(p => !p.end && p.start <= dateStr);
        if (!open) return false;
        open.end = dateStr;
        delete open.estimated;
        saveState();
        return true;
    }

    function toggleDatePeriod(who, charId, dateStr) {
        const prof = getProfile(who, charId);
        const hitIdx = prof.periods.findIndex(p => p.start === dateStr);
        if (hitIdx !== -1) {
            prof.periods.splice(hitIdx, 1);
            saveState();
            return 'removed';
        }
        const open = [...prof.periods].reverse().find(p => !p.end && p.start < dateStr && diffDays(p.start, dateStr) <= 14);
        if (open) {
            open.end = dateStr;
            delete open.estimated;
            saveState();
            return 'ended';
        }
        const covering = prof.periods.find(p => p.end && dateStr > p.start && dateStr <= p.end);
        if (covering) {
            covering.end = addDays(dateStr, -1);
            delete covering.estimated;
            saveState();
            return 'trimmed';
        }
        prof.periods.push({ start: dateStr, end: null });
        prof.periods.sort((a, b) => a.start.localeCompare(b.start));
        saveState();
        return 'started';
    }

    function setMood(who, charId, dateStr, mood, note) {
        const prof = getProfile(who, charId);
        const prev = prof.moods[dateStr] || { mood: '', note: '', updatedAt: 0 };
        prof.moods[dateStr] = {
            mood: mood !== undefined ? String(mood).slice(0, 16) : prev.mood,
            note: note !== undefined ? String(note).slice(0, 120) : prev.note,
            updatedAt: Date.now()
        };
        saveState();
    }

    // 构造主聊天 API 极轻量提示词
    function buildPromptContext(charId) {
        const cfg = getCharConfig(charId);
        if (!cfg.syncUser && !cfg.syncChar) return '';
        const today = formatDate(new Date());
        const lines = [];

        if (cfg.syncUser) {
            const st = getCycleStatus(state.user, today);
            const mood = state.user.moods[today];
            const moodPart = mood?.mood ? `；今日记录心情：${mood.mood}${mood.note ? `（${mood.note}）` : ''}` : '';
            if (st.isActive) {
                const rangeText = st.minLen === st.maxLen
                    ? `预计约${st.remainMin}天后（${formatShortMd(st.expectedEndMin)}）结束`
                    : `按惯例（${st.minLen}-${st.maxLen}天）预计${formatShortMd(st.expectedEndMin)}至${formatShortMd(st.expectedEndMax)}前后结束`;
                const tail = st.isOverdue ? `（略超惯例${st.maxLen}天，可能仍在尾声，勿生硬催问）` : `，${rangeText}`;
                const uFlow = state.user.flows[today];
                const uFlowPart = uFlow ? `，今日经量：${uFlow}` : '';
                lines.push(`[生理期与心情-用户]【已确认真的来了】${formatShortMd(st.start)}开始，今天是经期第${st.day}天${uFlowPart}${tail}${moodPart}。`);
            } else if (st.phase === 'pms') {
                lines.push(`[生理期与心情-用户]【仅日历预测】预计约${st.daysUntilNext}天后进入经期（尚未确认来了）${moodPart}。`);
            } else if (st.phase === 'predicted_period') {
                lines.push(`[生理期与心情-用户]【仅日历预测·未确认】今天在预计经期窗口内（${formatShortMd(st.nextStart)}前后），用户尚未确认真的来了，切勿当成已经来了${moodPart}。`);
            } else if (moodPart) {
                lines.push(`[生理期与心情-用户] 当前非经期${st.daysUntilNext > 0 ? `（下次预测约${st.daysUntilNext}天后）` : ''}${moodPart}。`);
            }
        }

        if (cfg.syncChar) {
            const st = getCycleStatus(cfg.profile, today);
            const mood = cfg.profile.moods[today];
            const moodPart = mood?.mood ? `；你今日心情：${mood.mood}${mood.note ? `（${mood.note}）` : ''}` : '';
            if (st.isActive) {
                const tail = st.isOverdue
                    ? `（已略超平时${st.maxLen}天，受近期作息/饮食影响可能稍有延长）`
                    : `（平时约${st.minLen}-${st.maxLen}天，受饮食、作息和身体状况影响可能提前结束或稍作延长）`;
                const cFlow = ensureAiTodayFlow(charId, today);
                const cFlowPart = cFlow ? `，今日经量：${cFlow}` : '';
                lines.push(`[生理期与心情-你]【角色日历记录，可能为估算】你当前处于经期第${st.day}天${cFlowPart}${tail}${moodPart}。`);
            } else if (st.phase === 'pms' || st.phase === 'predicted_period') {
                lines.push(`[生理期与心情-你]【仅日历预测·未确认】你临近或处于预测经期窗口（尚未确认真的来了；受近期饮食、作息和身体状态影响，可能提前或推迟，不必强行准时）${moodPart}。`);
            } else if (moodPart) {
                lines.push(`[生理期与心情-你] 你当前非经期${moodPart}。`);
            } else {
                lines.push(`[生理期与心情-你] 你的生理期受近期饮食、作息与身体状况影响，可能不准时（提前/推迟/变短/变长皆自然）。`);
            }
        }

        const tagRule = `[生理期静默记录规则] 以上仅作自然知情背景，按人设自然关心或体现，勿机械复读。当主聊天中触发或明确提到某方刚刚来月经/经期结束、今日经量变化或明显今日心情时，请在回复最末尾附隐藏标记，系统会自动生成并写入双人日历（前端自动隐藏，正文勿提标记）：[CYCLE_EVENT:user|char:start|end] [CYCLE_FLOW:user|char:少量|中等|较多] [CYCLE_MOOD:user|char:简短心情词]`;
        lines.push(tagRule);
        return lines.join('\n');
    }

    // 提取并剥离隐藏标记，返回纯净文本 + 仅调试模式展示的日志数组
    function extractAndApplyTags(charId, rawText) {
        if (typeof rawText !== 'string') return { cleanText: rawText, debugNotes: [] };
        const cfg = getCharConfig(charId);
        const debugNotes = [];
        const today = formatDate(new Date());

        let cleanText = rawText.replace(/\[CYCLE_EVENT:(user|char):(start|end)\]/gi, (_, whoRaw, actionRaw) => {
            const who = whoRaw.toLowerCase();
            const action = actionRaw.toLowerCase();
            const allowed = who === 'user' ? cfg.syncUser : cfg.syncChar;
            if (!allowed) return '';
            const label = who === 'user' ? '用户' : 'TA';
            if (action === 'start') {
                const changed = startPeriod(who, charId, today);
                const st = getCycleStatus(getProfile(who, charId), today);
                let flowExtra = '';
                if (who === 'char') {
                    const f = ensureAiTodayFlow(charId, today);
                    if (f) flowExtra = `，今日经量：${f}`;
                }
                debugNotes.push(changed
                    ? `已记录${label}经期开始（第${st.day}天${flowExtra}，预计${formatShortMd(st.expectedEndMin)}–${formatShortMd(st.expectedEndMax)}结束）`
                    : `${label}已在经期第${st.day}天${flowExtra}`);
            } else {
                const changed = endPeriod(who, charId, today);
                if (changed) debugNotes.push(`已记录${label}本次经期结束（${formatShortMd(today)}）`);
            }
            return '';
        });

        cleanText = cleanText.replace(/\[CYCLE_MOOD:(user|char):([^\]]{1,24})\]/gi, (_, whoRaw, moodRaw) => {
            const who = whoRaw.toLowerCase();
            const allowed = who === 'user' ? cfg.syncUser : cfg.syncChar;
            if (!allowed) return '';
            const mood = moodRaw.trim();
            if (mood) {
                setMood(who, charId, today, mood);
                debugNotes.push(`已同步${who === 'user' ? '用户' : 'TA'}今日心情：${mood}`);
            }
            return '';
        });

        cleanText = cleanText.replace(/\[CYCLE_FLOW:(user|char):([^\]]{1,12})\]/gi, (_, whoRaw, flowRaw) => {
            const who = whoRaw.toLowerCase();
            const allowed = who === 'user' ? cfg.syncUser : cfg.syncChar;
            if (!allowed) return '';
            const label = normalizeFlowLabel(flowRaw);
            if (label) {
                setFlow(who, charId, today, label);
                debugNotes.push(`已记录${who === 'user' ? '用户' : 'TA'}今日经量：${label}`);
            }
            return '';
        });

        cleanText = cleanText.replace(/\n{3,}/g, '\n\n').trim();
        return { cleanText, debugNotes };
    }

    // 独立副 API 调用：为 TA 生成当日心情与便签
    function resolveSubApiConfig() {
        if (state.subApi?.enabled && state.subApi.url && state.subApi.key && state.subApi.model) {
            return { url: state.subApi.url.trim(), key: state.subApi.key.trim(), model: state.subApi.model.trim(), source: '生理期副 API' };
        }
        // 回退读取一起听音乐已配好的副 API
        try {
            const rawMusic = localStorage.getItem('mouxi_shared_music_state');
            if (rawMusic) {
                const ms = JSON.parse(rawMusic);
                if (ms?.musicApi?.enabled && ms.musicApi.url && ms.musicApi.key && ms.musicApi.model) {
                    return { url: ms.musicApi.url.trim(), key: ms.musicApi.key.trim(), model: ms.musicApi.model.trim(), source: '复用音乐副 API' };
                }
            }
        } catch (e) {}
        return null;
    }

    async function generateAiMoodForDate(charId, dateStr = formatDate(new Date())) {
        const api = resolveSubApiConfig();
        if (!api) {
            if (typeof showToast === 'function') showToast('请先在日历设置里填写副 API（或复用音乐副 API）');
            return null;
        }
        const chat = (typeof db !== 'undefined' && Array.isArray(db.characters))
            ? db.characters.find(c => String(c.id) === String(charId)) : null;
        const charName = chat?.remarkName || chat?.realName || 'TA';
        const persona = String(chat?.persona || '').slice(0, 260);
        const userSt = getCycleStatus(state.user, dateStr);
        const charSt = getCycleStatus(getCharConfig(charId).profile, dateStr);
        const userMood = state.user.moods[dateStr];

        const contextSummary = [
            `日期：${dateStr}`,
            userSt.isActive ? `用户经期第${userSt.day}天` : (userSt.phase === 'pms' ? `用户距预计经期还有${userSt.daysUntilNext}天` : '用户当前非经期'),
            userMood?.mood ? `用户今日心情：${userMood.mood}${userMood.note ? '（' + userMood.note + '）' : ''}` : '',
            charSt.isActive ? `你自己（${charName}）经期第${charSt.day}天` : ''
        ].filter(Boolean).join('；');

        const endpoint = apiBase(api.url) + '/chat/completions';
        const resp = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${api.key}` },
            body: JSON.stringify({
                model: api.model,
                temperature: 0.7,
                messages: [
                    { role: 'system', content: `你是角色「${charName}」。人设摘要：${persona || '温柔陪伴者'}。请根据当前状态写一条留在双人日历上的当日心情便签${charSt.isActive ? '（你今天在经期中，请同时自然给出今日经量 flow：少量/中等/较多）' : ''}，仅返回 JSON：{"mood":"2到4字心情词","note":"15到32字贴合人设的短句"${charSt.isActive ? ',"flow":"少量|中等|较多"' : ''}}，不要输出多余文字。` },
                    { role: 'user', content: contextSummary }
                ]
            })
        });
        if (!resp.ok) throw new Error(`副 API 请求失败 (${resp.status})`);
        const data = await resp.json();
        const content = data?.choices?.[0]?.message?.content || '';
        const jsonMatch = content.match(/\{[\s\S]*\}/);
        const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { mood: '惦记你', note: content.slice(0, 36) };
        setMood('char', charId, dateStr, parsed.mood || '平静', parsed.note || '');
        if (charSt.isActive) {
            const flow = normalizeFlowLabel(parsed.flow);
            if (flow) setFlow('char', charId, dateStr, flow);
        }
        const cfg = getCharConfig(charId);
        cfg.aiDailyCache[dateStr] = true;
        await saveState();
        return parsed;
    }

    const cycleJobs = new Map();
    function generateAiCycleProfile(charId) {
        const cid = String(charId || uiState.charId || (typeof currentChatId !== 'undefined' ? currentChatId : '') || '');
        if (!cid) return Promise.resolve({ ok: false, reason: 'no_char' });
        if (!cycleJobs.has(cid)) {
            cycleJobs.set(cid, estimateDates(cid).finally(() => cycleJobs.delete(cid)));
        }
        return cycleJobs.get(cid);
    }

    async function estimateDates(cid) {
        function fail(reason) {
            notifyInModal(reason + '，原记录未更改');
            return { ok: false, reason };
        }
        const cfg = getCharConfig(cid);
        const today = formatDate(new Date());
        const api = resolveSubApiConfig();
        const chat = (typeof db !== 'undefined' && Array.isArray(db.characters))
            ? db.characters.find(c => String(c.id) === cid)
            : null;
        const charName = chat?.remarkName || chat?.realName || 'TA';
        const recentSnippets = Array.isArray(chat?.history)
            ? chat.history.slice(-8).map(m => `${m.role === 'user' ? '用户' : charName}: ${String(m.content || '').slice(0, 60)}`).join('\n')
            : '';

        if (!api) return fail('请先配置并启用日历或一起听副 API');
        const history = JSON.stringify(cfg.profile.periods);
        const context = {
            today, character: charName, persona: String(chat?.persona || '').slice(0, 800),
            recentSnippets, previous: cfg.profile.periods.slice(-5),
            cycleLength: cfg.profile.cycleLength
        };
        const sys = '为虚构角色估算最近两次经期日期。结合角色设定、近期对话及已有记录，优先遵守明确日期；没有明确日期时给出大致估计。只估算角色，不推断用户。日期用 YYYY-MM-DD，不得晚于今天或互相重叠。只有明确还在经期中才将最后一次 end 设为 null。仅返回 JSON，格式 {"cycleLength":28,"periodMin":4,"periodMax":6,"periods":[{"start":"YYYY-MM-DD","end":"YYYY-MM-DD"}],"todayFlow":""}。如今天在经期，todayFlow 可填少量、中等或较多。';
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 90000);
        let generated;
        try {
            const resp = await fetch(apiBase(api.url) + '/chat/completions', {
                method: 'POST', signal: controller.signal,
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + api.key },
                body: JSON.stringify({ model: api.model, messages: [
                    {role: 'system', content: sys}, {role: 'user', content: JSON.stringify(context)}
                ] })
            });
            if (!resp.ok) return fail('副 API 请求失败 ' + resp.status);
            const data = await resp.json();
            const text = String(data?.choices?.[0]?.message?.content || '');
            generated = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] || '{}');
        } catch (e) {
            return fail(e.name === 'AbortError' ? '估算超时' : '接口异常或返回格式无效');
        } finally { clearTimeout(timeout); }
        if (getCharConfig(cid) !== cfg || JSON.stringify(cfg.profile.periods) !== history)
            return fail('记录已更新，请重新估算');
        const dates = generated?.periods;
        if (!Array.isArray(dates) || !dates.length || dates.length > 2 ||
            dates.some(d => !parseDate(d?.start) || d.start > today ||
                (d.end !== null && (!parseDate(d.end) || d.end < d.start || d.end > today)) ||
                diffDays(d.start, d.end || today) >= 14)) return fail('AI 返回的日期无效');
        dates.sort((a,b) => a.start.localeCompare(b.start));
        const kept = cfg.profile.periods.filter(p => !p.estimated || p.start < addDays(today, -90));
        const overlap = (a,b) => a.start <= (b.end || today) && b.start <= (a.end || today);
        if (dates.length > 1 && overlap(dates[0], dates[1])) return fail('AI 返回的日期重叠');
        const cleanPeriods = dates.filter(d => !kept.some(p => overlap(p,d)))
            .map(({start,end}) => ({start,end,estimated:true}));
        if (!cleanPeriods.length) return fail('估算与已有记录重合');
        cfg.profile.cycleLength = Math.min(60, Math.max(18, Number(generated.cycleLength) || 28));
        cfg.profile.periodMin = Math.min(12, Math.max(1, Number(generated.periodMin) || 4));
        cfg.profile.periodMax = Math.min(14, Math.max(cfg.profile.periodMin, Number(generated.periodMax) || 6));
        cfg.profile.periods = kept.concat(cleanPeriods).sort((a,b) => a.start.localeCompare(b.start));
        const flow = normalizeFlowLabel(generated.todayFlow);
        if (flow && !cfg.profile.flows[today] && cleanPeriods.some(p => !p.end || p.end === today))
            cfg.profile.flows[today] = flow;
        await saveState();
        notifyInModal('AI 估算：' + cleanPeriods.map(p => p.start + ' 至 ' + (p.end || '今天（进行中）')).join('、'));
        return {ok: true, count: cleanPeriods.length, source: 'subApi'};
    }

    let syncJob;
    function syncFromXiaomiHealth() {
        if (!syncJob) syncJob = importHealth().finally(() => { syncJob = null; });
        return syncJob;
    }

    async function importHealth() {
        const bridge = (window.MouxiHealthBridge && typeof window.MouxiHealthBridge.readXiaomiMenstruation === 'function')
            ? window.MouxiHealthBridge
            : window.MouxiAndroid;
        if (!bridge || typeof bridge.readXiaomiMenstruation !== 'function') {
            notifyInModal('当前版本未检测到安卓 Health Connect 桥接，请安装新版 APK 或手动点日期记录');
            return { ok: false, count: 0 };
        }
        notifyInModal('正在读取小米健康（Health Connect）经期数据...');
        try {
            const raw = await bridge.readXiaomiMenstruation();
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (parsed && !Array.isArray(parsed) && parsed.error) {
                notifyInModal(parsed.error);
                return { ok: false, error: parsed.error };
            }
            const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.records) ? parsed.records : []);
            const flowMap = (!Array.isArray(parsed) && parsed?.flows && typeof parsed.flows === 'object') ? parsed.flows : {};
            const flowKeys = Object.keys(flowMap);
            if (!list.length && !flowKeys.length) {
                notifyInModal(parsed.warning || '暂未从 Health Connect 读到经期记录（请确认小米运动健康已开启同步到 Health Connect）');
                return { ok: true, count: 0 };
            }
            let added = 0;
            const today = formatDate(new Date());
            function addFlow(date, value) {
                const flow = normalizeFlowLabel(value);
                if (flow && parseDate(date) && date <= today && !state.user.flows[date]) {
                    state.user.flows[date] = flow;
                    added++;
                }
            }
            for (const item of list) {
                if (!parseDate(item?.start) || item.start > today) continue;
                const end = item.end || null;
                if (end && (!parseDate(end) || end < item.start || end > today)) continue;
                const overlaps = state.user.periods.some(p => p.start <= (end || today) && item.start <= (p.end || today));
                if (!overlaps) {
                    state.user.periods.push({ start: item.start, end });
                    added++;
                }
                addFlow(item.date || item.start, item.flow);
                for (const [date,value] of Object.entries(item.flows || {})) addFlow(date,value);
            }
            for (const day of flowKeys) addFlow(day, flowMap[day]);
            state.user.periods.sort((a, b) => a.start.localeCompare(b.start));
            if (added) await saveState();
            notifyInModal(parsed.warning || (added ? `已从小米健康同步 ${added} 条经期记录` : '没有新记录，已保留原有日期和经量'));
            return { ok: true, count: added };
        } catch (e) {
            notifyInModal('读取小米健康失败：' + (e.message || '请检查 Health Connect 权限'));
            return { ok: false, error: e.message };
        }
    }

    function getSummaryBadge(charId) {
        const cfg = getCharConfig(charId);
        const today = formatDate(new Date());
        const st = getCycleStatus(state.user, today);
        const parts = [];
        if (st.isActive) parts.push(`经期第 ${st.day} 天 · 预计 ${st.remainMin}–${st.remainMax} 天后结束`);
        else if (st.daysUntilNext !== null && st.daysUntilNext > 0) parts.push(`距下次预计 ${st.daysUntilNext} 天`);
        else parts.push('点击记录生理期与双人心情');
        if (cfg.syncUser || cfg.syncChar) parts.push('已同步聊天');
        return parts.join(' · ');
    }

    // === UI: 小米健康风格月历 + 双人心情弹窗 ===
    function ensureStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
        #${MODAL_ID} { position:fixed; inset:0; z-index:9600; background:rgba(30,25,22,0.42); backdrop-filter:blur(6px); display:none; align-items:flex-end; justify-content:center; }
        #${MODAL_ID}.open { display:flex; }
        #${MODAL_ID} .mc-sheet { width:100%; max-width:440px; max-height:90vh; background:#f8f5f0; color:#272220; border-radius:26px 26px 0 0; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 -12px 40px rgba(0,0,0,0.16); font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }
        #${MODAL_ID} .mc-head { display:flex; align-items:center; justify-content:space-between; padding:14px 18px 10px; }
        #${MODAL_ID} .mc-btn-ghost { border:1px solid rgba(45,38,34,0.1); background:#fff; color:#6f6661; border-radius:999px; padding:5px 11px; font-size:11.5px; cursor:pointer; }
        #${MODAL_ID} .mc-scroll { flex:1; overflow-y:auto; padding:4px 16px 24px; display:flex; flex-direction:column; gap:12px; }
        #${MODAL_ID} .mc-hero h3 { margin:0; font-size:20px; font-weight:600; font-family:"Songti SC","STSong",Georgia,serif; }
        #${MODAL_ID} .mc-hero p { margin:4px 0 0; font-size:12px; color:#6f6661; }
        #${MODAL_ID} .mc-seg { display:grid; grid-template-columns:1fr 1fr; background:#efe9e2; padding:3px; border-radius:12px; }
        #${MODAL_ID} .mc-seg button { border:none; background:transparent; padding:7px 0; border-radius:9px; font-size:12.5px; color:#6f6661; cursor:pointer; font-weight:500; }
        #${MODAL_ID} .mc-seg button.active { background:#fff; color:#272220; box-shadow:0 2px 8px rgba(39,34,32,0.06); }
        #${MODAL_ID} .mc-card { background:#fff; border:1px solid rgba(45,38,34,0.08); border-radius:18px; padding:14px; }
        #${MODAL_ID} .mc-cal-top { display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; }
        #${MODAL_ID} .mc-month-nav { display:flex; align-items:center; gap:8px; font-size:14px; font-weight:600; }
        #${MODAL_ID} .mc-month-nav button { border:none; background:#f3eee8; width:26px; height:26px; border-radius:50%; cursor:pointer; color:#272220; }
        #${MODAL_ID} .mc-weekdays, #${MODAL_ID} .mc-days { display:grid; grid-template-columns:repeat(7,1fr); text-align:center; }
        #${MODAL_ID} .mc-weekdays { font-size:10.5px; color:#a29993; margin-bottom:6px; }
        #${MODAL_ID} .mc-days { row-gap:5px; }
        #${MODAL_ID} .mc-day { border:none; background:transparent; height:38px; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:2px; cursor:pointer; padding:0; }
        #${MODAL_ID} .mc-day .num { width:27px; height:27px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-size:12px; color:#272220; }
        #${MODAL_ID} .mc-day.period .num { background:#c46b7e; color:#fff; font-weight:600; }
        #${MODAL_ID} .mc-day.pred .num { background:#f9eaee; color:#9e4b5e; border:1px dashed #c46b7e; }
        #${MODAL_ID} .mc-day.ovu .num { background:#f2eef6; color:#8d769e; }
        #${MODAL_ID} .mc-day.sel .num { box-shadow:0 0 0 2px #fff, 0 0 0 3.5px #272220; }
        #${MODAL_ID} .mc-dots { display:flex; gap:3px; height:5px; }
        #${MODAL_ID} .mc-dot { width:4.5px; height:4.5px; border-radius:50%; }
        #${MODAL_ID} .mc-dot.u { background:#c46b7e; }
        #${MODAL_ID} .mc-dot.c { background:#8d769e; }
        #${MODAL_ID} .mc-dual { display:grid; grid-template-columns:1fr 1fr; gap:9px; margin-top:10px; }
        #${MODAL_ID} .mc-mood-box { background:#f8f5f0; border-radius:13px; padding:10px 11px; }
        #${MODAL_ID} .mc-chips { display:flex; flex-wrap:wrap; gap:6px; margin-top:10px; }
        #${MODAL_ID} .mc-chip { border:1px solid rgba(45,38,34,0.1); background:#fff; color:#6f6661; border-radius:999px; padding:4px 10px; font-size:11px; cursor:pointer; }
        #${MODAL_ID} .mc-chip.on { background:#272220; color:#fff; border-color:#272220; }
        #${MODAL_ID} .mc-actions { display:flex; gap:8px; margin-top:10px; }
        #${MODAL_ID} .mc-btn-pri { flex:1; border:none; background:#c46b7e; color:#fff; padding:9px 12px; border-radius:12px; font-size:12.5px; font-weight:500; cursor:pointer; }
        #${MODAL_ID} .mc-btn-sec { border:1px solid rgba(45,38,34,0.12); background:#fff; color:#272220; padding:9px 12px; border-radius:12px; font-size:12.5px; cursor:pointer; }
        #${MODAL_ID} .mc-field-row { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:7px 0; font-size:12.5px; }
        #${MODAL_ID} input[type="number"], #${MODAL_ID} input[type="text"], #${MODAL_ID} input[type="password"] { border:1px solid rgba(45,38,34,0.14); background:#faf7f2; border-radius:9px; padding:6px 9px; font-size:12px; color:#272220; }
        `;
        document.head.appendChild(style);
    }

    function ensureModal() {
        ensureStyles();
        let el = document.getElementById(MODAL_ID);
        if (!el) {
            el = document.createElement('div');
            el.id = MODAL_ID;
            el.addEventListener('click', e => { if (e.target === el) closeModal(); });
            document.body.appendChild(el);
        }
        return el;
    }

    function closeModal() {
        const el = document.getElementById(MODAL_ID);
        if (el) el.classList.remove('open');
    }

    function openModal(charId) {
        uiState.charId = String(charId || (typeof currentChatId !== 'undefined' ? currentChatId : '') || '');
        const now = new Date();
        uiState.year = now.getFullYear();
        uiState.month = now.getMonth();
        uiState.selectedDate = formatDate(now);
        const el = ensureModal();
        renderModal();
        el.classList.add('open');
    }

    function renderModal() {
        const el = document.getElementById(MODAL_ID);
        if (!el) return;
        const cid = uiState.charId;
        const who = uiState.who;
        const prof = getProfile(who, cid);
        const today = formatDate(new Date());
        const st = getCycleStatus(prof, today);

        const estimated = who === 'char' && prof.periods.some(p => p.estimated && p.start === (st.start || st.lastStart));
        const selectedEstimate = who === 'char' && prof.periods.some(p =>
            p.estimated && uiState.selectedDate >= p.start && uiState.selectedDate <= (p.end || today));
        let headline = who === 'char' ? '尚未生成 TA 的经期' : '暂未记录经期';
        let subline = `周期 ${prof.cycleLength} 天 · 经期范围 ${prof.periodMin}–${prof.periodMax} 天`;
        if (st.isActive) {
            headline = `${estimated ? 'AI 估算' : '已确认'} · 经期第 ${st.day} 天`;
            subline = st.isOverdue
                ? `${formatShortMd(st.start)}开始 · 略超平时 ${st.maxLen} 天（可手动点结束）`
                : `${formatShortMd(st.start)}开始 · 预计 ${formatShortMd(st.expectedEndMin)}–${formatShortMd(st.expectedEndMax)} 结束`;
        } else if (st.daysUntilNext !== null) {
            headline = st.phase === 'predicted_period'
                ? '预测经期窗口（未确认）'
                : (st.phase === 'pms' ? `预测约 ${st.daysUntilNext} 天后经期` : (st.phase === 'ovulation' ? '预测排卵期窗口' : '非经期'));
            subline = `上次${estimated ? '估算' : '已确认'} ${formatShortMd(st.lastStart)} · 下次预测 ${formatShortMd(st.nextStart)}`;
        }

        const firstDay = new Date(uiState.year, uiState.month, 1);
        const daysInMonth = new Date(uiState.year, uiState.month + 1, 0).getDate();
        const startOffset = firstDay.getDay();

        // Build predicted range set
        const predSet = new Set();
        if (st.nextStart) {
            for (let i = 0; i < prof.periodMax; i++) predSet.add(addDays(st.nextStart, i));
        }

        const charMoods = getCharConfig(cid).profile.moods;
        const dayCells = [];
        for (let i = 0; i < startOffset; i++) dayCells.push('<div class="mc-day"></div>');
        for (let d = 1; d <= daysInMonth; d++) {
            const ds = `${uiState.year}-${pad2(uiState.month + 1)}-${pad2(d)}`;
            const cls = ['mc-day'];
            if (isDateInPeriod(prof, ds)) cls.push('period');
            else if (predSet.has(ds)) cls.push('pred');
            else if (st.ovulationDay && Math.abs(diffDays(ds, st.ovulationDay)) <= 1) cls.push('ovu');
            if (ds === uiState.selectedDate) cls.push('sel');

            const uMood = state.user.moods[ds]?.mood;
            const cMood = charMoods[ds]?.mood;
            dayCells.push(`<button class="${cls.join(' ')}" data-ds="${ds}" type="button"><span class="num">${d}</span><span class="mc-dots">${uMood ? '<span class="mc-dot u"></span>' : ''}${cMood ? '<span class="mc-dot c"></span>' : ''}</span></button>`);
        }

        const sel = uiState.selectedDate;
        const selInPeriod = isDateInPeriod(prof, sel);
        const selIsPredicted = !selInPeriod && predSet.has(sel);
        const selFlow = prof.flows[sel] || '';
        const uRec = state.user.moods[sel] || { mood: '', note: '' };
        const cRec = getCharConfig(cid).profile.moods[sel] || { mood: '', note: '' };

        el.innerHTML = `
        <div class="mc-sheet">
          <div class="mc-head">
            <button class="mc-btn-ghost" id="mc-close" type="button">关闭</button>
            <div style="display:flex;gap:6px;">
              ${who === 'user'
                ? '<button class="mc-btn-ghost" id="mc-mi-sync" type="button">同步小米健康</button>'
                : '<button class="mc-btn-ghost" id="mc-ai-gen-cycle" type="button">✨ AI 估算 TA 经期</button>'}
              <button class="mc-btn-ghost" id="mc-toggle-cfg" type="button">${uiState.showSettings ? '收起设置' : '周期/副API'}</button>
            </div>
          </div>
          <div id="mc-inline-msg" style="display:${uiState.inlineNotice ? 'block' : 'none'};margin:0 16px 6px;padding:8px 12px;border-radius:11px;background:#272220;color:#fff;font-size:12px;line-height:1.45;">${escHtml(uiState.inlineNotice)}</div>
          <div class="mc-scroll">
            <div class="mc-hero">
              <h3>${headline}</h3>
              <p>${subline}</p>
            </div>
            <div class="mc-seg">
              <button class="${who === 'user' ? 'active' : ''}" data-who="user" type="button">我的日历</button>
              <button class="${who === 'char' ? 'active' : ''}" data-who="char" type="button">TA 的日历</button>
            </div>

            ${uiState.showSettings ? `
            <div class="mc-card">
              <div style="font-size:13px;font-weight:600;margin-bottom:6px;">${who === 'user' ? '我的' : 'TA 的'}周期范围设定（可自定义）</div>
              <div class="mc-field-row"><span>平均周期（天）</span><input id="mc-cycle-len" type="number" min="18" max="60" value="${prof.cycleLength}" style="width:72px;"></div>
              <div class="mc-field-row"><span>经期天数范围</span><div style="display:flex;align-items:center;gap:6px;"><input id="mc-pmin" type="number" min="1" max="12" value="${prof.periodMin}" style="width:56px;"><span>至</span><input id="mc-pmax" type="number" min="1" max="14" value="${prof.periodMax}" style="width:56px;"><span>天</span></div></div>
              <div style="font-size:13px;font-weight:600;margin:10px 0 4px;">独立副 API（留空自动复用音乐副 API）</div>
              <div class="mc-field-row"><label><input id="mc-sub-en" type="checkbox" ${state.subApi.enabled ? 'checked' : ''}> 启用独立副 API</label></div>
              <input id="mc-sub-url" type="text" placeholder="Base URL (如 https://.../v1)" value="${escHtml(state.subApi.url || '')}" style="width:100%;margin-bottom:6px;">
              <input id="mc-sub-key" type="password" placeholder="API Key" value="${escHtml(state.subApi.key || '')}" style="width:100%;margin-bottom:6px;">
              <div style="display:flex;gap:6px;margin-bottom:6px;">
                <input id="mc-sub-model" type="text" placeholder="Model 名称" value="${escHtml(state.subApi.model || '')}" style="flex:1;">
                <button class="mc-btn-sec" id="mc-fetch-models" type="button" style="padding:6px 10px;white-space:nowrap;">拉取模型</button>
              </div>
              ${uiState.fetchedModels.length ? `
              <select id="mc-sub-model-select" style="width:100%;margin-bottom:8px;padding:6px 9px;border-radius:9px;border:1px solid rgba(45,38,34,0.14);background:#faf7f2;font-size:12px;color:#272220;">
                <option value="">-- 从已拉取的 ${uiState.fetchedModels.length} 个模型中选择 --</option>
                ${uiState.fetchedModels.map(m => `<option value="${escHtml(m)}" ${state.subApi.model === m ? 'selected' : ''}>${escHtml(m)}</option>`).join('')}
              </select>` : ''}
              <button class="mc-btn-pri" id="mc-save-cfg" type="button" style="width:100%;">保存周期与副 API 设置</button>
            </div>` : ''}

            <div class="mc-card">
              <div class="mc-cal-top">
                <div class="mc-month-nav">
                  <button id="mc-prev-m" type="button">‹</button>
                  <span>${uiState.year} 年 ${uiState.month + 1} 月</span>
                  <button id="mc-next-m" type="button">›</button>
                </div>
                <span style="font-size:10.5px;color:#a29993;">实心=记录 · 虚线=预测</span>
              </div>
              <div class="mc-weekdays"><span>日</span><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span></div>
              <div class="mc-days">${dayCells.join('')}</div>
            </div>

            <div class="mc-card">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <strong style="font-size:13.5px;">${formatShortMd(sel)}</strong>
                <span style="font-size:11px;padding:2px 9px;border-radius:999px;${selInPeriod ? 'color:#fff;background:#c46b7e;' : (selIsPredicted ? 'color:#9e4b5e;background:#f9eaee;border:1px dashed #c46b7e;' : 'color:#6f6661;background:#efe9e2;')}">${selInPeriod ? (selectedEstimate ? 'AI 估算经期' : '已确认经期') : (selIsPredicted ? '预测经期（未确认）' : '非经期')}</span>
              </div>
              <div class="mc-dual">
                <div class="mc-mood-box">
                  <div style="font-size:10.5px;color:#a29993;">我的心情</div>
                  <div style="font-size:13px;font-weight:600;margin:3px 0;">${escHtml(uRec.mood) || '未记录'}</div>
                  <div style="font-size:11px;color:#6f6661;line-height:1.4;">${escHtml(uRec.note) || '点下方标签或写一句'}</div>
                </div>
                <div class="mc-mood-box">
                  <div style="font-size:10.5px;color:#a29993;">TA 的心情</div>
                  <div style="font-size:13px;font-weight:600;margin:3px 0;">${escHtml(cRec.mood) || '未记录'}</div>
                  <div style="font-size:11px;color:#6f6661;line-height:1.4;">${escHtml(cRec.note) || '可点下方让 TA 记一条'}</div>
                </div>
              </div>
              ${selInPeriod ? `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:9px;padding:7px 10px;background:#faf5f6;border-radius:11px;">
                <span style="font-size:11.5px;color:#7a5660;">${who === 'user' ? '今日经量（可手写/随小米同步）' : 'TA 今日经量（AI自动生成）'}</span>
                <div style="display:flex;gap:5px;">
                  ${FLOW_PRESETS.map(f => `<button class="mc-chip ${selFlow === f ? 'on' : ''}" data-flow="${f}" type="button" style="padding:3px 9px;font-size:11px;">${f}</button>`).join('')}
                </div>
              </div>` : ''}
              <div class="mc-chips">
                ${MOOD_PRESETS.map(m => `<button class="mc-chip ${(who === 'user' ? uRec.mood : cRec.mood) === m ? 'on' : ''}" data-mood="${m}" type="button">${m}</button>`).join('')}
              </div>
              <div style="display:flex;gap:6px;margin-top:8px;">
                <input id="mc-note-input" type="text" placeholder="补一句今日备注（可选）" value="${escHtml(who === 'user' ? (uRec.note || '') : (cRec.note || ''))}" style="flex:1;">
                <button class="mc-btn-sec" id="mc-save-note" type="button" style="padding:6px 10px;">记下</button>
              </div>
              <div class="mc-actions">
                <button class="mc-btn-pri" id="mc-toggle-day" type="button">${selInPeriod ? '取消/结束本日经期' : '标记本日经期开始/结束'}</button>
                <button class="mc-btn-sec" id="mc-ai-mood" type="button">让 TA 记一条</button>
              </div>
            </div>
          </div>
        </div>`;

        el.querySelector('#mc-close').addEventListener('click', closeModal);
        el.querySelector('#mc-mi-sync')?.addEventListener('click', async () => { await syncFromXiaomiHealth(); renderModal(); });
        el.querySelector('#mc-ai-gen-cycle')?.addEventListener('click', async (ev) => {
            const btn = ev.currentTarget;
            btn.disabled = true;
            btn.textContent = '生成中...';
            await generateAiCycleProfile(cid);
            renderModal();
        });
        el.querySelector('#mc-toggle-cfg').addEventListener('click', () => { uiState.showSettings = !uiState.showSettings; renderModal(); });
        el.querySelectorAll('[data-who]').forEach(b => b.addEventListener('click', () => { uiState.who = b.dataset.who; renderModal(); }));
        el.querySelector('#mc-prev-m').addEventListener('click', () => {
            if (uiState.month === 0) { uiState.year--; uiState.month = 11; } else uiState.month--;
            renderModal();
        });
        el.querySelector('#mc-next-m').addEventListener('click', () => {
            if (uiState.month === 11) { uiState.year++; uiState.month = 0; } else uiState.month++;
            renderModal();
        });
        el.querySelectorAll('[data-ds]').forEach(b => b.addEventListener('click', () => { uiState.selectedDate = b.dataset.ds; renderModal(); }));
        el.querySelectorAll('[data-flow]').forEach(b => b.addEventListener('click', () => {
            const nextFlow = selFlow === b.dataset.flow ? '' : b.dataset.flow;
            setFlow(who, cid, sel, nextFlow);
            renderModal();
        }));
        el.querySelectorAll('[data-mood]').forEach(b => b.addEventListener('click', () => {
            setMood(who, cid, sel, b.dataset.mood);
            renderModal();
        }));
        el.querySelector('#mc-save-note').addEventListener('click', () => {
            const val = el.querySelector('#mc-note-input').value.trim();
            setMood(who, cid, sel, undefined, val);
            if (typeof showToast === 'function') showToast('已保存今日备注');
            renderModal();
        });
        el.querySelector('#mc-toggle-day').addEventListener('click', () => {
            const res = toggleDatePeriod(who, cid, sel);
            if (typeof showToast === 'function') {
                const map = { started: '已标记经期开始', ended: '已标记本次经期结束', removed: '已取消该日经期', trimmed: '已调整经期结束日' };
                showToast(map[res] || '已更新');
            }
            renderModal();
        });
        el.querySelector('#mc-ai-mood').addEventListener('click', async (ev) => {
            const btn = ev.currentTarget;
            btn.disabled = true;
            btn.textContent = '记录中…';
            try {
                await generateAiMoodForDate(cid, sel);
                renderModal();
            } catch (e) {
                if (typeof showToast === 'function') showToast(e.message || '副 API 生成失败');
                btn.disabled = false;
                btn.textContent = '让 TA 记一条';
            }
        });
        const fetchModelsBtn = el.querySelector('#mc-fetch-models');
        if (fetchModelsBtn) {
            fetchModelsBtn.addEventListener('click', async () => {
                const urlVal = el.querySelector('#mc-sub-url')?.value.trim() || '';
                const keyVal = el.querySelector('#mc-sub-key')?.value.trim() || '';
                state.subApi.url = urlVal;
                state.subApi.key = keyVal;
                fetchModelsBtn.disabled = true;
                fetchModelsBtn.textContent = '拉取中...';
                await fetchSubApiModels(urlVal, keyVal);
                renderModal();
            });
        }
        const modelSel = el.querySelector('#mc-sub-model-select');
        if (modelSel) {
            modelSel.addEventListener('change', () => {
                if (modelSel.value) {
                    const inp = el.querySelector('#mc-sub-model');
                    if (inp) inp.value = modelSel.value;
                    state.subApi.model = modelSel.value;
                }
            });
        }
        const saveCfgBtn = el.querySelector('#mc-save-cfg');
        if (saveCfgBtn) {
            saveCfgBtn.addEventListener('click', async () => {
                prof.cycleLength = Math.max(18, Math.min(60, Number(el.querySelector('#mc-cycle-len').value) || 28));
                prof.periodMin = Math.max(1, Math.min(12, Number(el.querySelector('#mc-pmin').value) || 4));
                prof.periodMax = Math.max(prof.periodMin, Math.min(14, Number(el.querySelector('#mc-pmax').value) || 6));
                state.subApi.enabled = el.querySelector('#mc-sub-en').checked;
                state.subApi.url = el.querySelector('#mc-sub-url').value.trim();
                state.subApi.key = el.querySelector('#mc-sub-key').value.trim();
                state.subApi.model = el.querySelector('#mc-sub-model').value.trim();
                await saveState();
                if (typeof showToast === 'function') showToast('周期与副 API 设置已保存');
                uiState.showSettings = false;
                renderModal();
            });
        }
    }

    // === 挂接主聊天提示词与无感标签剥离 ===
    let hookedPrompt = false;
    function hookBuildLivelyPostscript() {
        if (hookedPrompt || typeof window.buildLivelyPostscript !== 'function') return;
        hookedPrompt = true;
        const orig = window.buildLivelyPostscript;
        window.buildLivelyPostscript = function (chat) {
            let note = orig.apply(this, arguments) || '';
            if (chat?.id) {
                const extra = buildPromptContext(chat.id);
                if (extra) note = note ? `${note}\n${extra}` : extra;
            }
            return note;
        };
    }

    let hookedHandleAi = false;
    function hookHandleAiReplyContent() {
        if (hookedHandleAi || typeof window.handleAiReplyContent !== 'function') return;
        hookedHandleAi = true;
        const orig = window.handleAiReplyContent;
        window.handleAiReplyContent = async function (fullResponse, chat, targetChatId, targetChatType, isBackground = false, callGuard) {
            if (typeof fullResponse !== 'string' || targetChatType !== 'private' || !chat?.id) {
                return orig.call(this, fullResponse, chat, targetChatId, targetChatType, isBackground, callGuard);
            }
            if (!/\[CYCLE_(?:EVENT|MOOD|FLOW):/i.test(fullResponse)) {
                return orig.call(this, fullResponse, chat, targetChatId, targetChatType, isBackground, callGuard);
            }
            const beforeLen = Array.isArray(chat.history) ? chat.history.length : 0;
            const { cleanText, debugNotes } = extractAndApplyTags(chat.id, fullResponse);
            const res = await orig.call(this, cleanText, chat, targetChatId, targetChatType, isBackground, callGuard);
            if (debugNotes.length && Array.isArray(chat.history) && chat.history.length > beforeLen) {
                const debugLabel = debugNotes.join(' · ');
                for (let i = chat.history.length - 1; i >= beforeLen; i--) {
                    if (chat.history[i]?.role === 'assistant') {
                        chat.history[i].cycleSyncDebug = debugLabel;
                        if (typeof isDebugMode !== 'undefined' && isDebugMode && chat.history[i].id && typeof document !== 'undefined') {
                            const wrap = document.querySelector?.(`.message-wrapper[data-id="${chat.history[i].id}"]`);
                            if (wrap && !wrap.querySelector?.('.cycle-sync-debug')) {
                                const div = document.createElement('div');
                                div.className = 'cycle-sync-debug';
                                div.style.cssText = 'font-size:11px;line-height:1.4;color:#b85a6f;margin-top:3px;padding:2px 6px;border-radius:6px;background:rgba(196,107,126,0.1);max-width:85%;word-break:break-word;';
                                div.textContent = '[生理期同步] ' + debugLabel;
                                wrap.appendChild(div);
                            }
                        }
                        break;
                    }
                }
                try { if (typeof saveData === 'function') await saveData(); } catch (e) {}
            }
            return res;
        };
    }

    function init() {
        loadState();
        const tryHook = () => {
            hookBuildLivelyPostscript();
            hookHandleAiReplyContent();
        };
        tryHook();
        setTimeout(tryHook, 800);
        setTimeout(tryHook, 2500);
    }

    window.MouxiCycleTracker = {
        loadState,
        saveState,
        openModal,
        closeModal,
        getCycleStatus,
        buildPromptContext,
        extractAndApplyTags,
        generateAiMoodForDate,
        generateAiCycleProfile,
        setFlow,
        ensureAiTodayFlow,
        syncFromXiaomiHealth,
        getSummaryBadge,
        getCharConfig,
        setCharSync(charId, patch) {
            const cfg = getCharConfig(charId);
            if (typeof patch.syncUser === 'boolean') cfg.syncUser = patch.syncUser;
            if (typeof patch.syncChar === 'boolean') cfg.syncChar = patch.syncChar;
            if (typeof patch.autoDailyNote === 'boolean') cfg.autoDailyNote = patch.autoDailyNote;
            saveState();
        }
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
