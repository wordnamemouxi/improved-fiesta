const callContinuity = (() => {
    const active = new Map();
    const generations = new Map();
    const leaseMs = 120000;
    const key = (chat, type) => type + ':' + chat.id;
    const callLabel = type => type === 'video' ? '视频' : '语音';
    const current = (chat, type) => active.get(key(chat, type));
    const table = () => dexieDB.callStates;

    const dateLabel = time => new Date(time).toLocaleString('zh-CN', { hour12: false });
    function transcript(rows, limit = 8) {
        return rows.filter(row => ['voice', 'visual'].includes(row.type) && typeof row.content === 'string')
            .slice(-limit).map(row => {
                const speaker = row.role === 'ai' ? '角色' : '用户';
                return speaker + '：' + row.content.replace(/[\[\]\r\n]/g, ' ').slice(0, 220);
            }).join(' / ');
    }

    function writeRecord(data, event) {
        data.history ||= [];
        data.callHistory ||= [];
        const { id, record, message } = event;
        const historyIndex = data.history.findIndex(item => item.callRecordId === id);
        if (historyIndex < 0) data.history.push(message);
        else data.history[historyIndex] = { ...data.history[historyIndex], ...message };

        const recordIndex = data.callHistory.findIndex(item => item.id === id);
        if (recordIndex < 0) data.callHistory.push(record);
        else data.callHistory[recordIndex] = record;
    }

    function source(chat, archiveId) {
        return chat.activeArchiveId === archiveId
            ? chat : chat.archives?.find(item => item.id === archiveId)?.data;
    }

    function update(session, status, rows = []) {
        const { chat, chatType, archiveId, id, type, direction, startedAt, connectedAt } = session;
        const at = Date.now();
        const ended = status === 'ended';
        generations.set(key(chat, chatType), (generations.get(key(chat, chatType)) || 0) + 1);
        const duration = ended ? Math.max(0, Math.floor((at - connectedAt) / 1000)) : 0;
        const label = { connected: '已接通', ended: '已接通，现已结束', missed: '未接', rejected: '已拒接', cancelled: '已取消，未接通' }[status];
        const report = ended ? transcript(rows) : '';
        const cleanReport = report.replace(/[\[\]\r\n]/g, ' ').slice(0, 1400);
        const content = `[${callLabel(type)}通话记录：${dateLabel(connectedAt || startedAt)}；${duration}秒；${label}${cleanReport ? '。' + cleanReport : ''}]`;
        const event = {
            id,
            record: { id, startTime: connectedAt || startedAt, duration, type, status, direction, context: rows.slice(), summary: '' },
            message: { id: 'msg_call_' + id, role: 'system', callRecordId: id, callStatus: status, content, timestamp: at }
        };
        const local = source(chat, archiveId);
        if (local) writeRecord(local, event);
        if (local === chat && session.direction && session.connectedAt && ended) moveDueSchedule(chat, at, startedAt);
        const chats = chatType === 'private' ? dexieDB.characters : dexieDB.groups;
        return dexieDB.transaction('rw', table(), chats, async () => {
            const saved = await chats.get(chat.id);
            const target = saved && source(saved, archiveId);
            if (!target) return;
            writeRecord(target, event);
            if (target === saved && session.connectedAt && ended) moveDueSchedule(saved, at, startedAt);
            if (target === saved) {
                const archive = saved.archives?.find(item => item.id === archiveId);
                if (archive?.data) writeRecord(archive.data, event);
            }
            // Persist only the call's changes so a worker cannot overwrite another chat.
            await chats.put(saved);
            await table().put({ id: key(chat, chatType), callId: id, status, archiveId, at });
        });
    }

    function begin(chat, chatType, type, direction, incoming) {
        const session = {
            chat, chatType, archiveId: chat.activeArchiveId, type, direction,
            id: incoming?.id || crypto.randomUUID(), startedAt: incoming?.startedAt || Date.now(),
            connectedAt: 0, status: 'connecting'
        };
        if (incoming) session.archiveId = incoming.archiveId;
        active.set(key(chat, chatType), session);
        return session;
    }

    function connect(session) {
        session.connectedAt = Date.now();
        session.status = 'connected';
        session.saved = update(session, 'connected');
        session.heartbeat = setInterval(() => {
            table().update(key(session.chat, session.chatType), { at: Date.now() }).catch(console.warn);
        }, 30000);
        return session.saved;
    }

    function moveDueSchedule(chat, endedAt, startedAt) {
        const schedule = chat.autoReply;
        if (!schedule?.smartEnabled || !schedule.nextPingAt || schedule.nextPingAt > endedAt
            || schedule.nextPingSetAt > startedAt) return;
        schedule.nextPingAt = endedAt + 2 * 60000;
        schedule.nextPingReason = '';
    }

    function finish(session, rows) {
        if (!session) return Promise.resolve();
        const keyName = key(session.chat, session.chatType);
        clearInterval(session.heartbeat);
        session.status = session.connectedAt ? 'ended' : 'cancelled';
        const ended = update(session, session.status, rows);
        return ended.finally(() => {
            if (active.get(keyName) === session) active.delete(keyName);
        });
    }

    async function summarize(session, summary) {
        const chats = session.chatType === 'private' ? dexieDB.characters : dexieDB.groups;
        const {chat, archiveId, id} = session;
        const apply = data => {
            const record = data?.callHistory?.find(item => item.id === id && item.status === 'ended');
            const message = data?.history?.find(item => item.callRecordId === id);
            if (!record || !message) return false;
            record.summary = summary;
            const clean = summary.replace(/[\[\]\r\n]/g, ' ').slice(0, 1400);
            const parts = message.content.split('；');
            message.content = parts.slice(0, 2).join('；') + '；已接通，现已结束。' + clean + ']';
            return true;
        };
        apply(source(chat, archiveId));
        await dexieDB.transaction('rw', chats, async () => {
            const saved = await chats.get(chat.id);
            if (!saved || !apply(source(saved, archiveId))) return;
            if (saved.activeArchiveId === archiveId) apply(saved.archives?.find(item => item.id === archiveId)?.data);
            await chats.put(saved);
        });
    }

    const pending = (chat, type, callType) => ({
        chat, chatType: type, archiveId: chat.activeArchiveId, type: callType,
        direction: 'incoming', id: crypto.randomUUID(), startedAt: Date.now()
    });
    function busy(chat, type) {
        const incoming = window.VideoCallModule?.state?.incomingCall;
        return !!current(chat, type) || (incoming?.chat.id === chat.id && incoming.chatType === type);
    }

    async function snapshot(chat, type) {
        const revision = await table().get(key(chat, type));
        return revision && { ...revision, active: revision.status === 'connected' && Date.now() - revision.at < leaseMs };
    }

    async function guard(chat, type) {
        if (busy(chat, type)) return null;
        const before = await snapshot(chat, type);
        if (busy(chat, type) || before?.active) return null;
        const generation = generations.get(key(chat, type));
        const archiveId = chat.activeArchiveId;
        const valid = async () => {
            if (!valid.local()) return false;
            const after = await snapshot(chat, type);
            return valid.local() && !after?.active && before?.callId === after?.callId && before?.status === after?.status;
        };
        valid.local = () => !busy(chat, type) && chat.activeArchiveId === archiveId
            && generations.get(key(chat, type)) === generation;
        return valid;
    }

    function recent(chat) {
        return filterHistoryForAI(chat, (chat.history || []).slice(-Math.max(20, chat.maxMemory || 20) * 2)).filter(row => !row.isWithdrawn && !row.isThinking && !row.isStatusUpdate)
            .slice(-(chat.maxMemory || 20));
    }

    function recallInput(history, rows) {
        const spoken = rows.filter(row => ['voice', 'visual'].includes(row.type) && typeof row.content === 'string')
            .map(row => ({ role: row.role === 'ai' ? 'assistant' : 'user', content: row.content }));
        const previous = history.filter(row => ['user', 'assistant'].includes(row.role));
        // The memory engine treats text after the last assistant turn as the active query.
        if (!spoken.some(row => row.role === 'user')) {
            return [...previous, ...previous.filter(row => row.role === 'user').slice(-2), ...spoken];
        }
        return [...previous, ...spoken];
    }

    return { begin, connect, finish, summarize, pending, update, guard, busy, snapshot, recent, recallInput };
})();
