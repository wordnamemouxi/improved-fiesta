/**
 * Voice Input Plugin (plugins/voice-input.js)
 * 功能：仿微信/QQ 真实长按语音输入（按住说话、松开发送、上滑取消）
 * 1. 支持两种模式：
 *    - 浏览器内置语音识别（免额外 API、零费用，支持实时字幕预览）
 *    - Whisper / 兼容 /v1/audio/transcriptions 接口（真实录音上传，准确率最高、支持方言与中英混说）
 * 2. 长按聊天室底部麦克风（含仿QQ底栏话筒图标）弹出真实语音录制浮层：
 *    - 按住说话：动态声波 + 实时计时
 *    - 上滑取消：切为红色取消状态，松手不发送
 *    - 松开发送：自动转文字并以原生语音条形式发出，同时本地缓存原声可回听
 * 3. 在「API 设置」页提供语音识别模式与 Whisper API 配置（全宽竖排适配手机端）。
 */
(() => {
    if (window.__uwuVoiceInputLoaded) return;
    window.__uwuVoiceInputLoaded = true;

    const CFG_KEY = 'uwu_voice_input_config';
    let recordingSession = null;
    let holdActive = false;
    let holdCancelled = false;
    let holdStartY = 0;
    let holdStartTime = 0;
    let holdTimerId = null;
    let usingTouch = false;
    let playingRecording = null;
    let playbackRequest = 0;
    const activeTranscriptions = new Set();

    function loadConfig() {
        try {
            const raw = localStorage.getItem(CFG_KEY);
            return raw ? JSON.parse(raw) : { mode: 'browser', lang: 'zh-CN', autoSend: false };
        } catch (e) {
            return { mode: 'browser', lang: 'zh-CN', autoSend: false };
        }
    }

    function saveConfig(patch) {
        const next = { ...loadConfig(), ...patch };
        try { localStorage.setItem(CFG_KEY, JSON.stringify(next)); } catch (e) {}
        return next;
    }

    function updateMicBtnState(active, busy = false) {
        const btn = document.getElementById('uwu-mic-input-btn');
        if (!btn) return;
        btn.classList.toggle('uwu-mic-recording', Boolean(active));
        btn.classList.toggle('recording', Boolean(active));
        btn.classList.toggle('uwu-mic-busy', Boolean(busy));
        btn.title = active ? '松开发送，上滑取消' : (busy ? '正在识别语音…' : '按住说话');
    }

    // 仿微信/QQ 长按录音全屏浮层
    function ensureHoldOverlay() {
        let ov = document.getElementById('uwu-voice-hold-overlay');
        if (ov) return ov;
        if (!document.getElementById('uwu-voice-hold-style')) {
            const st = document.createElement('style');
            st.id = 'uwu-voice-hold-style';
            st.textContent = `
                #uwu-mic-input-btn {
                    touch-action: none;
                    user-select: none;
                    -webkit-user-select: none;
                    -webkit-touch-callout: none;
                }
                #uwu-voice-hold-overlay {
                    position: fixed;
                    inset: 0;
                    z-index: 99999;
                    display: none;
                    flex-direction: column;
                    justify-content: flex-end;
                    align-items: center;
                    background: rgba(0, 0, 0, 0.48);
                    backdrop-filter: blur(4px);
                    -webkit-backdrop-filter: blur(4px);
                    user-select: none;
                    -webkit-user-select: none;
                    pointer-events: none;
                    opacity: 0;
                    transition: opacity 0.16s ease;
                }
                #uwu-voice-hold-overlay.visible {
                    display: flex;
                    opacity: 1;
                }
                .uwu-vh-card {
                    width: min(260px, 76vw);
                    margin-bottom: 42px;
                    padding: 20px 18px 16px;
                    border-radius: 20px;
                    background: #95ec69;
                    color: #1a2e12;
                    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
                    display: flex;
                    flex-direction: column;
                    align-items: center;
                    gap: 10px;
                    transition: background 0.18s ease, color 0.18s ease, transform 0.18s ease;
                }
                #uwu-voice-hold-overlay.cancel-mode .uwu-vh-card {
                    background: #fa5151;
                    color: #ffffff;
                    transform: scale(0.96);
                }
                .uwu-vh-waves {
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    gap: 5px;
                    height: 36px;
                }
                .uwu-vh-bar {
                    width: 4px;
                    height: 10px;
                    border-radius: 4px;
                    background: currentColor;
                    opacity: 0.85;
                    animation: uwuVhPulse 0.75s ease-in-out infinite;
                }
                .uwu-vh-bar:nth-child(2) { animation-delay: 0.1s; }
                .uwu-vh-bar:nth-child(3) { animation-delay: 0.2s; }
                .uwu-vh-bar:nth-child(4) { animation-delay: 0.3s; }
                .uwu-vh-bar:nth-child(5) { animation-delay: 0.15s; }
                .uwu-vh-bar:nth-child(6) { animation-delay: 0.25s; }
                .uwu-vh-bar:nth-child(7) { animation-delay: 0.05s; }
                .uwu-vh-bar:nth-child(8) { animation-delay: 0.35s; }
                .uwu-vh-bar:nth-child(9) { animation-delay: 0.12s; }
                @keyframes uwuVhPulse {
                    0%, 100% { height: 8px; opacity: 0.55; }
                    50% { height: 30px; opacity: 1; }
                }
                #uwu-voice-hold-overlay.cancel-mode .uwu-vh-bar {
                    animation-play-state: paused;
                    height: 8px;
                }
                .uwu-vh-timer {
                    font-size: 15px;
                    font-weight: 600;
                    font-variant-numeric: tabular-nums;
                    letter-spacing: 0.5px;
                }
                .uwu-vh-preview {
                    font-size: 13px;
                    line-height: 1.4;
                    max-height: 54px;
                    overflow: hidden;
                    text-align: center;
                    opacity: 0.9;
                    word-break: break-all;
                }
                .uwu-vh-cancel-zone {
                    display: flex;
                    flex-direction: column;
                    align-items: center;
                    gap: 8px;
                    margin-bottom: 22px;
                }
                .uwu-vh-cancel-circle {
                    width: 56px;
                    height: 56px;
                    border-radius: 50%;
                    background: rgba(255, 255, 255, 0.22);
                    color: rgba(255, 255, 255, 0.85);
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    font-size: 22px;
                    font-weight: 600;
                    transition: transform 0.16s ease, background 0.16s ease, color 0.16s ease;
                }
                #uwu-voice-hold-overlay.cancel-mode .uwu-vh-cancel-circle {
                    background: #ffffff;
                    color: #fa5151;
                    transform: scale(1.18);
                }
                .uwu-vh-hint {
                    font-size: 13px;
                    color: rgba(255, 255, 255, 0.92);
                    letter-spacing: 0.3px;
                }
                .uwu-vh-arc {
                    width: 120%;
                    height: 112px;
                    border-radius: 50% 50% 0 0 / 48px 48px 0 0;
                    background: linear-gradient(180deg, rgba(245, 245, 245, 0.96) 0%, rgba(232, 232, 232, 0.98) 100%);
                    color: #333;
                    display: flex;
                    flex-direction: column;
                    align-items: center;
                    justify-content: center;
                    gap: 6px;
                    box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.2);
                    transition: background 0.16s ease, color 0.16s ease;
                }
                #uwu-voice-hold-overlay.cancel-mode .uwu-vh-arc {
                    background: rgba(56, 56, 56, 0.92);
                    color: rgba(255, 255, 255, 0.65);
                }
                .uwu-vh-arc-label {
                    font-size: 14px;
                    font-weight: 600;
                }
            `;
            document.head.appendChild(st);
        }
        ov = document.createElement('div');
        ov.id = 'uwu-voice-hold-overlay';
        ov.innerHTML = `
            <div class="uwu-vh-card">
                <div class="uwu-vh-waves">
                    <span class="uwu-vh-bar"></span><span class="uwu-vh-bar"></span><span class="uwu-vh-bar"></span>
                    <span class="uwu-vh-bar"></span><span class="uwu-vh-bar"></span><span class="uwu-vh-bar"></span>
                    <span class="uwu-vh-bar"></span><span class="uwu-vh-bar"></span><span class="uwu-vh-bar"></span>
                </div>
                <div class="uwu-vh-timer" id="uwu-vh-timer">00:00</div>
                <div class="uwu-vh-preview" id="uwu-vh-preview"></div>
            </div>
            <div class="uwu-vh-cancel-zone">
                <div class="uwu-vh-cancel-circle">✕</div>
                <div class="uwu-vh-hint" id="uwu-vh-hint">上滑取消</div>
            </div>
            <div class="uwu-vh-arc">
                <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>
                <span class="uwu-vh-arc-label" id="uwu-vh-arc-label">松开 发送</span>
            </div>
        `;
        document.body.appendChild(ov);
        return ov;
    }

    function showHoldOverlay() {
        const ov = ensureHoldOverlay();
        ov.classList.remove('cancel-mode');
        ov.classList.add('visible');
        const timerEl = document.getElementById('uwu-vh-timer');
        const previewEl = document.getElementById('uwu-vh-preview');
        const hintEl = document.getElementById('uwu-vh-hint');
        const arcLabelEl = document.getElementById('uwu-vh-arc-label');
        if (timerEl) timerEl.textContent = '00:00';
        if (previewEl) previewEl.textContent = '';
        if (hintEl) hintEl.textContent = '上滑取消';
        if (arcLabelEl) arcLabelEl.textContent = '松开 发送';
        if (holdTimerId) clearInterval(holdTimerId);
        holdTimerId = setInterval(() => {
            const sec = Math.max(0, Math.floor((Date.now() - holdStartTime) / 1000));
            const mm = String(Math.floor(sec / 60)).padStart(2, '0');
            const ss = String(sec % 60).padStart(2, '0');
            const t = document.getElementById('uwu-vh-timer');
            if (t) t.textContent = `${mm}:${ss}`;
        }, 250);
    }

    function setHoldOverlayCancelState(isCancel) {
        const ov = document.getElementById('uwu-voice-hold-overlay');
        if (!ov) return;
        ov.classList.toggle('cancel-mode', Boolean(isCancel));
        const hintEl = document.getElementById('uwu-vh-hint');
        const arcLabelEl = document.getElementById('uwu-vh-arc-label');
        if (hintEl) hintEl.textContent = isCancel ? '松开手指，取消发送' : '上滑取消';
        if (arcLabelEl) arcLabelEl.textContent = isCancel ? '取消发送' : '松开 发送';
    }

    function hideHoldOverlay() {
        if (holdTimerId) {
            clearInterval(holdTimerId);
            holdTimerId = null;
        }
        const ov = document.getElementById('uwu-voice-hold-overlay');
        if (ov) {
            ov.classList.remove('visible', 'cancel-mode');
        }
    }

    function voiceRecordings() {
        return dexieDB.voiceRecordings;
    }

    function getVoiceTarget() {
        if (typeof currentChatId === 'undefined' || !currentChatId
            || typeof currentChatType === 'undefined' || !['private', 'group'].includes(currentChatType)) return null;
        const target = { id: currentChatId, type: currentChatType };
        const chat = findVoiceChat(target);
        if (!chat) return null;
        if (typeof ensureChatArchives === 'function') ensureChatArchives(chat);
        return { ...target, archiveId: chat.activeArchiveId };
    }

    function findVoiceChat(target) {
        const chats = target.type === 'group' ? window.db?.groups : window.db?.characters;
        return chats?.find(chat => chat.id === target.id);
    }

    function voiceArchive(chat, target) {
        if (!chat || !target.archiveId) return null;
        return chat.activeArchiveId === target.archiveId
            ? chat : chat.archives?.find(archive => archive.id === target.archiveId)?.data;
    }

    function isVoiceTargetOpen(target) {
        const opened = getVoiceTarget();
        return opened?.id === target.id && opened?.archiveId === target.archiveId && currentChatType === target.type
            && document.getElementById('chat-room-screen')?.classList.contains('active');
    }

    function fillVoiceDraft(text, focus = false) {
        const input = document.getElementById('message-input');
        if (!input || input.value.trim()) return false;
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        if (focus) input.focus();
        return true;
    }

    async function fillOrSendText(text, audio, target = getVoiceTarget(), cfg = loadConfig(), prosody = null, recordingId = null) {
        const clean = (text || '').trim();
        if (!clean || !target) return;
        const chat = findVoiceChat(target);
        if(target.type==='private'&&window.__mouxiFriendVerify?.interceptSend(chat))return false;
        if (!voiceArchive(chat, target)) throw new Error('原录音存档不存在，无法写入');

        if (cfg.sendAsText) {
            if (isVoiceTargetOpen(target) && fillVoiceDraft(clean, true)) return true;
            const archive = voiceArchive(chat, target);
            archive.voiceInputDraft = [archive.voiceInputDraft, clean].filter(Boolean).join('\n');
            await window.saveSingleChatFast(chat, target.type);
            return true;
        }

        const myName = target.type === 'group' ? (chat.me?.nickname || '我') : (chat.myName || '我');
        const content = `[${myName}的语音：${clean}]`;
        const id = recordingId || `msg_uvoice_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        if (voiceArchive(chat,target)?.history?.some(item=>item.id===id)) return true;
        const message = { id, role: 'user', content, parts: [{ type: 'text', text: content }], timestamp: Date.now() };
        if (prosody) message.voiceProsody = prosody;
        if (target.type === 'group') message.senderId = 'user_me';
        if (audio?.size) {
            try {
                if (!recordingId) await voiceRecordings().put({ id, audio });
                message.hasVoiceRecording = true;
            } catch (error) {
                console.warn('[VoiceInput] Recording save failed:', error);
                window.showToast?.('录音保存失败，仍会保留转写文字');
            }
        }

        const archive = findVoiceChat(target) === chat && voiceArchive(chat, target);
        if (!archive) {
            throw new Error('原录音存档已不存在，录音未写入其他会话');
        }
        archive.history ||= [];
        archive.history.push(message);
        try {
            await window.saveSingleChatFast(chat, target.type);
        } catch (error) {
            const original = voiceArchive(chat, target);
            if (original) original.history = original.history.filter(item => item.id !== id);
            if (message.hasVoiceRecording && !recordingId) {
                await voiceRecordings().delete(id).catch(cleanupError => console.warn('[VoiceInput] Recording cleanup failed:', cleanupError));
            }
            throw error;
        }
        if (isVoiceTargetOpen(target) && !document.querySelector(`.message-wrapper[data-id="${id}"]`)) {
            window.addMessageBubble?.(message, target.id, target.type);
        }
        window.renderChatList?.();
        return true;
    }

    function restoreVoiceDraft() {
        const target = getVoiceTarget();
        if (!target || !isVoiceTargetOpen(target)) return;
        const chat = findVoiceChat(target);
        if (chat?.voiceInputDraft && fillVoiceDraft(chat.voiceInputDraft)) {
            delete chat.voiceInputDraft;
            window.saveSingleChatFast(chat, target.type).catch(error => console.warn('[VoiceInput] Draft save failed:', error));
        }
    }

    function stopAudioCapture(session) {
        if (session.finishNativeRecording) {
            session.finishNativeRecording();
        } else if (session.recorder?.state === 'recording') {
            session.recorder.stop();
        }
    }

    async function captureVoiceAudio(session) {
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
            throw new Error('当前浏览器无法录制麦克风音频');
        }
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        try {
            if (session.released) return null;
            const mimeType = ['audio/webm', 'audio/mp4'].find(type => MediaRecorder.isTypeSupported(type));
            const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
            session.recorder = recorder;
            const chunks = [];
            return await new Promise((resolve, reject) => {
                recorder.ondataavailable = event => {
                    if (event.data?.size) chunks.push(event.data);
                };
                recorder.onstop = () => resolve(chunks.length
                    ? new Blob(chunks, { type: recorder.mimeType || chunks[0].type || 'audio/webm' })
                    : null);
                recorder.onerror = event => reject(event.error || new Error('录音失败'));
                recorder.start();
            });
        } finally {
            for (const track of stream.getTracks()) track.stop();
        }
    }

    function releaseHold(session) {
        session.released = true;
        holdActive = false;
        hideHoldOverlay();
        stopAudioCapture(session);
        updateMicBtnState(false, !session.cancelled);
    }

    function finishVoiceSession(session) {
        if (recordingSession !== session) return;
        if (!session.released) releaseHold(session);
        recordingSession = null;
        updateMicBtnState(false);
    }

    function startBrowserRecognition(session) {
        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognition) {
            window.showToast?.('当前浏览器不支持内置识别，请在 API 设置切换为 Whisper 录音接口');
            finishVoiceSession(session);
            return;
        }

        try {
            const recognition = new SpeechRecognition();
            session.recognition = recognition;
            recognition.lang = session.cfg.lang || 'zh-CN';
            recognition.interimResults = true;
            recognition.maxAlternatives = 1;
            recognition.continuous = true;

            let transcript = '';
            recognition.onresult = event => {
                transcript = Array.from(event.results, result => result[0]?.transcript || '').join('').trim();
                const preview = document.getElementById('uwu-vh-preview');
                if (preview) preview.textContent = transcript.slice(-40);
            };
            recognition.onerror = event => {
                if (session.cancelled || event.error === 'aborted' || event.error === 'no-speech') return;
                session.cancelled = true;
                window.showToast?.(event.error === 'not-allowed'
                    ? '麦克风权限被拒绝，请在浏览器中允许使用麦克风'
                    : `语音识别失败 (${event.error || 'unknown'})`);
                releaseHold(session);
            };
            recognition.onend = async () => {
                if (recordingSession !== session) return;
                try {
                    if (!session.released) releaseHold(session);
                    const audio = await session.audio;
                    if (session.cancelled) return;
                    if (transcript) await fillOrSendText(transcript, audio, session.target, session.cfg);
                    else window.showToast?.('未识别到清晰语音');
                } catch (error) {
                    console.error('[VoiceInput] Could not save speech:', error);
                    window.showToast?.('语音消息保存失败');
                } finally {
                    finishVoiceSession(session);
                }
            };
            recognition.start();
            if (!session.cfg.sendAsText) {
                session.audio = captureVoiceAudio(session).catch(error => {
                    console.warn('[VoiceInput] Browser recording unavailable:', error);
                    if (!session.cancelled) window.showToast?.('当前浏览器未保存原声，可用 Whisper 模式录制并保存原声');
                    return null;
                });
            }
        } catch (error) {
            console.warn('[VoiceInput] Could not start speech recognition:', error);
            finishVoiceSession(session);
            window.showToast?.('无法开始语音识别');
        }
    }

    function captureAndroidVoiceAudio(session, bridge) {
        const status = bridge.startVoiceRecording();
        if (status === 'permission') {
            window.showToast?.('请允许某昔专线使用麦克风，然后重新长按录音');
            return null;
        }
        if (status !== 'recording') {
            throw new Error(status === 'busy' ? '麦克风正在录音' : '安卓录音启动失败，请确认麦克风可用后重试');
        }
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                endHoldRecording(true);
                window.showToast?.('单条语音最长录制 2 分钟');
            }, 120000);
            session.finishNativeRecording = () => {
                session.finishNativeRecording = null;
                clearTimeout(timeout);
                try {
                    const encoded = bridge.finishVoiceRecording(!session.cancelled);
                    if (session.cancelled) {
                        resolve(null);
                        return;
                    }
                    if (!encoded) throw new Error('未收到录音，请重新长按说话');
                    const audio = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0));
                    resolve(new Blob([audio], { type: 'audio/mp4' }));
                } catch (error) {
                    reject(error);
                }
            };
        });
    }

    function speechKey(endpoint, explicit) {
        if (explicit?.trim()) return explicit.trim();
        const main = window.db?.apiSettings;
        if (!main?.url || new URL(endpoint).origin !== new URL(main.url).origin) return '';
        return (main.key || '').split(/[\n,]/)[0].trim();
    }

    async function processWhisperTask(task, cfg = loadConfig()) {
        if (activeTranscriptions.has(task.id)) return;
        activeTranscriptions.add(task.id);
        const update = async (status, error = '') => {
            await voiceRecordings().update(task.id, {status,error});
            refreshVoiceTasks().catch(console.warn);
        };
        try {
            if (!voiceArchive(findVoiceChat(task.target),task.target)) throw new Error('原聊天存档已删除，仍可导出录音');
            const mainUrl = (window.db?.apiSettings?.url || '').trim().replace(/\/+$/, '').replace(/\/v1(beta)?$/, '');
            const endpoint = (cfg.endpoint || '').trim()
                || (mainUrl ? `${mainUrl}/v1/audio/transcriptions` : 'https://api.openai.com/v1/audio/transcriptions');
            const apiKey = speechKey(endpoint, cfg.apiKey);
            if (!apiKey && !(cfg.endpoint || '').trim()) throw new Error('请配置 Whisper API Key 或接口');
            await update('uploading');
            const audio = task.audio;
            const ext = audio.type.includes('mp4') ? 'm4a' : 'webm';
            const form = new FormData();
            form.append('file', audio, `voice.${ext}`);
            form.append('model', (cfg.model || 'whisper-1').trim());
            if (cfg.lang && cfg.lang !== 'auto') form.append('language', cfg.lang.split('-')[0]);
            const headers = apiKey ? {Authorization:`Bearer ${apiKey}`} : {};
            const response = await fetch(endpoint,{method:'POST',headers,redirect:'error',body:form});
            if (!response.ok) throw new Error(`转文字失败 (HTTP ${response.status})`);
            await update('processing');
            const data = await response.json();
            const transcript = (data?.text || '').trim();
            if (!transcript) throw new Error('未识别出语音内容');
            const effective = {...cfg,sendAsText:task.sendAsText,analyzeProsody:task.analyzeProsody};
            const cues = effective.analyzeProsody && !effective.sendAsText
                ? await window.MouxiVoiceProsody?.fromRecording(audio) : null;
            if (!await fillOrSendText(transcript,audio,task.target,effective,cues,task.id)) throw new Error('转写结果未写入');
            if (effective.sendAsText) await voiceRecordings().delete(task.id);
            else await voiceRecordings().put({id:task.id,audio});
        } catch (error) {
            const message = error?.message || '语音转写失败';
            await update('failed',message);
            window.showToast?.(message+'；录音已保存，可在转写任务中重试');
        } finally {
            activeTranscriptions.delete(task.id);
            refreshVoiceTasks().catch(console.warn);
        }
    }

    async function refreshVoiceTasks() {
        const button = document.getElementById('uwu-voice-tasks-btn');
        const dialog = document.getElementById('uwu-voice-tasks-dialog');
        const label = button?.querySelector('.expansion-item-name');
        if (label) label.textContent = activeTranscriptions.size ? '转写中' : '转写任务';
        if (!dialog?.open) return;
        const list = dialog.querySelector('[data-voice-task-list]');
        const rows = await voiceRecordings().filter(row=>row.pending===true).toArray();
        list.replaceChildren();
        if (!rows.length) { list.textContent='没有待处理录音';return; }
        const labels={saved:'录音已保存',uploading:'上传／等待识别',processing:'正在保存识别结果',failed:'识别失败'};
        for (const task of rows.sort((a,b)=>b.createdAt-a.createdAt)) {
            const item=document.createElement('div');
            item.style.cssText='padding:10px 0;border-bottom:1px solid #ddd;display:grid;gap:8px;';
            const chat=findVoiceChat(task.target);
            const label=document.createElement('span');
            label.textContent=(chat?.remarkName||chat?.realName||chat?.name||'原角色已删除')+' · '+new Date(task.createdAt).toLocaleString();
            const state=document.createElement('small');
            state.textContent=(activeTranscriptions.has(task.id)?labels[task.status]:'等待重试')+(task.error?' · '+task.error:'');
            const actions=document.createElement('div');
            const action=(text,fn,disabled=false)=>{
                const b=document.createElement('button');b.type='button';b.className='btn';b.textContent=text;b.disabled=disabled;
                b.addEventListener('click',()=>Promise.resolve().then(fn).catch(e=>window.showToast?.(e.message)));actions.append(b);
            };
            action('重试转写',()=>processWhisperTask(task),activeTranscriptions.has(task.id)||!voiceArchive(chat,task.target));
            action('保存录音',()=>{
                const url=URL.createObjectURL(task.audio);const a=document.createElement('a');a.href=url;
                a.download=task.id+(task.audio.type.includes('mp4')?'.m4a':'.webm');a.click();setTimeout(()=>URL.revokeObjectURL(url),3000);
            });
            action('删除',async()=>{if(confirm('确定删除这条未完成的录音？')){await voiceRecordings().delete(task.id);await refreshVoiceTasks();}},activeTranscriptions.has(task.id));
            item.append(label,state,actions);list.append(item);
        }
    }

    function openVoiceTasks() {
        let dialog=document.getElementById('uwu-voice-tasks-dialog');
        if (!dialog) {
            dialog=document.createElement('dialog');dialog.id='uwu-voice-tasks-dialog';
            dialog.style.cssText='width:min(90vw,420px);max-height:70vh;overflow:auto;border:0;border-radius:14px;padding:16px;background:var(--bg-color,#fff);color:var(--text-color,#222);';
            const heading=document.createElement('h3');heading.textContent='录音转写任务';
            const list=document.createElement('div');list.dataset.voiceTaskList='';
            const close=document.createElement('button');close.type='button';close.className='btn';close.textContent='关闭';close.onclick=()=>dialog.close();
            dialog.append(heading,list,close);document.body.append(dialog);
        }
        if (!dialog.open) dialog.showModal();
        refreshVoiceTasks().catch(e=>window.showToast?.(e.message));
    }

    async function startWhisperRecording(session) {
        try {
            const bridge = window.MouxiAndroid;
            const audio = await (bridge?.startVoiceRecording
                ? captureAndroidVoiceAudio(session, bridge)
                : captureVoiceAudio(session));
            if (!audio || session.cancelled) return;
            const task={id:'msg_uvoice_'+session.id,audio,pending:true,target:session.target,
                sendAsText:!!session.cfg.sendAsText,analyzeProsody:!!session.cfg.analyzeProsody,
                createdAt:Date.now(),status:'saved'};
            await voiceRecordings().put(task);
            await processWhisperTask(task,session.cfg);
        } catch (error) {
            if (!session.cancelled) window.showToast?.(error.message || '录音保存失败');
        } finally {
            finishVoiceSession(session);
        }
    }

    function startHoldRecording(clientY) {
        if (recordingSession) return;
        const target = getVoiceTarget();
        if (!target || !findVoiceChat(target)) return;
        const session = { id: globalThis.crypto?.randomUUID?.() || `voice_${Date.now()}_${Math.random()}`, target, cfg: loadConfig(), released: false, cancelled: false };
        recordingSession = session;
        holdActive = true;
        holdCancelled = false;
        holdStartY = clientY || 0;
        holdStartTime = Date.now();
        try { if (navigator.vibrate) navigator.vibrate(18); } catch (error) {}
        showHoldOverlay();
        updateMicBtnState(true);
        if (session.cfg.mode === 'whisper') startWhisperRecording(session);
        else startBrowserRecognition(session);
    }

    function moveHoldRecording(clientY) {
        if (!holdActive) return;
        const shouldCancel = holdStartY - (clientY || 0) > 55;
        if (shouldCancel !== holdCancelled) {
            holdCancelled = shouldCancel;
            setHoldOverlayCancelState(shouldCancel);
            try { if (navigator.vibrate) navigator.vibrate(12); } catch (error) {}
        }
    }

    function endHoldRecording(forceCancel = false) {
        const session = recordingSession;
        if (!holdActive || !session) return;
        const tooShort = !forceCancel && !holdCancelled && Date.now() - holdStartTime < 450;
        session.cancelled = forceCancel || holdCancelled || tooShort;
        releaseHold(session);
        if (session.recognition) {
            try {
                if (session.cancelled) session.recognition.abort();
                else session.recognition.stop();
            } catch (error) {
                finishVoiceSession(session);
            }
        }
        if (holdCancelled || forceCancel) window.showToast?.('已取消发送');
        else if (tooShort) window.showToast?.('按住说话、松开发送（说话时间太短）');
    }

    // Keep the chat composer uncluttered; paginate this tile with the existing + menu.
    function injectVoiceTasksMenu() {
        const grid = document.querySelector('#panel-function-area .expansion-grid');
        if (!grid || document.getElementById('uwu-voice-tasks-btn')) return;
        const item = document.createElement('div');
        item.id = 'uwu-voice-tasks-btn';
        item.className = 'expansion-item';
        item.setAttribute('role', 'button');
        item.tabIndex = 0;
        item.setAttribute('aria-label', '录音转写任务');
        item.title = '查看转写进度及失败录音';
        const icon = document.createElement('div');
        icon.className = 'expansion-item-icon';
        icon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8a1 1 0 0 1 2 0v8a1 1 0 0 1-2 0zm4-4a1 1 0 0 1 2 0v16a1 1 0 0 1-2 0zm4 6a1 1 0 0 1 2 0v4a1 1 0 0 1-2 0zm5-3h5v2h-5zm0 4h5v2h-5zm0 4h5v2h-5z"/></svg>';
        const label = document.createElement('span');
        label.className = 'expansion-item-name';
        label.textContent = activeTranscriptions.size ? '转写中' : '转写任务';
        item.append(icon, label);
        const open = () => {
            if (typeof showPanel === 'function') showPanel('none');
            openVoiceTasks();
        };
        item.addEventListener('click', open);
        item.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                open();
            }
        });
        grid.appendChild(item);
    }

    function injectMicButton() {
        const expandBtn = document.getElementById('toggle-expansion-btn');
        const inputWrap = document.querySelector('#message-input-default .input-wrapper');
        const anchor = expandBtn || inputWrap;
        if (!anchor || !anchor.parentElement || document.getElementById('uwu-mic-input-btn')) return;
        const bar = anchor.parentElement;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'uwu-mic-input-btn';
        btn.className = 'icon-btn circle-bg uwu-mic-btn';
        btn.style.flexShrink = '0';
        btn.title = '按住说话';
        btn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>`;

        btn.addEventListener('contextmenu', (e) => e.preventDefault());

        // 移动端触摸长按：按住录、上滑取消、松开发送
        btn.addEventListener('touchstart', (e) => {
            usingTouch = true;
            e.preventDefault();
            e.stopPropagation();
            const y = e.touches && e.touches[0] ? e.touches[0].clientY : 0;
            startHoldRecording(y);
        }, { passive: false });

        btn.addEventListener('touchmove', (e) => {
            if (!holdActive) return;
            e.preventDefault();
            const y = e.touches && e.touches[0] ? e.touches[0].clientY : 0;
            moveHoldRecording(y);
        }, { passive: false });

        btn.addEventListener('touchend', (e) => {
            if (!holdActive) return;
            e.preventDefault();
            e.stopPropagation();
            endHoldRecording(false);
        }, { passive: false });

        btn.addEventListener('touchcancel', () => {
            if (holdActive) endHoldRecording(true);
        });

        // 桌面端鼠标长按兼容
        btn.addEventListener('mousedown', (e) => {
            if (usingTouch || e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            startHoldRecording(e.clientY);
            const onMove = (ev) => moveHoldRecording(ev.clientY);
            const onUp = () => {
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', onUp);
                endHoldRecording(false);
            };
            window.addEventListener('mousemove', onMove);
            window.addEventListener('mouseup', onUp);
        });

        if (expandBtn) bar.insertBefore(btn, expandBtn.nextSibling);
        else bar.insertBefore(btn, inputWrap);
    }


    // ==================== 多模态原声直传（听情绪/唱歌）辅助 ====================
    function arrayBufferToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        const chunk = 0x8000;
        let binary = '';
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
    }

    function encodePcm16Wav(samples, sampleRate) {
        const numSamples = samples.length;
        const buf = new ArrayBuffer(44 + numSamples * 2);
        const view = new DataView(buf);
        const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
        writeStr(0, 'RIFF');
        view.setUint32(4, 36 + numSamples * 2, true);
        writeStr(8, 'WAVE');
        writeStr(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true); // PCM
        view.setUint16(22, 1, true); // mono
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        writeStr(36, 'data');
        view.setUint32(40, numSamples * 2, true);
        let offset = 44;
        for (let i = 0; i < numSamples; i++) {
            const s = Math.max(-1, Math.min(1, samples[i]));
            view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
            offset += 2;
        }
        return buf;
    }

    function createProbeWavBase64(count) {
        const sampleRate = 16000;
        const samples = new Float32Array(count * 8000);
        for (let i=0; i<samples.length; i++) {
            const t = i % 8000;
            if (t < 4000) samples[i] = Math.sin(2*Math.PI*440*t/sampleRate)*0.24*Math.sin(Math.PI*t/4000);
        }
        return arrayBufferToBase64(encodePcm16Wav(samples, sampleRate));
    }

    async function blobToAudioPayload(blob, preferWav = true) {
        if (!blob || !blob.size) return null;
        if (preferWav && typeof (window.AudioContext || window.webkitAudioContext) === 'function') {
            let ctx = null;
            try {
                const rawBuf = await blob.arrayBuffer();
                const AudioCtx = window.AudioContext || window.webkitAudioContext;
                ctx = new AudioCtx();
                const decoded = await ctx.decodeAudioData(rawBuf.slice(0));
                const targetRate = 16000;
                const maxSeconds = 60;
                const srcDuration = Math.min(decoded.duration || 0, maxSeconds);
                const frameCount = Math.max(1, Math.ceil(srcDuration * targetRate));
                const offline = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, frameCount, targetRate);
                const srcNode = offline.createBufferSource();
                srcNode.buffer = decoded;
                srcNode.connect(offline.destination);
                srcNode.start(0);
                const rendered = await offline.startRendering();
                const mono = rendered.getChannelData(0);
                const wavBuf = encodePcm16Wav(mono, targetRate);
                return { base64: arrayBufferToBase64(wavBuf), mimeType: 'audio/wav', format: 'wav', byteLength: wavBuf.byteLength };
            } catch (e) {
                console.warn('[VoiceInput] WAV 转码失败，尝试直接传原音频:', e);
            } finally {
                try { if (ctx && ctx.state !== 'closed') await ctx.close(); } catch (_) {}
            }
        }
        const rawBuf = await blob.arrayBuffer();
        const rawMime = (blob.type || '').split(';')[0].trim().toLowerCase();
        const formatMap = {
            'audio/wav': 'wav', 'audio/x-wav': 'wav',
            'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
            'audio/mp4': 'mp4', 'audio/m4a': 'mp4', 'audio/x-m4a': 'mp4',
            'audio/webm': 'webm', 'audio/ogg': 'ogg'
        };
        if (!formatMap[rawMime]) return null;
        return {
            base64: arrayBufferToBase64(rawBuf),
            mimeType: rawMime || 'audio/mp4',
            format: formatMap[rawMime],
            byteLength: rawBuf.byteLength
        };
    }

    async function getVoiceAudioPayloads(historySlice, opts = {}) {
        const cfg = loadConfig();
        if (!cfg.sendRawAudio || !Array.isArray(historySlice) || !historySlice.length) return null;
        // 仅附带最新一轮连续用户消息中的语音条（最多 2 条、总大小 <= 4.5MB），避免历史上下文膨胀
        const lastUserEnd = historySlice.length - 1;
        if (cfg.sendAsText || historySlice[lastUserEnd]?.role !== 'user') return null;
        let firstUserStart = lastUserEnd;
        while (firstUserStart > 0 && historySlice[firstUserStart - 1]?.role === 'user') {
            firstUserStart--;
        }
        const candidates = [];
        for (let i = firstUserStart; i <= lastUserEnd; i++) {
            const m = historySlice[i];
            if (m && m.id && (m.hasVoiceRecording || String(m.id).startsWith('msg_uvoice_'))) {
                candidates.push(m);
            }
        }
        if (!candidates.length) return null;
        const selected = candidates.slice(-2);
        const result = {};
        let totalBytes = 0;
        const maxTotalBytes = 4.5 * 1024 * 1024;
        for (const msg of selected) {
            try {
                const saved = await voiceRecordings().get(msg.id);
                if (!saved?.audio || !saved.audio.size) continue;
                const payload = await blobToAudioPayload(saved.audio, true);
                if (!payload || !payload.base64) continue;
                if (totalBytes + payload.byteLength > maxTotalBytes) continue;
                totalBytes += payload.byteLength;
                result[msg.id] = payload;
            } catch (e) {
                console.warn('[VoiceInput] 读取语音录音失败:', msg.id, e);
            }
        }
        return Object.keys(result).length ? result : null;
    }

    async function testCurrentApiAudioSupport() {
        const apiSettings = window.db?.apiSettings || {};
        let url = (apiSettings.url || '').trim().replace(/\/+$/, '');
        const rawKey = (apiSettings.key || '').trim();
        const model = (apiSettings.model || '').trim();
        const provider = apiSettings.provider || 'openai';
        if (!url || !rawKey || !model) {
            return { ok: false, message: '请先在上方填好主 API 地址、Key 和模型名称再测试。' };
        }
        const pickedKey = typeof window.getRandomValue === 'function'
            ? window.getRandomValue(rawKey)
            : rawKey.split(/[\n,]+/).map(s => s.trim()).filter(Boolean)[0] || rawKey;
        url = url.replace(/\/v1(beta)?$/, '');
        const count = 2 + Math.floor(Math.random()*5);
        const wavBase64 = createProbeWavBase64(count);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 25000);
        try {
            let endpoint, headers, body;
            if (provider === 'gemini') {
                endpoint = `${url}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(pickedKey)}`;
                headers = { 'Content-Type': 'application/json' };
                body = {
                    contents: [{
                        role: 'user',
                        parts: [
                            { text: '音频中有几声分开的哔声？只回复一个阿拉伯数字，听不到回复0。' },
                            { inline_data: { mime_type: 'audio/wav', data: wavBase64 } }
                        ]
                    }],
                    generationConfig: { temperature: 0 }
                };
            } else {
                endpoint = `${url}/v1/chat/completions`;
                headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${pickedKey}` };
                body = {
                    model,
                    stream: false,
                    messages: [{
                        role: 'user',
                        content: [
                            { type: 'text', text: '音频中有几声分开的哔声？只回复一个阿拉伯数字，听不到回复0。' },
                            { type: 'input_audio', input_audio: { data: wavBase64, format: 'wav' } }
                        ]
                    }]
                };
            }
            const resp = await fetch(endpoint, { method: 'POST', headers, signal:controller.signal, redirect:'error', body: JSON.stringify(body) });
            const text = await resp.text();
            if (!resp.ok) {
                return {ok:false,message:`测试失败 HTTP ${resp.status}，请检查主 API 配置和模型能力。`};
            }
            let reply = '';
            try {
                const json = JSON.parse(text);
                if (provider === 'gemini') {
                    reply = (json.candidates?.[0]?.content?.parts || []).filter(p => p && !p.thought && p.text).map(p => p.text).join('').trim();
                } else {
                    reply = String(json.choices?.[0]?.message?.content || '').trim();
                }
            } catch (_) {}
            const ok = reply === String(count);
            return {ok, message: ok ? '主 API 测试音计数吻合，仅供参考，不能保证实际语音识别效果。' : '未正确识别测试音，无法确认主 API 支持原声。'};
        } catch (err) {
            return { ok: false, message: `测试请求失败：${err?.message || err}` };
        } finally { clearTimeout(timer); }
    }

    // 2. 在 API 设置页注入「真实语音输入（STT）」配置面板（全宽竖排，手机端无溢出）
    function injectApiVoiceInputSettings() {
        const timeSw = document.getElementById('time-perception-switch');
        if (!timeSw || document.getElementById('api-voice-input-section')) return;
        const anchor = document.getElementById('api-voice-tts-section') || timeSw.closest('.kkt-group') || timeSw.closest('.kkt-item')?.parentElement;
        if (!anchor || !anchor.parentElement) return;

        const cfg = loadConfig();
        const box = document.createElement('div');
        box.className = 'kkt-group';
        box.id = 'api-voice-input-section';
        box.innerHTML = `
            <div class="kkt-item" style="flex-direction:column;align-items:stretch;gap:8px;width:100%;box-sizing:border-box;overflow:hidden;">
                <div class="kkt-item-title">麦克风转写</div>
                <select id="uwu-stt-mode" style="width:100%;box-sizing:border-box;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid #d0d7de;background:#fff;font-size:13px;">
                    <option value="browser">浏览器自带识别（免费、无需 API）</option>
                    <option value="whisper">Whisper 录音接口（高准确率/中英混读）</option>
                </select>
                <select id="uwu-stt-lang" style="width:100%;box-sizing:border-box;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid #d0d7de;background:#fff;font-size:13px;">
                    <option value="zh-CN">普通话 (zh-CN)</option>
                    <option value="en-AU">澳洲英语 (en-AU)</option>
                    <option value="en-US">美式英语 (en-US)</option>
                    <option value="auto">自动识别 (仅 Whisper)</option>
                </select>
                <div id="uwu-stt-whisper-fields" style="display:flex;flex-direction:column;gap:8px;width:100%;box-sizing:border-box;">
                    <input type="text" id="uwu-stt-endpoint" placeholder="Whisper 接口地址（留空则复用主 API 域名）" style="width:100%;box-sizing:border-box;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid #d0d7de;font-size:13px;">
                    <input type="password" id="uwu-stt-apikey" placeholder="Whisper API Key（仅同源时可留空复用主 Key）" style="width:100%;box-sizing:border-box;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid #d0d7de;font-size:13px;">
                    <div style="display:flex;gap:6px;width:100%;box-sizing:border-box;">
                        <input type="text" id="uwu-stt-model" placeholder="模型名（如 FunAudioLLM/SenseVoiceSmall）" style="flex:1;min-width:0;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid #d0d7de;font-size:13px;">
                        <button type="button" id="uwu-stt-fetch-models-btn" style="flex-shrink:0;padding:8px 10px;border-radius:8px;border:1px solid #d0d7de;background:#fff;font-size:12px;cursor:pointer;">拉取模型</button>
                    </div>
                    <select id="uwu-stt-model-select" style="display:none;width:100%;box-sizing:border-box;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid #d0d7de;background:#f8fafc;font-size:13px;"></select>
                    <label style="display:flex;align-items:center;gap:8px;font-size:13px;">
                        <input type="checkbox" id="uwu-stt-prosody" aria-describedby="uwu-stt-prosody-help">
                        语气分析
                    </label>
                    <small id="uwu-stt-prosody-help" style="font-size:12px;line-height:1.4;">
                        本机分析录音的停顿、音量和音高。发送语音条时，角色会收到这些线索。
                    </small>
                </div>
                <label style="display:flex;align-items:center;justify-content:space-between;font-size:13px;color:#333;padding:2px 0;">
                    <span>识别后仅填入文字框（不勾选则直接发出语音条）</span>
                    <input type="checkbox" id="uwu-stt-autosend">
                </label>
                <div style="margin-top:4px;padding:10px 12px;border-radius:10px;background:#faf8f5;border:1px solid #ece7e0;display:flex;flex-direction:column;gap:8px;box-sizing:border-box;">
                    <label style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px;font-weight:500;color:#1d1b1a;cursor:pointer;">
                        <span>原声直传给多模态模型（听情绪/唱歌）</span>
                        <input type="checkbox" id="uwu-stt-raw-audio">
                    </label>
                    <small style="font-size:12px;line-height:1.45;color:#666;">
                        开启后，前台聊天会将本轮最多两条录音发给对话模型。识别效果取决于模型。接口返回 400、415 或 422 时，会去掉录音重试一次。
                    </small>
                    <button type="button" id="uwu-stt-test-audio-btn" style="width:100%;box-sizing:border-box;padding:7px 10px;border-radius:8px;border:1px solid #d5cfc6;background:#fff;color:#1d1b1a;font-size:12px;font-weight:500;cursor:pointer;">测试主 API 音频输入</button>
                    <div id="uwu-stt-test-audio-result" style="display:none;font-size:12px;line-height:1.45;padding:6px 8px;border-radius:6px;word-break:break-all;"></div>
                </div>
                <button type="button" id="uwu-stt-save-btn" class="btn btn-primary" style="width:100%;box-sizing:border-box;padding:8px 12px;font-size:13px;">保存语音输入设置</button>
            </div>
        `;
        const slot = document.getElementById('api-stt-settings-slot');
        if (slot) slot.appendChild(box);
        else anchor.parentElement.insertBefore(box, anchor.nextSibling);

        const modeEl = document.getElementById('uwu-stt-mode');
        const langEl = document.getElementById('uwu-stt-lang');
        const whisperFields = document.getElementById('uwu-stt-whisper-fields');
        const epEl = document.getElementById('uwu-stt-endpoint');
        const keyEl = document.getElementById('uwu-stt-apikey');
        const modelEl = document.getElementById('uwu-stt-model');
        const autoEl = document.getElementById('uwu-stt-autosend');
        const prosodyEl = document.getElementById('uwu-stt-prosody');
        const rawAudioEl = document.getElementById('uwu-stt-raw-audio');
        const testAudioBtn = document.getElementById('uwu-stt-test-audio-btn');
        const testAudioRes = document.getElementById('uwu-stt-test-audio-result');
        const fetchSttBtn = document.getElementById('uwu-stt-fetch-models-btn');
        const sttModelSel = document.getElementById('uwu-stt-model-select');
        const saveBtn = document.getElementById('uwu-stt-save-btn');

        sttModelSel.addEventListener('change', () => {
            if (sttModelSel.value) modelEl.value = sttModelSel.value;
        });

        fetchSttBtn.addEventListener('click', async () => {
            fetchSttBtn.disabled = true;
            fetchSttBtn.textContent = '拉取中…';
            try {
                const rawEp = (epEl.value || '').trim() || (window.db?.apiSettings?.url || '').trim();
                if (!rawEp) throw new Error('请先填写接口地址（如 https://api.siliconflow.cn/v1/audio/transcriptions）');
                let modelsUrl = /\/models(\?|$)/.test(rawEp) ? rawEp
                    : (/\/v1\//.test(rawEp) ? rawEp.replace(/\/v1\/.*$/, '/v1/models') : rawEp.replace(/\/$/, '').replace(/\/v1$/, '') + '/v1/models');
                if (modelsUrl.includes('siliconflow') && !modelsUrl.includes('?')) {
                    modelsUrl += '?sub_type=speech-to-text';
                }
                const headers = {};
                const k = speechKey(modelsUrl, keyEl.value);
                if (k) headers['Authorization'] = `Bearer ${k}`;
                const resp = await fetch(modelsUrl, { headers, redirect:'error' });
                if (!resp.ok) throw new Error(`拉取模型失败 (${resp.status})`);
                const data = await resp.json();
                const rawList = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
                const ids = rawList.map(m => typeof m === 'string' ? m : (m?.id || m?.name || '')).filter(Boolean);
                const asrRe = /whisper|sensevoice|asr|speech|transcrib|audio/i;
                ids.sort((a, b) => (asrRe.test(b) ? 1 : 0) - (asrRe.test(a) ? 1 : 0));
                const uniq = [...new Set(ids)];
                if (!uniq.length) throw new Error('接口未返回可用模型');
                sttModelSel.innerHTML = '<option value="">-- 请选择拉取到的语音识别模型 --</option>' + uniq.map(m => `<option value="${m.replace(/"/g, '&quot;')}">${m}</option>`).join('');
                sttModelSel.style.display = 'block';
                if (modelEl.value && uniq.includes(modelEl.value)) sttModelSel.value = modelEl.value;
                if (typeof window.showToast === 'function') window.showToast(`已拉取 ${uniq.length} 个模型`);
            } catch (err) {
                if (typeof window.showToast === 'function') window.showToast(err.message || '拉取模型失败');
            } finally {
                fetchSttBtn.disabled = false;
                fetchSttBtn.textContent = '拉取模型';
            }
        });

        modeEl.value = cfg.mode || 'browser';
        langEl.value = cfg.lang || 'zh-CN';
        epEl.value = cfg.endpoint || '';
        keyEl.value = cfg.apiKey || '';
        modelEl.value = cfg.model || 'whisper-1';
        autoEl.checked = Boolean(cfg.sendAsText);
        prosodyEl.checked = Boolean(cfg.analyzeProsody);
        if (rawAudioEl) {
            rawAudioEl.checked = Boolean(cfg.sendRawAudio);
            rawAudioEl.addEventListener('change', () => {
                saveConfig({ sendRawAudio: rawAudioEl.checked });
                window.showToast?.(rawAudioEl.checked ? '已开启原声直传' : '已关闭原声直传');
            });
        }

        if (testAudioBtn && testAudioRes) {
            testAudioBtn.addEventListener('click', async () => {
                testAudioBtn.disabled = true;
                testAudioBtn.textContent = '正在向当前 API 发送测试音频…';
                testAudioRes.style.display = 'block';
                testAudioRes.style.background = '#f3f1ed';
                testAudioRes.style.color = '#555';
                testAudioRes.textContent = '检测中，请稍候…';
                try {
                    const res = await testCurrentApiAudioSupport();
                    testAudioRes.style.background = res.ok ? '#edf7ed' : '#fdf2f2';
                    testAudioRes.style.color = res.ok ? '#1e6b34' : '#b42318';
                    testAudioRes.textContent = (res.ok ? '✓ ' : '✕ ') + res.message;
                } finally {
                    testAudioBtn.disabled = false;
                    testAudioBtn.textContent = '测试主 API 音频输入';
                }
            });
        }

        const syncVisibility = () => {
            whisperFields.style.display = modeEl.value === 'whisper' ? 'flex' : 'none';
        };
        modeEl.addEventListener('change', syncVisibility);
        syncVisibility();

        saveBtn.addEventListener('click', () => {
            saveConfig({
                mode: modeEl.value,
                lang: langEl.value,
                endpoint: epEl.value.trim(),
                apiKey: keyEl.value.trim(),
                model: modelEl.value.trim() || 'whisper-1',
                sendAsText: autoEl.checked,
                analyzeProsody: prosodyEl.checked,
                sendRawAudio: Boolean(rawAudioEl?.checked)
            });
            if (typeof window.showToast === 'function') window.showToast('语音输入设置已保存');
        });
    }

    function injectStyle() {
        if (document.getElementById('uwu-voice-input-style')) return;
        const st = document.createElement('style');
        st.id = 'uwu-voice-input-style';
        st.textContent = `
            .uwu-mic-btn.uwu-mic-recording { background-color: #ff4d4f !important; color: #fff !important; animation: uwuMicPulse 1s infinite ease-in-out; }
            .uwu-mic-btn.uwu-mic-busy { opacity: 0.6; }
            @keyframes uwuMicPulse { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.1); } }
        `;
        document.head.appendChild(st);
    }

    if (typeof window.injectChatRoomHtml === 'function' && !window.injectChatRoomHtml.__voiceInputWrapped) {
        const orig = window.injectChatRoomHtml;
        const wrapped = function () {
            const ret = orig.apply(this, arguments);
            injectMicButton();
            return ret;
        };
        wrapped.__voiceInputWrapped = true;
        window.injectChatRoomHtml = wrapped;
    }


    if (typeof window.openChatRoom === 'function') {
        const openChatRoom = window.openChatRoom;
        window.openChatRoom = function () {
            ++playbackRequest;
            const result = openChatRoom.apply(this, arguments);
            if(playingRecording&&!isVoiceTargetOpen(playingRecording.target))stopPlayingRecording();
            restoreVoiceDraft();
            return result;
        };
    }

    function observePlaybackScreen(){
        const screen=document.getElementById('chat-room-screen');
        if(!screen||typeof MutationObserver==='undefined')return;
        new MutationObserver(()=>{if(!screen.classList.contains('active')){++playbackRequest;stopPlayingRecording();}}).observe(screen,{attributes:true,attributeFilter:['class']});
    }
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',observePlaybackScreen,{once:true});else observePlaybackScreen();
    window.addEventListener('pagehide',()=>{++playbackRequest;stopPlayingRecording();});

    function stopPlayingRecording() {
        if (!playingRecording) return;
        const {audio,url}=playingRecording;
        playingRecording=null;
        audio.onended=null;
        audio.onerror=null;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        URL.revokeObjectURL(url);
    }

    document.addEventListener('click', async event => {
        const bubble = event.target?.closest?.('.message-wrapper.sent .voice-bubble');
        const id = bubble?.closest('.message-wrapper')?.dataset?.id;
        if (!id?.startsWith('msg_uvoice_')) return;
        const target = getVoiceTarget();
        if (!target) return;
        const request = ++playbackRequest;
        const wasPlaying = playingRecording?.id === id;
        stopPlayingRecording();
        if (wasPlaying) return;
        try {
            const saved = await voiceRecordings().get(id);
            if (request !== playbackRequest || !isVoiceTargetOpen(target)) return;
            if (!saved?.audio) return;
            const url = URL.createObjectURL(saved.audio);
            const audio = new Audio(url);
            playingRecording = { id, audio, url, target };
            audio.onended = () => {
                if (playingRecording?.audio === audio) stopPlayingRecording();
            };
            audio.onerror = () => {
                if (playingRecording?.audio === audio) stopPlayingRecording();
            };
            await audio.play();
        } catch (error) {
            if (request === playbackRequest) {
                stopPlayingRecording();
                window.showToast?.('录音播放失败');
            }
        }
    });

    function bootstrap() {
        injectStyle();
        injectMicButton();
        injectVoiceTasksMenu();
        injectApiVoiceInputSettings();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            bootstrap();
            let tries = 0;
            const t = setInterval(() => {
                tries++;
                bootstrap();
                if ((document.getElementById('uwu-mic-input-btn') && document.getElementById('api-voice-input-section')) || tries >= 40) {
                    clearInterval(t);
                }
            }, 500);
        });
    } else {
        bootstrap();
    }

    document.addEventListener('visibilitychange', () => {
        if (document.hidden && recordingSession?.finishNativeRecording) endHoldRecording(true);
    });

    function finishAndroidPermission(granted) {
        window.showToast?.(granted
            ? '麦克风已允许，请重新长按录音'
            : '请在手机设置中允许某昔专线使用麦克风');
    }

    window.VoiceInputPlugin = {
        loadConfig, saveConfig, startHoldRecording, endHoldRecording, fillOrSendText, bootstrap, finishAndroidPermission, injectVoiceTasksMenu,
        getVoiceAudioPayloads, testCurrentApiAudioSupport,
        isRecordingFor: (id, type) => recordingSession?.target.id === id && recordingSession.target.type === type
    };
})();