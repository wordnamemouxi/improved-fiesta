/**
 * System Schedule Plugin (独立模块：小米/Android 系统闹钟与日历无感写入 + 专门管理页)
 * - 极轻量提示词：仅在总开关与角色独立开关均开启时按需注入，不影响人设语气
 * - 聊天主界面无感：自动剥离隐藏标记并静默写入系统时钟/日历，不插入聊天气泡卡片
 * - 专门管理页：带总开关、角色总控、默认铃声选择、闹钟/日程备注与铃声编辑、一键补写与删除
 */
(() => {
    'use strict';

    const STORAGE_KEY = 'mouxi_system_schedule_v1';
    const DB_SETTING_KEY = 'systemScheduleState';
    const MAX_RECORDS = 120;
    const WEEK_LABELS = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '日' };

    const defaultState = () => ({
        masterEnabled: false,
        showToast: true,
        defaultRingtoneUri: '',
        defaultRingtoneTitle: '系统默认',
        defaultReminderMinutes: 15,
        enabledChars: Object.create(null),
        alarms: [],
        events: []
    });

    let state = defaultState();
    let stateLoaded = false;
    let cachedState = null;
    let activeTab = 'alarms';
    let ringtonePickTarget = null; // null = default ringtone, or alarm record id / 'modal'
    let modalRingtone = { uri: '', title: '系统默认' };
    let flushing = false;

    function cloneState(raw) {
        const base = defaultState();
        if (!raw || typeof raw !== 'object') return base;
        base.masterEnabled = raw.masterEnabled === true;
        base.showToast = raw.showToast !== false;
        base.defaultRingtoneUri = typeof raw.defaultRingtoneUri === 'string' ? raw.defaultRingtoneUri : '';
        base.defaultRingtoneTitle = typeof raw.defaultRingtoneTitle === 'string' && raw.defaultRingtoneTitle.trim()
            ? raw.defaultRingtoneTitle.trim()
            : (base.defaultRingtoneUri === 'silent' ? '静音' : '系统默认');
        base.defaultReminderMinutes = Number.isFinite(Number(raw.defaultReminderMinutes))
            ? Math.max(0, Math.min(1440, Math.round(Number(raw.defaultReminderMinutes))))
            : 15;
        if (raw.enabledChars && typeof raw.enabledChars === 'object') {
            for (const [k, v] of Object.entries(raw.enabledChars)) {
                if (v === true) base.enabledChars[String(k)] = true;
            }
        }
        base.alarms = Array.isArray(raw.alarms) ? raw.alarms.slice(0, MAX_RECORDS) : [];
        base.events = Array.isArray(raw.events) ? raw.events.slice(0, MAX_RECORDS) : [];
        return base;
    }

    function readLocalCache() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw && raw !== cachedState) {
                state = cloneState(JSON.parse(raw));
                cachedState = raw;
            }
        } catch (e) {}
    }

    function writeLocalCache() {
        const raw = JSON.stringify(state);
        localStorage.setItem(STORAGE_KEY, raw);
        cachedState = raw;
    }

    async function loadState() {
        readLocalCache();
        try {
            if (window.dexieDB?.globalSettings) {
                const row = await window.dexieDB.globalSettings.get(DB_SETTING_KEY);
                if (row?.value && typeof row.value === 'object') {
                    state = cloneState(row.value);
                    try { writeLocalCache(); } catch (e) {}
                }
            }
        } catch (e) {
            console.warn('[SystemSchedule] loadState failed:', e);
        }
        stateLoaded = true;
        return state;
    }

    async function saveState() {
        state.alarms = state.alarms.slice(0, MAX_RECORDS);
        state.events = state.events.slice(0, MAX_RECORDS);
        try { writeLocalCache(); } catch (e) {}
        try {
            if (window.dexieDB?.globalSettings) {
                await window.dexieDB.globalSettings.put({ key: DB_SETTING_KEY, value: state });
            }
        } catch (e) {
            console.warn('[SystemSchedule] saveState failed:', e);
        }
    }

    function callShowToast(msg) {
        if (!msg) return;
        try {
            if (typeof showToast === 'function') { showToast(msg); return; }
        } catch (e) {}
        try { window.showToast?.(msg); } catch (e) {}
    }

    function callSwitchScreen(targetId) {
        if (!targetId) return;
        try {
            if (typeof switchScreen === 'function') { switchScreen(targetId); return; }
        } catch (e) {}
        try { window.switchScreen?.(targetId); } catch (e) {}
    }

    function isAndroid() {
        return Boolean(window.MouxiAndroid && typeof window.MouxiAndroid.setSystemAlarm === 'function');
    }

    function hasCalendarPerm() {
        try {
            return Boolean(window.MouxiAndroid?.hasCalendarPermission?.());
        } catch (e) {
            return false;
        }
    }

    function isEnabledForChat(chatId) {
        if (!chatId || !state.masterEnabled) return false;
        return state.enabledChars[String(chatId)] === true;
    }

    function uid(prefix) {
        return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    }

    function pad2(n) {
        return String(Math.max(0, Number(n) || 0)).padStart(2, '0');
    }

    function formatNowForPrompt(now = new Date()) {
        const w = ['日', '一', '二', '三', '四', '五', '六'][now.getDay()];
        return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}（周${w}）`;
    }

    function parseRepeatDays(raw) {
        if (!raw) return [];
        const s = String(raw).trim();
        if (!s || /^(单次|一次|无|不重复|none|once)$/i.test(s)) return [];
        if (/^(每天|每日|daily|everyday)$/i.test(s)) return [1, 2, 3, 4, 5, 6, 7];
        if (/^(工作日|weekday|weekdays)$/i.test(s)) return [1, 2, 3, 4, 5];
        if (/^(周末|weekend|weekends)$/i.test(s)) return [6, 7];
        const map = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 7, '天': 7 };
        const found = new Set();
        for (const ch of s) {
            if (map[ch]) found.add(map[ch]);
            else if (ch >= '1' && ch <= '7') found.add(Number(ch));
        }
        return Array.from(found).sort((a, b) => a - b);
    }

    function formatDaysLabel(days) {
        if (!Array.isArray(days) || days.length === 0) return '单次';
        const key = days.join(',');
        if (key === '1,2,3,4,5,6,7') return '每天';
        if (key === '1,2,3,4,5') return '工作日';
        if (key === '6,7') return '周末';
        return '周' + days.map(d => WEEK_LABELS[d] || '').join('');
    }

    function parseAlarmTag(inner) {
        const parts = String(inner || '').split('|').map(s => s.trim());
        const timeMatch = (parts[0] || '').match(/^(\d{1,2})\s*[:：]\s*(\d{1,2})$/);
        if (!timeMatch) return null;
        const hour = Number(timeMatch[1]);
        const minute = Number(timeMatch[2]);
        if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
        const note = (parts[1] || '').slice(0, 60);
        const days = parseRepeatDays(parts[2] || '');
        const ringtoneHint = (parts[3] || '').trim();
        let ringtoneUri = state.defaultRingtoneUri || '';
        let ringtoneTitle = state.defaultRingtoneTitle || '系统默认';
        if (/^(silent|静音|震动|无声)$/i.test(ringtoneHint)) {
            ringtoneUri = 'silent';
            ringtoneTitle = '静音';
        } else if (/^(default|默认)$/i.test(ringtoneHint)) {
            ringtoneUri = '';
            ringtoneTitle = '系统默认';
        }
        return { hour, minute, note, days, ringtoneUri, ringtoneTitle };
    }

    function parseLocalDate(year, month, day, hour, minute, allDay) {
        const date = new Date(year, month - 1, day, hour, minute, 0, 0);
        if (date.getFullYear() !== year || date.getMonth() !== month - 1 ||
            date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute) return null;
        return { ms: date.getTime(), allDay };
    }

    function parseDateTimeStr(raw, refDate = new Date()) {
        if (!raw) return null;
        const s = String(raw).trim().replace(/[\/\.]/g, '-');
        let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2})\s*[:：]\s*(\d{1,2}))?$/);
        if (m) {
            const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
            const hasTime = m[4] !== undefined;
            const hh = hasTime ? Number(m[4]) : 9;
            const mm = hasTime ? Number(m[5]) : 0;
            return parseLocalDate(y, mo, d, hh, mm, !hasTime);
        }
        m = s.match(/^(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2})\s*[:：]\s*(\d{1,2}))?$/);
        if (m) {
            const mo = Number(m[1]), d = Number(m[2]);
            const hasTime = m[3] !== undefined;
            const hh = hasTime ? Number(m[3]) : 9;
            const mm = hasTime ? Number(m[4]) : 0;
            return parseLocalDate(refDate.getFullYear(), mo, d, hh, mm, !hasTime);
        }
        return null;
    }

    function parseCalendarTag(inner, now = new Date()) {
        const parts = String(inner || '').split('|').map(s => s.trim());
        const startParsed = parseDateTimeStr(parts[0], now);
        if (!startParsed) return null;
        const nextDay = new Date(startParsed.ms);
        nextDay.setDate(nextDay.getDate() + 1);
        let endMs = startParsed.allDay ? nextDay.getTime() : startParsed.ms + 3600000;
        let titleIdx = 2;
        if (parts[1]) {
            const timeOnly = parts[1].match(/^(\d{1,2})\s*[:：]\s*(\d{1,2})$/);
            const endParsed = parseDateTimeStr(parts[1], new Date(startParsed.ms));
            if (timeOnly && !startParsed.allDay) {
                if (Number(timeOnly[1]) > 23 || Number(timeOnly[2]) > 59) return null;
                const d = new Date(startParsed.ms);
                d.setHours(Number(timeOnly[1]), Number(timeOnly[2]), 0, 0);
                if (d.getTime() > startParsed.ms) endMs = d.getTime();
            } else if (endParsed && endParsed.ms > startParsed.ms) {
                endMs = endParsed.ms;
            } else if (!parts[2]) {
                // Fallback if AI omitted end time and put title in slot 2
                titleIdx = 1;
            }
        }
        const title = (parts[titleIdx] || '新日程').slice(0, 80);
        const note = (parts[titleIdx + 1] || '').slice(0, 300);
        const remRaw = parts[titleIdx + 2] || '';
        let reminderMinutes = state.defaultReminderMinutes;
        if (remRaw) {
            if (/^(无|不提醒|none|-1)$/i.test(remRaw)) reminderMinutes = -1;
            else {
                const rm = remRaw.match(/(\d{1,4})/);
                if (rm) reminderMinutes = Math.min(1440, Number(rm[1]));
            }
        }
        return {
            startAt: startParsed.ms,
            endAt: endMs,
            allDay: startParsed.allDay,
            title,
            note,
            reminderMinutes
        };
    }

    function extractDirectives(fullResponse, now = new Date()) {
        if (typeof fullResponse !== 'string' || !fullResponse) {
            return { cleaned: fullResponse, alarms: [], events: [] };
        }
        const thinkEnd = fullResponse.lastIndexOf('</thinking>');
        const head = thinkEnd !== -1 ? fullResponse.slice(0, thinkEnd + 11) : '';
        const body = fullResponse.slice(head.length);
        const alarms = [];
        const events = [];
        const alarmRe = /\[SET_ALARM:([^\]]+)\]/gi;
        const calRe = /\[SET_CALENDAR:([^\]]+)\]/gi;
        let m;
        while ((m = alarmRe.exec(body)) !== null) {
            const parsed = parseAlarmTag(m[1]);
            if (parsed) alarms.push(parsed);
        }
        while ((m = calRe.exec(body)) !== null) {
            const parsed = parseCalendarTag(m[1], now);
            if (parsed) events.push(parsed);
        }
        const cleanedBody = body
            .replace(/\[SET_ALARM:[^\]]*\]/gi, '')
            .replace(/\[SET_CALENDAR:[^\]]*\]/gi, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        return { cleaned: head + cleanedBody, alarms, events };
    }

    function parseBridgeJson(raw) {
        if (!raw) return { ok: false, reason: 'empty_response' };
        try {
            const result = JSON.parse(String(raw));
            if (result && typeof result.ok === 'boolean') return result;
        } catch (e) {}
        return { ok: false, reason: 'invalid_json' };
    }

    function applyAlarmToAndroid(rec, skipUi = true) {
        if (!isAndroid()) {
            rec.status = 'web';
            rec.error = '仅 Android 端支持写入系统时钟';
            return { ok: false, webOnly: true };
        }
        const daysCsv = Array.isArray(rec.days) ? rec.days.join(',') : '';
        const res = parseBridgeJson(window.MouxiAndroid.setSystemAlarm(
            Number(rec.hour),
            Number(rec.minute),
            String(rec.note || ''),
            daysCsv,
            String(rec.ringtoneUri || ''),
            Boolean(skipUi)
        ));
        if (res.ok) {
            rec.status = 'synced';
            rec.syncedAt = Date.now();
            rec.error = '';
        } else if (res.deferred) {
            rec.status = 'pending';
            rec.error = '后台触发，切回前台自动补写';
        } else {
            rec.status = 'failed';
            rec.error = res.reason || '写入失败';
        }
        return res;
    }

    function applyEventToAndroid(rec) {
        if (!isAndroid()) {
            rec.status = 'web';
            rec.error = '仅 Android 端支持写入系统日历';
            return { ok: false, webOnly: true };
        }
        const args = [
            String(rec.startAt),
            String(rec.endAt),
            String(rec.title || '新日程'),
            String(rec.note || ''),
            Number.isFinite(Number(rec.reminderMinutes)) ? Number(rec.reminderMinutes) : 15,
            Boolean(rec.allDay)
        ];
        const bridge = window.MouxiAndroid;
        const res = parseBridgeJson(rec.eventId
            ? bridge.updateCalendarEvent?.(String(rec.eventId), ...args)
            : bridge.createCalendarEvent(...args));
        if (res.ok) {
            rec.status = 'synced';
            rec.eventId = res.eventId || rec.eventId || '';
            rec.syncedAt = Date.now();
            rec.error = '';
        } else if (res.needsPermission || res.deferred) {
            rec.status = 'pending';
            rec.error = res.needsPermission ? '缺少日历权限，授权后自动补写' : '后台触发，切回前台自动补写';
        } else {
            rec.status = 'failed';
            rec.error = res.reason || '写入失败';
        }
        return res;
    }

    function notifyQuiet(msg) {
        if (!state.showToast || !msg) return;
        if (window.MouxiAndroid?.isAlarmWorker?.()) return;
        callShowToast(msg);
    }

    async function executeDirectives(chat, alarms, events) {
        if (!alarms.length && !events.length) return;
        const charName = chat?.remarkName || chat?.name || chat?.realName || '角色';
        const chatId = String(chat?.id || '');
        const toastParts = [];
        let needsCalPerm = false;

        for (const item of alarms) {
            const rec = {
                id: uid('alm'),
                chatId,
                charName,
                hour: item.hour,
                minute: item.minute,
                note: item.note || '',
                days: item.days || [],
                ringtoneUri: item.ringtoneUri || '',
                ringtoneTitle: item.ringtoneTitle || '系统默认',
                status: 'pending',
                error: '',
                createdAt: Date.now(),
                syncedAt: 0
            };
            const res = applyAlarmToAndroid(rec, true);
            state.alarms.unshift(rec);
            const t = `${pad2(rec.hour)}:${pad2(rec.minute)}`;
            if (res.ok) toastParts.push(`闹钟 ${t}${rec.note ? ' · ' + rec.note : ''}`);
            else if (res.deferred) toastParts.push(`闹钟 ${t}（回前台自动补写）`);
        }

        for (const item of events) {
            const rec = {
                id: uid('evt'),
                chatId,
                charName,
                title: item.title || '新日程',
                startAt: item.startAt,
                endAt: item.endAt,
                allDay: Boolean(item.allDay),
                note: item.note || '',
                reminderMinutes: item.reminderMinutes,
                eventId: '',
                status: 'pending',
                error: '',
                createdAt: Date.now(),
                syncedAt: 0
            };
            const res = applyEventToAndroid(rec);
            state.events.unshift(rec);
            if (res.ok) toastParts.push(`日程「${rec.title}」`);
            else if (res.needsPermission) needsCalPerm = true;
        }

        await saveState();
        if (toastParts.length) {
            notifyQuiet(`已添加 ${toastParts.join('、')}`);
        } else if (needsCalPerm) {
            notifyQuiet('日程已暂存，请在「闹钟与日历」授权后自动补写');
        }
        renderScreenIfVisible();
    }

    async function flushPending(manual = false) {
        if (flushing || !isAndroid() || window.MouxiAndroid?.isAlarmWorker?.()) return 0;
        flushing = true;
        let syncedCount = 0;
        let attempted = false;
        try {
            if (!stateLoaded) await loadState();
            else readLocalCache();
            for (const rec of state.alarms) {
                if (rec.status === 'pending' && (manual || !rec.chatId || isEnabledForChat(rec.chatId))) {
                    attempted = true;
                    const res = applyAlarmToAndroid(rec, true);
                    if (res.ok) syncedCount++;
                }
            }
            if (hasCalendarPerm()) {
                for (const rec of state.events) {
                    if (rec.status === 'pending' && (manual || !rec.chatId || isEnabledForChat(rec.chatId))) {
                        attempted = true;
                        const res = applyEventToAndroid(rec);
                        if (res.ok) syncedCount++;
                    }
                }
            }
            if (attempted) await saveState();
            if (syncedCount > 0) {
                notifyQuiet(`已补写 ${syncedCount} 项到手机`);
                renderScreenIfVisible();
            } else if (manual) {
                callShowToast(hasCalendarPerm() ? '暂无可补写项' : '请先授权日历权限');
            }
        } finally {
            flushing = false;
        }
        return syncedCount;
    }

    // 1. 极轻量提示词注入（仅在总开关 + 该角色开关同时开启时生效）
    let hookedPrompt = false;
    function hookBuildLivelyPostscript() {
        if (hookedPrompt || typeof window.buildLivelyPostscript !== 'function') return;
        hookedPrompt = true;
        const origBuild = window.buildLivelyPostscript;
        const wrapped = function (chat) {
            let note = origBuild.apply(this, arguments) || '';
            if (chat?.id && isEnabledForChat(chat.id)) {
                const extra = `[手机闹钟/日历] 现在${formatNowForPrompt()}。仅用户明确要求时在末尾另起一行附隐藏标记（勿改人设）：\n[SET_ALARM:HH:MM|备注|重复1-7可选|铃声default/silent可选]\n[SET_CALENDAR:YYYY-MM-DD HH:MM|结束时间可选|标题|备注可选|提前分钟可选]`;
                note = note ? `${note}\n${extra}` : extra;
            }
            return note;
        };
        wrapped.__sysScheduleWrapped = true;
        window.buildLivelyPostscript = wrapped;
    }

    // 2. 无感拦截并剥离隐藏标记，成功后直接写入手机
    let hookedHandleAi = false;
    function hookHandleAiReplyContent() {
        if (hookedHandleAi || typeof window.handleAiReplyContent !== 'function') return;
        hookedHandleAi = true;
        const origHandle = window.handleAiReplyContent;
        const wrapped = async function (fullResponse, chat, targetChatId, targetChatType, isBackground = false, callGuard) {
            if (typeof fullResponse !== 'string' || targetChatType !== 'private' || !chat?.id) {
                return origHandle.call(this, fullResponse, chat, targetChatId, targetChatType, isBackground, callGuard);
            }
            const hasTag = /\[SET_(?:ALARM|CALENDAR):/i.test(fullResponse);
            if (!hasTag) {
                return origHandle.call(this, fullResponse, chat, targetChatId, targetChatType, isBackground, callGuard);
            }
            const beforeCount = Array.isArray(chat.history) ? chat.history.filter(m => m.role === 'assistant').length : 0;
            const { cleaned, alarms, events } = extractDirectives(fullResponse);
            const result = await origHandle.call(this, cleaned, chat, targetChatId, targetChatType, isBackground, callGuard);
            const afterCount = Array.isArray(chat.history) ? chat.history.filter(m => m.role === 'assistant').length : 0;
            readLocalCache();
            if ((!callGuard || await callGuard()) && afterCount > beforeCount && isEnabledForChat(chat.id)) {
                await executeDirectives(chat, alarms, events);
            }
            return result;
        };
        wrapped.__sysScheduleWrapped = true;
        window.handleAiReplyContent = wrapped;
    }

    // 3. 单角色聊天设置页独立开关（轻量单行卡片，挂在智慧预约下方）
    let hookedSettings = false;
    function hookChatSettingsUi() {
        if (hookedSettings || typeof window.injectChatSettingsHtml !== 'function') return;
        hookedSettings = true;
        const origInject = window.injectChatSettingsHtml;
        const wrapped = function () {
            const ret = origInject.apply(this, arguments);
            try { mountCharSettingCard(); } catch (e) {}
            return ret;
        };
        wrapped.__sysScheduleWrapped = true;
        window.injectChatSettingsHtml = wrapped;
    }

    function getActiveChatId() {
        if (typeof currentChatId !== 'undefined' && currentChatId) return String(currentChatId);
        return '';
    }

    function mountCharSettingCard() {
        const container = document.getElementById('auto-reply-settings-container')
            || document.getElementById('setting-smart-auto-reply-enabled')?.closest('.feature-card')?.parentElement;
        if (!container) return;
        let card = document.getElementById('uwu-sys-schedule-char-card');
        if (!card) {
            card = document.createElement('div');
            card.id = 'uwu-sys-schedule-char-card';
            card.className = 'feature-card';
            card.style.cssText = 'margin-top:8px;padding:10px 12px;border-radius:12px;display:flex;align-items:center;justify-content:space-between;gap:10px;';
            card.innerHTML = `
                <div style="min-width:0;flex:1;">
                    <div style="font-size:13.5px;font-weight:600;color:#222;">允许定闹钟与日历</div>
                    <div id="uwu-sys-schedule-char-sub" style="font-size:11.5px;color:#888;margin-top:2px;">关闭</div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
                    <button type="button" id="uwu-sys-schedule-open-btn" style="font-size:11.5px;color:#666;background:#f3f4f6;border:none;border-radius:999px;padding:4px 9px;cursor:pointer;">管理 ›</button>
                    <label class="kkt-switch" style="transform:scale(0.88);transform-origin:right center;">
                        <input type="checkbox" id="uwu-sys-schedule-char-switch">
                        <span class="kkt-slider"></span>
                    </label>
                </div>
            `;
            container.appendChild(card);
            card.querySelector('#uwu-sys-schedule-open-btn')?.addEventListener('click', (e) => {
                e.stopPropagation();
                openScreen();
            });
            card.querySelector('#uwu-sys-schedule-char-switch')?.addEventListener('change', async (e) => {
                const cid = getActiveChatId();
                if (!cid) return;
                if (e.target.checked) {
                    state.enabledChars[cid] = true;
                    if (!state.masterEnabled) {
                        state.masterEnabled = true;
                        callShowToast('已同步打开「闹钟与日历」总开关');
                    }
                } else {
                    delete state.enabledChars[cid];
                }
                await saveState();
                syncCharSettingCard();
                renderScreenIfVisible();
            });
        }
        syncCharSettingCard();
    }

    function syncCharSettingCard() {
        const sw = document.getElementById('uwu-sys-schedule-char-switch');
        const sub = document.getElementById('uwu-sys-schedule-char-sub');
        const cid = getActiveChatId();
        if (!sw || !sub || !cid) return;
        const on = state.enabledChars[cid] === true;
        sw.checked = on;
        sw.closest('.feature-card')?.classList.toggle('is-on', on && state.masterEnabled);
        if (!on) sub.textContent = '关闭 · 不注入提示词';
        else if (!state.masterEnabled) sub.textContent = '已勾选 · 总开关当前关闭';
        else sub.textContent = '已开启 · 聊天时无感写入手机';
    }

    // 4. 专门管理界面（简洁小按钮 + 顶部总开关 + 闹钟/日程/角色三段式）
    function injectStyles() {
        if (document.getElementById('sys-schedule-styles')) return;
        const style = document.createElement('style');
        style.id = 'sys-schedule-styles';
        style.textContent = `
            #system-schedule-screen { background: #f6f7f9; }
            #system-schedule-screen .app-header { display: flex; align-items: center; justify-content: space-between; }
            .ss-master-wrap { display: inline-flex; align-items: center; gap: 6px; padding-right: 4px; }
            .ss-master-label { font-size: 12px; color: #555; font-weight: 500; }
            .ss-switch-sm { transform: scale(0.8); transform-origin: right center; }
            .ss-body { padding: 10px 12px 24px; max-width: 720px; margin: 0 auto; box-sizing: border-box; }
            .ss-off-tip { font-size: 11.5px; color: #9ca3af; background: #eef0f3; border-radius: 8px; padding: 6px 10px; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between; }
            .ss-bar { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 10px; }
            .ss-bar-left { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-width: 0; flex: 1; }
            .ss-pill { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 9px; border-radius: 999px; border: 1px solid #e5e7eb; background: #fff; color: #374151; font-size: 11.5px; cursor: pointer; white-space: nowrap; flex-shrink: 0; }
            .ss-pill:active { background: #f3f4f6; }
            .ss-pill.is-accent { border-color: #111827; background: #111827; color: #fff; }
            .ss-pill.is-warn { border-color: #f59e0b; background: #fffbeb; color: #b45309; }
            .ss-tabs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; background: #e9ecf0; padding: 3px; border-radius: 10px; margin-bottom: 10px; }
            .ss-tab { border: none; background: transparent; border-radius: 8px; height: 30px; font-size: 12.5px; font-weight: 500; color: #6b7280; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 4px; }
            .ss-tab.active { background: #fff; color: #111827; box-shadow: 0 1px 2px rgba(0,0,0,0.06); }
            .ss-badge { font-size: 10.5px; color: #9ca3af; font-weight: 400; }
            .ss-tab.active .ss-badge { color: #4b5563; }
            .ss-list { display: flex; flex-direction: column; gap: 6px; }
            .ss-row { background: #fff; border-radius: 11px; padding: 10px 11px; display: flex; align-items: center; gap: 10px; border: 1px solid rgba(0,0,0,0.04); cursor: pointer; }
            .ss-row:active { background: #fafafa; }
            .ss-char-row { cursor: pointer; }
            .ss-time { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; color: #111827; min-width: 58px; letter-spacing: -0.5px; }
            .ss-date-box { min-width: 48px; padding: 4px 6px; border-radius: 8px; background: #f3f4f6; text-align: center; line-height: 1.2; }
            .ss-date-md { font-size: 12.5px; font-weight: 700; color: #111827; font-variant-numeric: tabular-nums; }
            .ss-date-hm { font-size: 10.5px; color: #6b7280; font-variant-numeric: tabular-nums; }
            .ss-main { min-width: 0; flex: 1; }
            .ss-title { font-size: 13.5px; font-weight: 600; color: #1f2937; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .ss-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin-top: 3px; font-size: 11px; color: #6b7280; }
            .ss-note { font-size: 11.5px; color: #6b7280; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .ss-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
            .ss-dot.synced { background: #10b981; }
            .ss-dot.pending { background: #f59e0b; }
            .ss-dot.failed { background: #ef4444; }
            .ss-dot.web { background: #9ca3af; }
            .ss-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
            .ss-btn { height: 24px; padding: 0 7px; border-radius: 6px; border: 1px solid #e5e7eb; background: #fff; color: #4b5563; font-size: 11px; cursor: pointer; }
            .ss-btn:active { background: #f3f4f6; }
            .ss-btn.danger { color: #dc2626; border-color: #fee2e2; background: #fef2f2; }
            .ss-char-bulk { display: flex; align-items: center; justify-content: space-between; padding: 2px 2px 8px; }
            .ss-char-row { background: #fff; border-radius: 10px; padding: 8px 11px; display: flex; align-items: center; justify-content: space-between; gap: 10px; border: 1px solid rgba(0,0,0,0.04); }
            .ss-char-info { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }
            .ss-avatar { width: 30px; height: 30px; border-radius: 50%; object-fit: cover; background: #e5e7eb; flex-shrink: 0; }
            .ss-empty { text-align: center; color: #9ca3af; font-size: 12.5px; padding: 36px 12px; }
            .ss-modal-bg { position: fixed; inset: 0; background: rgba(0,0,0,0.38); z-index: 9999; display: none; align-items: center; justify-content: center; padding: 16px; }
            .ss-modal-bg.open { display: flex; }
            .ss-modal { background: #fff; border-radius: 14px; width: 100%; max-width: 360px; padding: 14px; box-shadow: 0 12px 32px rgba(0,0,0,0.18); }
            .ss-modal h4 { margin: 0 0 10px; font-size: 14.5px; color: #111827; }
            .ss-field { margin-bottom: 9px; }
            .ss-field label { display: block; font-size: 11.5px; color: #6b7280; margin-bottom: 3px; }
            .ss-field input, .ss-field textarea, .ss-field select { width: 100%; box-sizing: border-box; border: 1px solid #d1d5db; border-radius: 8px; padding: 6px 8px; font-size: 13px; background: #fff; color: #111827; }
            .ss-days { display: flex; gap: 4px; flex-wrap: wrap; }
            .ss-day-chip { width: 30px; height: 26px; border-radius: 6px; border: 1px solid #d1d5db; background: #fff; color: #4b5563; font-size: 11.5px; cursor: pointer; }
            .ss-day-chip.on { background: #111827; border-color: #111827; color: #fff; }
            .ss-modal-foot { display: flex; justify-content: flex-end; gap: 6px; margin-top: 12px; }
        `;
        document.head.appendChild(style);
    }

    function ensureScreenDom() {
        injectStyles();
        let screen = document.getElementById('system-schedule-screen');
        if (screen) return screen;
        screen = document.createElement('div');
        screen.id = 'system-schedule-screen';
        screen.className = 'screen';
        screen.innerHTML = `
            <header class="app-header">
                <button class="back-btn" data-target="more-screen">‹</button>
                <div class="title-container"><h1 class="title">闹钟与日历</h1></div>
                <div class="ss-master-wrap">
                    <span class="ss-master-label" id="ss-master-text">总开关</span>
                    <label class="kkt-switch ss-switch-sm">
                        <input type="checkbox" id="ss-master-switch">
                        <span class="kkt-slider"></span>
                    </label>
                </div>
            </header>
            <main class="content ss-body">
                <div id="ss-off-banner"></div>
                <div class="ss-bar" id="ss-utility-bar"></div>
                <div class="ss-tabs" id="ss-tabs">
                    <button type="button" class="ss-tab active" data-tab="alarms">闹钟 <span class="ss-badge" id="ss-cnt-alarms">0</span></button>
                    <button type="button" class="ss-tab" data-tab="events">日程 <span class="ss-badge" id="ss-cnt-events">0</span></button>
                    <button type="button" class="ss-tab" data-tab="chars">角色 <span class="ss-badge" id="ss-cnt-chars">0</span></button>
                </div>
                <div id="ss-panel"></div>
            </main>
            <div class="ss-modal-bg" id="ss-editor-modal">
                <div class="ss-modal" id="ss-editor-box"></div>
            </div>
        `;
        const host = document.getElementById('cot-settings-screen')?.parentElement || document.body;
        host.appendChild(screen);

        screen.querySelector('.back-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            callSwitchScreen(lastReturnScreen || 'more-screen');
        });

        screen.querySelector('#ss-master-switch').addEventListener('change', async (e) => {
            state.masterEnabled = e.target.checked;
            await saveState();
            syncCharSettingCard();
            renderScreen();
        });

        screen.querySelector('#ss-tabs').addEventListener('click', (e) => {
            const btn = e.target.closest('.ss-tab');
            if (!btn) return;
            activeTab = btn.dataset.tab;
            renderScreen();
        });

        screen.querySelector('#ss-editor-modal').addEventListener('click', (e) => {
            if (e.target.id === 'ss-editor-modal') closeEditorModal();
        });

        return screen;
    }

    function esc(s) {
        return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function statusText(st) {
        if (st === 'synced') return '已写入';
        if (st === 'pending') return '待补写';
        if (st === 'failed') return '失败';
        return '仅记录';
    }

    function formatEventDates(ev) {
        const s = new Date(ev.startAt);
        const e = new Date(ev.endAt || ev.startAt + 3600000);
        const md = `${pad2(s.getMonth() + 1)}/${pad2(s.getDate())}`;
        const hm = ev.allDay ? '全天' : `${pad2(s.getHours())}:${pad2(s.getMinutes())}`;
        const range = ev.allDay ? '全天' : `${pad2(s.getHours())}:${pad2(s.getMinutes())}–${pad2(e.getHours())}:${pad2(e.getMinutes())}`;
        return { md, hm, range };
    }

    function renderUtilityBar() {
        const bar = document.getElementById('ss-utility-bar');
        if (!bar) return;
        const android = isAndroid();
        const calOk = hasCalendarPerm();
        const pendingCount = state.alarms.filter(a => a.status === 'pending').length
            + state.events.filter(e => e.status === 'pending').length;

        const offBanner = document.getElementById('ss-off-banner');
        if (offBanner) {
            offBanner.innerHTML = state.masterEnabled
                ? ''
                : `<div class="ss-off-tip"><span>总开关已关闭 · 角色暂不会自动写入</span><span style="color:#6b7280;">右上角开启</span></div>`;
        }
        const leftPills = [];
        if (android && !calOk) {
            leftPills.push(`<button type="button" class="ss-pill is-warn" data-act="req-cal">授权日历</button>`);
        }
        if (android && pendingCount > 0) {
            leftPills.push(`<button type="button" class="ss-pill is-warn" data-act="flush">补写 ${pendingCount}</button>`);
        }
        leftPills.push(`<button type="button" class="ss-pill" data-act="pick-default-rt">铃声·${esc(state.defaultRingtoneTitle || '默认')}</button>`);
        leftPills.push(`<button type="button" class="ss-pill" data-act="toggle-toast">提示·${state.showToast ? '开' : '关'}</button>`);
        if (!android) {
            leftPills.push(`<span class="ss-pill" style="color:#9ca3af;cursor:default;">仅Android直写</span>`);
        }
        const addBtn = activeTab === 'chars'
            ? ''
            : `<button type="button" class="ss-pill is-accent" data-act="add-manual">+ ${activeTab === 'events' ? '日程' : '闹钟'}</button>`;
        bar.innerHTML = `<div class="ss-bar-left">${leftPills.join('')}</div>${addBtn}`;
        bar.onclick = async (e) => {
            const btn = e.target.closest('[data-act]');
            if (!btn) return;
            const act = btn.dataset.act;
            if (act === 'req-cal') {
                window.MouxiAndroid?.requestCalendarPermission?.();
            } else if (act === 'flush') {
                await flushPending(true);
            } else if (act === 'toggle-toast') {
                state.showToast = !state.showToast;
                await saveState();
                renderUtilityBar();
            } else if (act === 'pick-default-rt') {
                if (isAndroid()) {
                    ringtonePickTarget = 'default';
                    window.MouxiAndroid.pickAlarmRingtone(state.defaultRingtoneUri || '');
                } else {
                    // Web fallback cycle between 系统默认 / 静音
                    if (state.defaultRingtoneUri === 'silent') {
                        state.defaultRingtoneUri = '';
                        state.defaultRingtoneTitle = '系统默认';
                    } else {
                        state.defaultRingtoneUri = 'silent';
                        state.defaultRingtoneTitle = '静音';
                    }
                    await saveState();
                    renderUtilityBar();
                }
            } else if (act === 'add-manual') {
                openEditorModal(activeTab === 'events' ? 'event' : 'alarm', null);
            }
        };
    }

    function renderAlarms(panel) {
        if (!state.alarms.length) {
            panel.innerHTML = `<div class="ss-empty">暂无闹钟记录<br><span style="font-size:11px;">开启总开关与角色开关后，聊天里说“帮我定个闹钟”即自动写入</span></div>`;
            return;
        }
        panel.innerHTML = `<div class="ss-list">${state.alarms.map(a => `
            <div class="ss-row" data-id="${esc(a.id)}" data-row-edit="alarm">
                <div class="ss-time">${pad2(a.hour)}:${pad2(a.minute)}</div>
                <div class="ss-main">
                    <div class="ss-title">${esc(a.note || '闹钟')}</div>
                    <div class="ss-meta">
                        <span class="ss-dot ${esc(a.status)}"></span>
                        <span>${statusText(a.status)}</span>
                        <span>· ${esc(formatDaysLabel(a.days))}</span>
                        <span>· ${esc(a.ringtoneTitle || '系统默认')}</span>
                        ${a.charName ? `<span>· ${esc(a.charName)}</span>` : ''}
                    </div>
                </div>
                <div class="ss-actions">
                    <button type="button" class="ss-btn" data-op="resync-alarm">${a.status === 'pending' ? '补写' : '重设'}</button>
                    <button type="button" class="ss-btn danger" data-op="del-alarm">删</button>
                </div>
            </div>
        `).join('')}</div>`;
    }

    function renderEvents(panel) {
        if (!state.events.length) {
            panel.innerHTML = `<div class="ss-empty">暂无日程记录<br><span style="font-size:11px;">聊天里说“帮我加个日程”后将自动写入小米日历</span></div>`;
            return;
        }
        panel.innerHTML = `<div class="ss-list">${state.events.map(ev => {
            const d = formatEventDates(ev);
            const remTxt = ev.reminderMinutes >= 0 ? `提前${ev.reminderMinutes}分` : '无提醒';
            return `
            <div class="ss-row" data-id="${esc(ev.id)}" data-row-edit="event">
                <div class="ss-date-box">
                    <div class="ss-date-md">${d.md}</div>
                    <div class="ss-date-hm">${d.hm}</div>
                </div>
                <div class="ss-main">
                    <div class="ss-title">${esc(ev.title || '新日程')}</div>
                    ${ev.note ? `<div class="ss-note">${esc(ev.note)}</div>` : ''}
                    <div class="ss-meta">
                        <span class="ss-dot ${esc(ev.status)}"></span>
                        <span>${statusText(ev.status)}</span>
                        <span>· ${d.range}</span>
                        <span>· ${esc(remTxt)}</span>
                        ${ev.charName ? `<span>· ${esc(ev.charName)}</span>` : ''}
                    </div>
                </div>
                <div class="ss-actions">
                    <button type="button" class="ss-btn" data-op="resync-event">${ev.status === 'pending' ? '补写' : '重设'}</button>
                    <button type="button" class="ss-btn danger" data-op="del-event">删</button>
                </div>
            </div>`;
        }).join('')}</div>`;
    }

    function renderChars(panel) {
        const chars = Array.isArray(window.db?.characters) ? window.db.characters : [];
        if (!chars.length) {
            panel.innerHTML = `<div class="ss-empty">还没有角色</div>`;
            return;
        }
        const onCount = chars.filter(c => state.enabledChars[String(c.id)] === true).length;
        panel.innerHTML = `
            <div class="ss-char-bulk">
                <span style="font-size:11.5px;color:#6b7280;">已授权 ${onCount} / ${chars.length} 位角色</span>
                <div style="display:flex;gap:5px;">
                    <button type="button" class="ss-btn" data-op="chars-all-on">全部开启</button>
                    <button type="button" class="ss-btn" data-op="chars-all-off">全部关闭</button>
                </div>
            </div>
            <div class="ss-list">${chars.map(c => {
                const cid = String(c.id);
                const name = c.remarkName || c.name || c.realName || cid;
                const on = state.enabledChars[cid] === true;
                const avatar = c.avatar || '';
                return `
                <div class="ss-char-row" data-cid="${esc(cid)}">
                    <div class="ss-char-info">
                        ${avatar ? `<img class="ss-avatar" src="${esc(avatar)}" alt="">` : `<div class="ss-avatar"></div>`}
                        <span class="ss-title" style="font-weight:500;">${esc(name)}</span>
                    </div>
                    <label class="kkt-switch ss-switch-sm">
                        <input type="checkbox" class="ss-char-toggle" data-cid="${esc(cid)}" ${on ? 'checked' : ''}>
                        <span class="kkt-slider"></span>
                    </label>
                </div>`;
            }).join('')}</div>
        `;
    }

    function renderScreen() {
        ensureScreenDom();
        const masterSw = document.getElementById('ss-master-switch');
        if (masterSw) masterSw.checked = state.masterEnabled === true;
        const masterTxt = document.getElementById('ss-master-text');
        if (masterTxt) masterTxt.textContent = state.masterEnabled ? '已开' : '已关';

        const chars = Array.isArray(window.db?.characters) ? window.db.characters : [];
        const onCount = chars.filter(c => state.enabledChars[String(c.id)] === true).length;
        const cA = document.getElementById('ss-cnt-alarms');
        const cE = document.getElementById('ss-cnt-events');
        const cC = document.getElementById('ss-cnt-chars');
        if (cA) cA.textContent = String(state.alarms.length);
        if (cE) cE.textContent = String(state.events.length);
        if (cC) cC.textContent = `${onCount}/${chars.length}`;

        document.querySelectorAll('#ss-tabs .ss-tab').forEach(el => {
            el.classList.toggle('active', el.dataset.tab === activeTab);
        });

        renderUtilityBar();

        const panel = document.getElementById('ss-panel');
        if (!panel) return;
        if (activeTab === 'alarms') renderAlarms(panel);
        else if (activeTab === 'events') renderEvents(panel);
        else renderChars(panel);

        panel.onclick = handlePanelClick;
        panel.onchange = handlePanelChange;
    }

    async function handlePanelClick(e) {
        const opBtn = e.target.closest('[data-op]');
        if (!opBtn) {
            const editRow = e.target.closest('[data-row-edit]');
            if (editRow && !e.target.closest('.ss-actions')) {
                const kind = editRow.dataset.rowEdit;
                const rid = editRow.dataset.id;
                const rec = kind === 'alarm'
                    ? state.alarms.find(a => a.id === rid)
                    : state.events.find(ev => ev.id === rid);
                if (rec) openEditorModal(kind, rec);
                return;
            }
            const charRow = e.target.closest('.ss-char-row');
            if (charRow && !e.target.closest('.kkt-switch')) {
                const sw = charRow.querySelector('.ss-char-toggle');
                if (sw) { sw.checked = !sw.checked; sw.dispatchEvent(new Event('change', { bubbles: true })); }
            }
            return;
        }
        const op = opBtn.dataset.op;
        const row = opBtn.closest('[data-id]');
        const id = row?.dataset.id;

        if (op === 'chars-all-on') {
            const chars = Array.isArray(window.db?.characters) ? window.db.characters : [];
            chars.forEach(c => { state.enabledChars[String(c.id)] = true; });
            state.masterEnabled = true;
            await saveState();
            syncCharSettingCard();
            renderScreen();
            return;
        }
        if (op === 'chars-all-off') {
            state.enabledChars = Object.create(null);
            await saveState();
            syncCharSettingCard();
            renderScreen();
            return;
        }
        if (op === 'edit-alarm') {
            const rec = state.alarms.find(a => a.id === id);
            if (rec) openEditorModal('alarm', rec);
            return;
        }
        if (op === 'resync-alarm') {
            const rec = state.alarms.find(a => a.id === id);
            if (!rec) return;
            const res = applyAlarmToAndroid(rec, true);
            await saveState();
            callShowToast(res.ok ? '已重新写入小米时钟' : (rec.error || '未能写入'));
            renderScreen();
            return;
        }
        if (op === 'del-alarm') {
            state.alarms = state.alarms.filter(a => a.id !== id);
            await saveState();
            renderScreen();
            return;
        }
        if (op === 'edit-event') {
            const rec = state.events.find(ev => ev.id === id);
            if (rec) openEditorModal('event', rec);
            return;
        }
        if (op === 'resync-event') {
            const rec = state.events.find(ev => ev.id === id);
            if (!rec) return;
            if (isAndroid() && !hasCalendarPerm()) {
                window.MouxiAndroid.openCalendarInsert(
                    String(rec.startAt), String(rec.endAt), rec.title || '新日程', rec.note || '', Boolean(rec.allDay)
                );
                return;
            }
            const res = applyEventToAndroid(rec);
            await saveState();
            callShowToast(res.ok ? '已重新写入小米日历' : (rec.error || '未能写入'));
            renderScreen();
            return;
        }
        if (op === 'del-event') {
            const rec = state.events.find(ev => ev.id === id);
            if (rec?.eventId && isAndroid()) {
                const result = parseBridgeJson(window.MouxiAndroid.deleteCalendarEvent(String(rec.eventId)));
                if (!result.ok) {
                    callShowToast(result.needsPermission ? '请先授权日历再删除' : '系统日历未能删除该日程');
                    return;
                }
            }
            state.events = state.events.filter(ev => ev.id !== id);
            await saveState();
            renderScreen();
        }
    }

    async function handlePanelChange(e) {
        const sw = e.target.closest('.ss-char-toggle');
        if (!sw) return;
        const cid = sw.dataset.cid;
        if (!cid) return;
        if (sw.checked) {
            state.enabledChars[cid] = true;
            if (!state.masterEnabled) state.masterEnabled = true;
        } else {
            delete state.enabledChars[cid];
        }
        await saveState();
        syncCharSettingCard();
        renderScreen();
    }

    function toDatetimeLocal(ms) {
        const d = new Date(ms || Date.now());
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }

    function openEditorModal(kind, rec) {
        const bg = document.getElementById('ss-editor-modal');
        const box = document.getElementById('ss-editor-box');
        if (!bg || !box) return;

        if (kind === 'alarm') {
            const timeVal = rec ? `${pad2(rec.hour)}:${pad2(rec.minute)}` : '08:00';
            const selectedDays = new Set(Array.isArray(rec?.days) ? rec.days : []);
            modalRingtone = {
                uri: rec ? (rec.ringtoneUri || '') : (state.defaultRingtoneUri || ''),
                title: rec ? (rec.ringtoneTitle || '系统默认') : (state.defaultRingtoneTitle || '系统默认')
            };
            box.innerHTML = `
                <h4>${rec ? '编辑闹钟' : '新建闹钟'}</h4>
                <div class="ss-field">
                    <label>时间</label>
                    <input type="time" id="ss-ed-time" value="${timeVal}">
                </div>
                <div class="ss-field">
                    <label>备注</label>
                    <input type="text" id="ss-ed-note" maxlength="60" placeholder="例如：起床、吃药、开会" value="${esc(rec?.note || '')}">
                </div>
                <div class="ss-field">
                    <label>重复（不选为单次）</label>
                    <div class="ss-days" id="ss-ed-days">
                        ${[1, 2, 3, 4, 5, 6, 7].map(d => `<button type="button" class="ss-day-chip ${selectedDays.has(d) ? 'on' : ''}" data-day="${d}">${WEEK_LABELS[d]}</button>`).join('')}
                    </div>
                </div>
                <div class="ss-field">
                    <label>铃声</label>
                    <div style="display:flex;align-items:center;gap:6px;">
                        <span id="ss-ed-rt-label" style="font-size:12.5px;color:#374151;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(modalRingtone.title)}</span>
                        <button type="button" class="ss-btn" id="ss-ed-rt-pick">选铃声</button>
                        <button type="button" class="ss-btn" id="ss-ed-rt-silent">静音</button>
                        <button type="button" class="ss-btn" id="ss-ed-rt-def">默认</button>
                    </div>
                </div>
                <div class="ss-modal-foot">
                    <button type="button" class="ss-btn" id="ss-ed-cancel">取消</button>
                    <button type="button" class="ss-pill is-accent" id="ss-ed-save">保存并写入</button>
                </div>
            `;
            box.querySelector('#ss-ed-days').addEventListener('click', (ev) => {
                const c = ev.target.closest('[data-day]');
                if (c) c.classList.toggle('on');
            });
            box.querySelector('#ss-ed-rt-pick').onclick = () => {
                if (isAndroid()) {
                    ringtonePickTarget = 'modal';
                    window.MouxiAndroid.pickAlarmRingtone(modalRingtone.uri || '');
                } else {
                    callShowToast('Android 客户端支持选择系统铃声');
                }
            };
            box.querySelector('#ss-ed-rt-silent').onclick = () => {
                modalRingtone = { uri: 'silent', title: '静音' };
                box.querySelector('#ss-ed-rt-label').textContent = '静音';
            };
            box.querySelector('#ss-ed-rt-def').onclick = () => {
                modalRingtone = { uri: '', title: '系统默认' };
                box.querySelector('#ss-ed-rt-label').textContent = '系统默认';
            };
            box.querySelector('#ss-ed-cancel').onclick = closeEditorModal;
            box.querySelector('#ss-ed-save').onclick = async () => {
                const tVal = box.querySelector('#ss-ed-time').value || '08:00';
                const [h, m] = tVal.split(':').map(Number);
                const days = Array.from(box.querySelectorAll('#ss-ed-days .ss-day-chip.on')).map(el => Number(el.dataset.day)).sort((a, b) => a - b);
                const note = box.querySelector('#ss-ed-note').value.trim().slice(0, 60);
                const target = rec || { id: uid('alm'), chatId: '', charName: '手动', createdAt: Date.now(), syncedAt: 0 };
                target.hour = h;
                target.minute = m;
                target.note = note;
                target.days = days;
                target.ringtoneUri = modalRingtone.uri;
                target.ringtoneTitle = modalRingtone.title;
                const res = applyAlarmToAndroid(target, true);
                if (!rec) state.alarms.unshift(target);
                await saveState();
                closeEditorModal();
                renderScreen();
                callShowToast(res.ok ? `已写入闹钟 ${pad2(h)}:${pad2(m)}` : '已保存记录');
            };
        } else {
            const startDefault = rec ? rec.startAt : (Date.now() + 3600000);
            const endDefault = rec ? rec.endAt : (startDefault + 3600000);
            const remVal = rec && Number.isFinite(Number(rec.reminderMinutes)) ? Number(rec.reminderMinutes) : state.defaultReminderMinutes;
            box.innerHTML = `
                <h4>${rec ? '编辑日程' : '新建日程'}</h4>
                <div class="ss-field">
                    <label>标题</label>
                    <input type="text" id="ss-ed-title" maxlength="80" placeholder="日程标题" value="${esc(rec?.title || '')}">
                </div>
                <div class="ss-field">
                    <label>开始时间</label>
                    <input type="datetime-local" id="ss-ed-start" value="${toDatetimeLocal(startDefault)}">
                </div>
                <div class="ss-field">
                    <label>结束时间</label>
                    <input type="datetime-local" id="ss-ed-end" value="${toDatetimeLocal(endDefault)}">
                </div>
                <div class="ss-field">
                    <label>备注</label>
                    <textarea id="ss-ed-evnote" rows="2" maxlength="300" placeholder="地点、补充说明等">${esc(rec?.note || '')}</textarea>
                </div>
                <div class="ss-field">
                    <label>提前提醒</label>
                    <select id="ss-ed-rem">
                        <option value="-1" ${remVal < 0 ? 'selected' : ''}>不提醒</option>
                        <option value="0" ${remVal === 0 ? 'selected' : ''}>准时</option>
                        <option value="5" ${remVal === 5 ? 'selected' : ''}>提前 5 分钟</option>
                        <option value="15" ${remVal === 15 ? 'selected' : ''}>提前 15 分钟</option>
                        <option value="30" ${remVal === 30 ? 'selected' : ''}>提前 30 分钟</option>
                        <option value="60" ${remVal === 60 ? 'selected' : ''}>提前 1 小时</option>
                    </select>
                </div>
                <div class="ss-modal-foot">
                    <button type="button" class="ss-btn" id="ss-ed-cancel">取消</button>
                    <button type="button" class="ss-pill is-accent" id="ss-ed-save">保存并写入</button>
                </div>
            `;
            box.querySelector('#ss-ed-cancel').onclick = closeEditorModal;
            box.querySelector('#ss-ed-save').onclick = async () => {
                const title = box.querySelector('#ss-ed-title').value.trim().slice(0, 80) || '新日程';
                const startMs = new Date(box.querySelector('#ss-ed-start').value).getTime();
                let endMs = new Date(box.querySelector('#ss-ed-end').value).getTime();
                if (!Number.isFinite(startMs)) { callShowToast('请选择有效开始时间'); return; }
                if (!Number.isFinite(endMs) || endMs <= startMs) endMs = startMs + 3600000;
                const note = box.querySelector('#ss-ed-evnote').value.trim().slice(0, 300);
                const reminderMinutes = Number(box.querySelector('#ss-ed-rem').value);
                const target = rec || { id: uid('evt'), chatId: '', charName: '手动', allDay: false, eventId: '', createdAt: Date.now(), syncedAt: 0 };
                target.title = title;
                target.startAt = startMs;
                target.endAt = endMs;
                target.note = note;
                target.reminderMinutes = reminderMinutes;
                const res = applyEventToAndroid(target);
                if (!rec) state.events.unshift(target);
                await saveState();
                closeEditorModal();
                renderScreen();
                callShowToast(res.ok ? `已写入日历「${title}」` : (res.needsPermission ? '已保存，请先授权日历' : '已保存记录'));
            };
        }

        bg.classList.add('open');
    }

    function closeEditorModal() {
        document.getElementById('ss-editor-modal')?.classList.remove('open');
    }

    function renderScreenIfVisible() {
        const sc = document.getElementById('system-schedule-screen');
        if (sc && sc.classList.contains('active')) renderScreen();
    }

    let lastReturnScreen = 'more-screen';
    async function openScreen(fromScreen) {
        if (typeof fromScreen === 'string' && fromScreen) lastReturnScreen = fromScreen;
        else {
            const active = document.querySelector('.screen.active');
            if (active?.id && active.id !== 'system-schedule-screen') lastReturnScreen = active.id;
            else lastReturnScreen = 'more-screen';
        }
        if (!stateLoaded) await loadState();
        const sc = ensureScreenDom();
        const backBtn = sc.querySelector('.back-btn');
        if (backBtn) backBtn.dataset.target = lastReturnScreen;
        renderScreen();
        callSwitchScreen('system-schedule-screen');
    }

    async function onCalendarPermissionResult(granted) {
        if (granted) {
            callShowToast('日历权限已开启');
            await flushPending(false);
        } else {
            callShowToast('未授予日历权限，可在系统设置中开启');
        }
        renderScreenIfVisible();
    }

    async function onAlarmRingtonePicked(jsonStr) {
        const res = parseBridgeJson(jsonStr);
        if (!res.ok) return;
        const uri = typeof res.uri === 'string' ? res.uri : '';
        const title = typeof res.title === 'string' && res.title.trim() ? res.title.trim() : '自定义铃声';
        if (ringtonePickTarget === 'modal') {
            modalRingtone = { uri, title };
            const lbl = document.getElementById('ss-ed-rt-label');
            if (lbl) lbl.textContent = title;
        } else {
            state.defaultRingtoneUri = uri;
            state.defaultRingtoneTitle = title;
            await saveState();
            renderScreenIfVisible();
            callShowToast(`默认铃声已设为：${title}`);
        }
        ringtonePickTarget = null;
    }

    function initPlugin() {
        readLocalCache();
        const tryHook = () => {
            hookBuildLivelyPostscript();
            hookHandleAiReplyContent();
            hookChatSettingsUi();
        };
        tryHook();
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => {
                tryHook();
                loadState().then(() => flushPending(false)).catch(() => {});
            });
        } else {
            loadState().then(() => flushPending(false)).catch(() => {});
        }
        setTimeout(tryHook, 500);
        setTimeout(tryHook, 1800);
    }

    window.SystemSchedulePlugin = {
        openScreen,
        flushPending,
        onCalendarPermissionResult,
        onAlarmRingtonePicked,
        extractDirectives,
        parseAlarmTag,
        parseCalendarTag,
        parseRepeatDays,
        getState: () => state,
        loadState,
        saveState,
        isEnabledForChat
    };

    initPlugin();
})();
