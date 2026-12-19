/**
 * UI Organizer & Room of TA Plugin (独立排版整理插件)
 * 1. 点聊天顶栏「角色名字」进入「TA 的专属空间」（与右侧状态栏按钮 #char-status-btn 物理拉开间距与事件隔离）
 * 2. 「TA 的专属空间」聚合：生理期与双人心情日历、原长期记忆（零改动直达）、一起听音乐、闹钟与系统日历
 * 3. `+` 号功能面板去重并整理为纯 2 页左右滑动（去掉分类标签，仅保留底部两枚小圆点）
 * 4. 角色设定页原地折叠收口为 5 组清晰卡片，零破坏现有表单 ID 与保存逻辑
 */
(() => {
    'use strict';

    if (window.__mouxiUiOrganizerLoaded) return;
    window.__mouxiUiOrganizerLoaded = true;

    const STYLE_ID = 'mouxi-ui-organizer-style';
    const ROOM_MODAL_ID = 'mouxi-room-modal';
    const HIDDEN_IN_PLUS_IDS = new Set(['long-term-memory-btn', 'mm-chat-entry']);

    function getActiveChatId() {
        return (typeof currentChatId !== 'undefined' && currentChatId) ? String(currentChatId) : '';
    }
    function isPrivateChat() {
        return typeof currentChatType !== 'undefined' && currentChatType === 'private';
    }
    function getActiveChat(cid = getActiveChatId()) {
        if (!cid || typeof db === 'undefined' || !Array.isArray(db.characters)) return null;
        return db.characters.find(c => String(c.id) === cid) || null;
    }

    function ensureStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
        /* 1. 顶栏角色名可点进专属空间，与状态栏星星按钮拉开间距防误触 */
        #chat-room-header-default .title-container > div { gap: 10px !important; }
        #chat-room-title.mouxi-space-trigger { cursor: pointer; display: inline-flex; align-items: center; gap: 3px; padding: 3px 6px 3px 2px; border-radius: 8px; transition: background 0.15s; }
        #chat-room-title.mouxi-space-trigger:active { background: rgba(196, 107, 126, 0.1); }
        #char-status-btn { padding: 4px !important; margin-left: 2px !important; }

        /* 2. + 号面板：隐藏已迁进专属空间的重复按钮，保持纯 2 页清爽滑动 */
        #panel-function-area .mouxi-hidden-in-plus { display: none !important; }
        #panel-function-area .mouxi-two-page-wrap { height: 100%; display: flex; flex-direction: column; position: relative; padding-bottom: 18px; }
        #panel-function-area .mouxi-two-page-track { flex: 1; display: flex; overflow-x: auto; scroll-snap-type: x mandatory; scrollbar-width: none; -ms-overflow-style: none; }
        #panel-function-area .mouxi-two-page-track::-webkit-scrollbar { display: none; }
        #panel-function-area .mouxi-two-page-slide { flex: 0 0 100%; width: 100%; display: grid; grid-template-columns: repeat(4, 1fr); grid-auto-rows: min-content; gap: 12px 10px; padding: 14px 16px 4px; scroll-snap-align: start; box-sizing: border-box; align-content: start; }
        #panel-function-area .mouxi-two-page-dots { position: absolute; bottom: 4px; left: 0; width: 100%; display: flex; justify-content: center; gap: 7px; }
        #panel-function-area .mouxi-two-page-dots .dot { width: 6px; height: 5px; border-radius: 999px; background: #d4cdc6; border: none; padding: 0; cursor: pointer; transition: all 0.2s; }
        #panel-function-area .mouxi-two-page-dots .dot.active { width: 18px; background: #272220; }

        /* 3. TA 的专属空间弹窗（暖纸白极简卡片） */
        #${ROOM_MODAL_ID} { position:fixed; inset:0; z-index:9500; background:rgba(30,25,22,0.42); backdrop-filter:blur(6px); display:none; align-items:flex-end; justify-content:center; }
        #${ROOM_MODAL_ID}.open { display:flex; }
        #${ROOM_MODAL_ID} .mr-sheet { width:100%; max-width:440px; max-height:86vh; background:#f8f5f0; color:#272220; border-radius:26px 26px 0 0; overflow:hidden; display:flex; flex-direction:column; box-shadow:0 -12px 40px rgba(0,0,0,0.16); font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }
        #${ROOM_MODAL_ID} .mr-head { display:flex; align-items:center; justify-content:space-between; padding:14px 18px 6px; }
        #${ROOM_MODAL_ID} .mr-close { border:1px solid rgba(45,38,34,0.1); background:#fff; color:#6f6661; border-radius:999px; padding:5px 12px; font-size:12px; cursor:pointer; }
        #${ROOM_MODAL_ID} .mr-body { padding:6px 16px 26px; overflow-y:auto; }
        #${ROOM_MODAL_ID} .mr-banner { text-align:center; padding:4px 0 14px; }
        #${ROOM_MODAL_ID} .mr-kicker { font-size:10px; letter-spacing:2.4px; color:#a29993; }
        #${ROOM_MODAL_ID} .mr-name { font-family:"Songti SC","STSong",Georgia,serif; font-size:21px; font-weight:600; margin-top:3px; }
        #${ROOM_MODAL_ID} .mr-grid { display:grid; grid-template-columns:1fr 1fr; gap:11px; }
        #${ROOM_MODAL_ID} .mr-card { background:#fff; border:1px solid rgba(45,38,34,0.08); border-radius:18px; padding:15px 14px; text-align:left; cursor:pointer; display:flex; flex-direction:column; justify-content:space-between; min-height:118px; transition:transform 0.14s, border-color 0.14s; }
        #${ROOM_MODAL_ID} .mr-card:active { transform:scale(0.98); }
        #${ROOM_MODAL_ID} .mr-card.wide { grid-column:span 2; min-height:92px; flex-direction:row; align-items:center; gap:10px; }
        #${ROOM_MODAL_ID} .mr-num { font-family:"Songti SC",Georgia,serif; font-size:11px; color:#c46b7e; letter-spacing:1px; }
        #${ROOM_MODAL_ID} .mr-title { font-size:14.5px; font-weight:600; margin:4px 0 3px; color:#272220; }
        #${ROOM_MODAL_ID} .mr-meta { font-size:11.5px; color:#6f6661; line-height:1.45; }
        #${ROOM_MODAL_ID} .mr-pill { align-self:flex-start; margin-top:8px; font-size:10.5px; padding:3px 9px; border-radius:999px; background:#f2ede7; color:#6f6661; white-space:nowrap; }
        #${ROOM_MODAL_ID} .mr-pill.rose { background:#f9eaee; color:#9e4b5e; }
        /* 方案 B：我们的日子紧凑左图右文横卡 */
        #${ROOM_MODAL_ID} .mr-days-card { grid-column:span 2; background:#fff; border:1px solid rgba(196,107,126,0.22); border-radius:18px; padding:10px; display:flex; align-items:center; gap:12px; text-align:left; cursor:pointer; box-shadow:0 4px 14px rgba(158,75,94,0.06); transition:transform 0.14s, border-color 0.14s; }
        #${ROOM_MODAL_ID} .mr-days-card:active { transform:scale(0.985); }
        #${ROOM_MODAL_ID} .mr-days-thumb { width:112px; height:78px; border-radius:12px; overflow:hidden; position:relative; flex:none; border:1px solid rgba(45,38,34,0.08); background:linear-gradient(180deg,#5a3d73 0%,#c46c86 55%,#f5b78c 100%); display:flex; align-items:center; justify-content:center; }
        #${ROOM_MODAL_ID} .mr-days-thumb img { width:100%; height:100%; object-fit:cover; image-rendering:pixelated; display:block; }
        #${ROOM_MODAL_ID} .mr-days-thumb-ph { color:#fff5ec; font-size:11px; font-weight:600; text-align:center; line-height:1.4; padding:0 6px; text-shadow:0 1px 4px rgba(42,24,46,0.45); }
        #${ROOM_MODAL_ID} .mr-days-tag { position:absolute; bottom:4px; left:4px; background:rgba(39,24,42,0.72); color:#fff5ec; font-size:9.5px; padding:2px 6px; border-radius:6px; font-weight:600; line-height:1.2; }
        #${ROOM_MODAL_ID} .mr-days-right { flex:1; min-width:0; }
        #${ROOM_MODAL_ID} .mr-days-foot { display:flex; align-items:center; justify-content:space-between; gap:6px; margin-top:6px; }
        #${ROOM_MODAL_ID} .mr-days-sub { font-size:10.5px; color:#a29993; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

        /* 4. 角色设定页折叠分组美化 */
        .mouxi-acc-group { margin: 10px 12px; border-radius: 16px; background: #fff; border: 1px solid #e3e7eb; overflow: hidden; }
        .mouxi-acc-head { width: 100%; border: none; background: #fff; padding: 13px 15px; display: flex; align-items: center; justify-content: space-between; cursor: pointer; text-align: left; }
        .mouxi-acc-title { font-size: 14px; font-weight: 600; color: #2a3032; }
        .mouxi-acc-sub { font-size: 11px; color: #6c7782; margin-top: 2px; }
        .mouxi-acc-arrow { font-size: 12px; color: #9a908a; transition: transform 0.2s; }
        .mouxi-acc-group.open .mouxi-acc-arrow { transform: rotate(180deg); }
        .mouxi-acc-body { display: none; border-top: 1px solid rgba(45,38,34,0.06); padding: 4px 0 8px; }
        .mouxi-acc-group.open .mouxi-acc-body { display: block; }
        .mouxi-acc-body .kkt-group { margin: 0 !important; border-radius: 0 !important; box-shadow: none !important; }

        /* 5. API 设置页 3-Tab 分段整理（保留原 #f5f7f9 浅灰冷色底、白卡片、#cee4f1 保存按钮与全部表单 ID） */
        #api-settings-screen .mouxi-api-tabs {
            display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px;
            background: #e9edf1; padding: 4px; border-radius: 12px;
            margin: 0 0 12px 0; position: sticky; top: 0; z-index: 12;
        }
        #api-settings-screen .mouxi-api-tab {
            border: none; background: transparent; color: #59636e;
            font-size: 13px; font-weight: 500; padding: 8px 4px;
            border-radius: 9px; cursor: pointer; transition: all 0.16s ease;
            white-space: nowrap;
        }
        #api-settings-screen .mouxi-api-tab.active {
            background: #ffffff; color: #2a3032; font-weight: 600;
            box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
        }
        #api-settings-screen .mouxi-api-hidden { display: none !important; }
        #api-settings-screen #api-memory-settings.mouxi-legacy-hidden { display: none !important; }
        #api-settings-screen .mouxi-sec-hint {
            margin: 0 0 10px 0; padding: 8px 12px; border-radius: 10px;
            background: #edf5fa; border: 1px solid #d4e5f0;
            color: #355264; font-size: 12px; line-height: 1.45;
        }
        `;
        document.head.appendChild(style);
    }

    // === 1. 绑定顶栏「角色名字」点击进入专属空间（与 #char-status-btn 彻底隔离） ===
    function bindHeaderTitleTrigger() {
        const titleEl = document.getElementById('chat-room-title');

        if (!titleEl) return;
        titleEl.classList.toggle('mouxi-space-trigger', isPrivateChat());
        if (!titleEl.__mouxiSpaceBound) {
            titleEl.__mouxiSpaceBound = true;
            titleEl.addEventListener('click', (e) => {
                if (!isPrivateChat()) return;
                e.stopPropagation();
                openSpace(getActiveChatId());
            });
        }
    }

    // === 2. 「TA 的专属空间」聚合弹窗 ===
    function closeSpace() {
        const el = document.getElementById(ROOM_MODAL_ID);
        if (el) el.classList.remove('open');
    }

    function openSpace(charId) {
        ensureStyles();
        const cid = String(charId || getActiveChatId());
        const chat = getActiveChat(cid);
        const charName = chat?.remarkName || chat?.realName || 'TA';

        let el = document.getElementById(ROOM_MODAL_ID);
        if (!el) {
            el = document.createElement('div');
            el.id = ROOM_MODAL_ID;
            el.addEventListener('click', e => { if (e.target === el) closeSpace(); });
            document.body.appendChild(el);
        }

        const cycleMeta = window.MouxiCycleTracker?.getSummaryBadge?.(cid) || '记录生理期与双人心情';
        let musicMeta = '常驻红心歌单 · 角色歌单 · 听歌记录';
        try {
            let plCount = 0;
            let dist = '';
            let hasCfg = false;
            if (window.SharedMusicPlugin) {
                const cfg = window.SharedMusicPlugin.getCharConfig?.(cid);
                if (cfg) {
                    hasCfg = true;
                    plCount = Array.isArray(cfg.playlist) ? cfg.playlist.length : 0;
                }
                const liveDist = window.SharedMusicPlugin.estimateDistanceForChar?.(cid);
                if (liveDist) dist = liveDist;
            }
            if (!hasCfg || !dist) {
                const raw = localStorage.getItem('mouxi_shared_music_state');
                if (raw) {
                    const ms = JSON.parse(raw);
                    const cfg = ms?.charConfigs?.[cid];
                    if (cfg) {
                        hasCfg = true;
                        if (!plCount && Array.isArray(cfg.playlist)) plCount = cfg.playlist.length;
                        if (!dist) {
                            if (Number(cfg.estimatedKm) > 0) {
                                dist = `约 ${Math.max(0.1, Number(cfg.estimatedKm)).toFixed(1)} km`;
                            } else if (cfg.distance) {
                                dist = cfg.distance;
                            }
                        }
                    }
                }
            }
            if (hasCfg || dist) {
                musicMeta = `常驻 ${plCount} 首 · ${dist || '距离未知'}`;
            }
        } catch (e) {}

        el.innerHTML = `
        <div class="mr-sheet">
          <div class="mr-head">
            <button class="mr-close" id="mr-close-btn" type="button">返回聊天</button>
          </div>
          <div class="mr-body">
            <div class="mr-banner">
              <div class="mr-kicker">ROOM OF</div>
              <div class="mr-name"></div>
            </div>
            <div class="mr-grid">
              <button class="mr-days-card" id="mr-go-days" type="button">
                <div class="mr-days-thumb" id="mr-days-thumb"></div>
                <div class="mr-days-right">
                  <div class="mr-num">★ OUR DAYS</div>
                  <div class="mr-title">我们的日子 · 像素纸娃娃</div>
                  <div class="mr-meta" id="mr-days-summary"></div>
                  <div class="mr-days-foot">
                    <span class="mr-days-sub" id="mr-days-sub"></span>
                    <span class="mr-pill rose" style="margin:0;">打开 ›</span>
                  </div>
                </div>
              </button>
              <button class="mr-card wide" id="mr-go-cycle" type="button">
                <div style="flex:1;">
                  <div class="mr-num">I · CYCLE &amp; MOOD</div>
                  <div class="mr-title">生理期与双人心情日历</div>
                  <div class="mr-meta"></div>
                </div>
                <span class="mr-pill rose">打开日历 ›</span>
              </button>
              <button class="mr-card" id="mr-go-memory" type="button">
                <div>
                  <div class="mr-num">II</div>
                  <div class="mr-title">长期记忆</div>
                  <div class="mr-meta">保留原有记忆与联想网络，零改动直达</div>
                </div>
                <span class="mr-pill">打开 ›</span>
              </button>
              <button class="mr-card" id="mr-go-music" type="button">
                <div>
                  <div class="mr-num">III</div>
                  <div class="mr-title">一起听音乐</div>
                  <div class="mr-meta"></div>
                </div>
                <span class="mr-pill">听歌 ›</span>
              </button>
              <button class="mr-card wide" id="mr-go-food" type="button">
                <div style="flex:1;">
                  <div class="mr-num">IV · FOOD PICKER</div>
                  <div class="mr-title">选外卖 / 出去吃</div>
                  <div class="mr-meta" id="mr-food-summary"></div>
                </div>
                <span class="mr-pill">设置 ›</span>
              </button>
            </div>
          </div>
        </div>`;

        el.querySelector('#mr-close-btn').addEventListener('click', closeSpace);
        el.querySelector(".mr-name").textContent = charName + " 的专属空间";
        el.querySelector('#mr-go-cycle .mr-meta').textContent = cycleMeta;
        el.querySelector('#mr-go-music .mr-meta').textContent = musicMeta;
        const daysData = window.MouxiOurDays?.getCardData?.(cid) || { charName, days: null, marksCount: 0, place: '灯塔海岸', thumb: '' };
        const daysThumbEl = el.querySelector('#mr-days-thumb');
        if (daysThumbEl) {
            const tagText = daysData.days ? `第 ${daysData.days} 天` : '开启手账';
            daysThumbEl.innerHTML = (daysData.thumb
                ? `<img src="${daysData.thumb}" alt="合照预览">`
                : `<div class="mr-days-thumb-ph">♥<br>${daysData.place || '尚未记录'}</div>`)
                + `<span class="mr-days-tag">${tagText}</span>`;
        }
        const daysSumEl = el.querySelector('#mr-days-summary');
        if (daysSumEl) daysSumEl.textContent = `${daysData.place || '尚未记录'} · ${daysData.marksCount ?? 0} 枚锚点 · AI 自主布置`;
        const daysSubEl = el.querySelector('#mr-days-sub');
        if (daysSubEl) daysSubEl.textContent = `${daysData.charName || charName}专属手账`;
        el.querySelector('#mr-go-days')?.addEventListener('click', () => {
            closeSpace();
            if (window.MouxiOurDays?.openModal) window.MouxiOurDays.openModal(cid);
            else if (typeof showToast === 'function') showToast('我们的日子模块未加载');
        });
        el.querySelector('#mr-go-cycle').addEventListener('click', () => {
            closeSpace();
            window.MouxiCycleTracker?.openModal?.(cid);
        });
        el.querySelector('#mr-go-memory').addEventListener('click', () => {
            closeSpace();
            const btn = document.getElementById('long-term-memory-btn');
            if (btn) btn.click();
            else if (typeof memoryManagement !== 'undefined' && memoryManagement.open) memoryManagement.open(cid);
        });
        el.querySelector('#mr-go-music').addEventListener('click', () => {
            closeSpace();
            if (window.SharedMusicPlugin?.openScreen) window.SharedMusicPlugin.openScreen(cid);
            else if (window.MouxiSharedMusic?.openSheet) window.MouxiSharedMusic.openSheet(cid);
            else document.getElementById('mm-chat-entry')?.click();
        });
        el.querySelector('#mr-food-summary').textContent = window.MouxiFoodPicker?.getSummaryMeta?.() || '设置区域和预算';
        el.querySelector('#mr-go-food')?.addEventListener('click', () => {
            closeSpace();
            if (window.MouxiFoodPicker?.openSettingsModal) window.MouxiFoodPicker.openSettingsModal();
            else if (typeof showToast === 'function') showToast('选外卖模块未加载');
        });

        el.classList.add('open');
    }

    // === 3. + 号功能面板：去重并整理为纯 2 页滑动（无分类标签，仅底部 2 枚小圆点） ===
    function organizePlusPanel() {
        const panel = document.getElementById('panel-function-area');
        if (!panel) return;
        const grid = panel.querySelector('.expansion-grid');
        if (!grid) return;

        // Collect all items (including already-paginated slides if re-running)
        const allItems = Array.from(panel.querySelectorAll('.expansion-item'));
        if (!allItems.length) return;

        const visibleItems = [];
        allItems.forEach(item => {
            if (HIDDEN_IN_PLUS_IDS.has(item.id)) {
                item.classList.add('mouxi-hidden-in-plus');
            } else {
                item.classList.remove('mouxi-hidden-in-plus');
                visibleItems.push(item);
            }
        });

        // Order: put high-frequency chat actions on page 1 (8 items), rest on page 2
        const page1Order = ['regenerate-btn', 'regenerate-casual-btn', 'voice-message-btn', 'video-call-btn', 'photo-video-btn', 'image-recognition-btn', 'wallet-btn', 'avatar-poke-panel-btn'];
        visibleItems.sort((a, b) => {
            const ia = page1Order.indexOf(a.id);
            const ib = page1Order.indexOf(b.id);
            if (ia !== -1 && ib !== -1) return ia - ib;
            if (ia !== -1) return -1;
            if (ib !== -1) return 1;
            return 0;
        });

        const page1 = visibleItems.slice(0, 8);
        const page2 = visibleItems.slice(8);

        let wrap = panel.querySelector('.mouxi-two-page-wrap');
        if (!wrap) {
            wrap = document.createElement('div');
            wrap.className = 'mouxi-two-page-wrap';
            wrap.innerHTML = `<div class="mouxi-two-page-track"><div class="mouxi-two-page-slide" data-slide="0"></div><div class="mouxi-two-page-slide" data-slide="1"></div></div><div class="mouxi-two-page-dots"><button class="dot active" data-dot="0" type="button" aria-label="第1页"></button><button class="dot" data-dot="1" type="button" aria-label="第2页"></button></div>`;
            grid.style.display = 'none';
            panel.appendChild(wrap);

            const track = wrap.querySelector('.mouxi-two-page-track');
            const dots = wrap.querySelectorAll('.dot');
            track.addEventListener('scroll', () => {
                const idx = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
                dots.forEach((d, i) => d.classList.toggle('active', i === idx));
            }, { passive: true });
            dots.forEach((d, i) => d.addEventListener('click', () => {
                track.scrollTo({ left: i * track.clientWidth, behavior: 'smooth' });
            }));
        }

        const slides = wrap.querySelectorAll('.mouxi-two-page-slide');
        page1.forEach(item => slides[0].appendChild(item));
        page2.forEach(item => slides[1].appendChild(item));
    }

    // === 4. 角色设定页：原地包裹成 5 组折叠卡片 + 挂载生理期同步开关 ===
    function organizeChatSettings() {
        const screen = document.getElementById('chat-settings-screen');
        if (!screen || screen.dataset.mouxiOrganized === '1') {
            mountCycleSyncSettingCard();
            return;
        }
        const content = screen.querySelector('.content') || screen.querySelector('.settings-content') || screen;
        const groups = Array.from(content.querySelectorAll(':scope > .kkt-group, :scope > .feature-card, :scope > #auto-reply-settings-container'));
        if (groups.length < 3) {
            mountCycleSyncSettingCard();
            return;
        }
        screen.dataset.mouxiOrganized = '1';

        const buckets = [
            { title: '① 角色与人设', sub: '真名 · 备注 · 国籍/居住地 · 世界书 · 我的身份预设', open: true, nodes: [] },
            { title: '② 聊天与模型配置', sub: '记忆轮数 · 双语 · 回复条数 · 状态栏正则 · 专属模型', open: false, nodes: [] },
            { title: '③ 外观与素材', sub: '聊天背景 · 气泡样式 · 表情包分组', open: false, nodes: [] },
            { title: '④ 插件与联动开关', sub: 'TTS · 自动回复 · 闹钟日历 · 一起听 · 生理期同步', open: true, nodes: [] },
            { title: '⑤ 导出与管理', sub: '导出角色卡 · 长期记忆 · 归档', open: false, nodes: [] }
        ];

        groups.forEach(node => {
            const text = (node.textContent || '').trim();
            const id = node.id || '';
            if (id === 'auto-reply-settings-container' || /自动回复|闹钟|一起听|TTS|语音朗读|生理期/.test(text)) {
                buckets[3].nodes.push(node);
            } else if (/背景|气泡|表情包|外观|字体|时间戳/.test(text)) {
                buckets[2].nodes.push(node);
            } else if (/记忆轮数|双语|状态栏|正则|模型|API|思维链|提示词|回复条数/.test(text)) {
                buckets[1].nodes.push(node);
            } else if (/导出|清空|删除|归档/.test(text) && !/角色真名|角色人设/.test(text)) {
                buckets[4].nodes.push(node);
            } else {
                buckets[0].nodes.push(node);
            }
        });

        const anchor = groups[0];
        buckets.forEach((b, idx) => {
            if (!b.nodes.length && idx !== 3) return;
            const acc = document.createElement('div');
            acc.className = 'mouxi-acc-group' + (b.open ? ' open' : '');
            if (idx === 3) acc.id = 'mouxi-settings-plugins-group';
            acc.innerHTML = `
                <button class="mouxi-acc-head" type="button">
                    <div><div class="mouxi-acc-title">${b.title}</div><div class="mouxi-acc-sub">${b.sub}</div></div>
                    <span class="mouxi-acc-arrow">▼</span>
                </button>
                <div class="mouxi-acc-body"></div>`;
            const body = acc.querySelector('.mouxi-acc-body');
            b.nodes.forEach(n => body.appendChild(n));
            acc.querySelector('.mouxi-acc-head').addEventListener('click', () => acc.classList.toggle('open'));
            content.insertBefore(acc, anchor);
        });

        mountCycleSyncSettingCard();
    }

    function mountCycleSyncSettingCard() {
        const cid = getActiveChatId();
        if (!cid || !window.MouxiCycleTracker) return;
        const container = document.querySelector('#mouxi-settings-plugins-group .mouxi-acc-body')
            || document.getElementById('auto-reply-settings-container');
        if (!container) return;

        const cfg = window.MouxiCycleTracker.getCharConfig(cid);
        let card = document.getElementById('mouxi-cycle-char-setting-card');
        if (!card) {
            card = document.createElement('div');
            card.id = 'mouxi-cycle-char-setting-card';
            card.className = 'feature-card';
            card.style.cssText = 'margin:8px 12px;padding:10px 12px;border-radius:12px;background:#faf7f2;border:1px solid rgba(45,38,34,0.08);';
            container.appendChild(card);
        }
        card.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                <span style="font-size:13.5px;font-weight:600;color:#272220;">聊天中的日历</span>
                <button id="mouxi-open-cycle-from-set" type="button" style="border:none;background:#f9eaee;color:#9e4b5e;border-radius:999px;padding:3px 9px;font-size:11px;cursor:pointer;">打开日历 ›</button>
            </div>
            <div style="display:flex;gap:14px;font-size:12px;color:#555;">
                <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" id="mouxi-sync-user-cb" checked disabled> 我的记录已全局同步</label>
                <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" id="mouxi-sync-char-cb" ${cfg.syncChar ? 'checked' : ''}> 关联 TA 的日历</label>
            </div>`;
        card.querySelector('#mouxi-sync-user-cb').addEventListener('change', e => {
            window.MouxiCycleTracker.setCharSync(cid, { syncUser: e.target.checked });
        });
        card.querySelector('#mouxi-sync-char-cb').addEventListener('change', e => {
            window.MouxiCycleTracker.setCharSync(cid, { syncChar: e.target.checked });
        });
        card.querySelector('#mouxi-open-cycle-from-set').addEventListener('click', () => {
            window.MouxiCycleTracker.openModal(cid);
        });
    }

    // === 5. 主页「API 设置」页原地 3-Tab 分组（零改动表单 ID 与已填内容，统一副 API 勾选） ===
    function organizeApiSettings() {
        const screen = document.getElementById('api-settings-screen');
        const form = document.getElementById('api-form');
        if (!screen || !form) return;

        // 隐藏旧版重复的「长期记忆 API」折叠卡（DOM 节点保留防旧逻辑报错，已统一合并至副 API 勾选）
        const legacyMemFold = document.getElementById('api-memory-settings');
        if (legacyMemFold) legacyMemFold.classList.add('mouxi-legacy-hidden');

        if (screen.dataset.mouxiApiOrganized === '1') return;
        screen.dataset.mouxiApiOrganized = '1';

        const tabMap = {
            api: [
                form.querySelector('.api-primary-card'),
                document.getElementById('api-secondary-settings')
            ],
            chat: [
                document.getElementById('api-chat-settings'),
                document.getElementById('api-reply-settings'),
                document.getElementById('api-theater-settings')
            ],
            diag: [
                document.getElementById('api-voice-settings'),
                document.getElementById('mouxi-request-diagnostics'),
                document.getElementById('mouxi-performance')
            ]
        };

        const bar = document.createElement('div');
        bar.className = 'mouxi-api-tabs';
        bar.setAttribute('role', 'tablist');
        bar.innerHTML = `
            <button type="button" class="mouxi-api-tab active" data-api-tab="api" role="tab" aria-selected="true">主 / 副 API</button>
            <button type="button" class="mouxi-api-tab" data-api-tab="chat" role="tab" aria-selected="false">聊天与风格</button>
            <button type="button" class="mouxi-api-tab" data-api-tab="diag" role="tab" aria-selected="false">语音与诊断</button>
        `;
        form.insertBefore(bar, form.firstChild);

        // 在副 API 折叠卡内补一句清晰提示
        const secFold = document.getElementById('api-secondary-settings');
        if (secFold) {
            const sub = secFold.querySelector('.api-fold-description');
            if (sub) sub.textContent = '统一接管长期记忆、小剧场、通话、日记、查手机等辅助功能';
            // 若用户已启用副 API，默认展开方便勾选
            const secCb = document.getElementById('secondary-api-enabled');
            if (secCb && secCb.checked) secFold.open = true;
        }

        const switchTab = (key) => {
            bar.querySelectorAll('.mouxi-api-tab').forEach(btn => {
                const active = btn.dataset.apiTab === key;
                btn.classList.toggle('active', active);
                btn.setAttribute('aria-selected', String(active));
            });
            Object.entries(tabMap).forEach(([tabKey, nodes]) => {
                nodes.forEach(node => {
                    if (!node) return;
                    node.classList.toggle('mouxi-api-hidden', tabKey !== key);
                });
            });
        };

        bar.querySelectorAll('.mouxi-api-tab').forEach(btn => {
            btn.addEventListener('click', () => switchTab(btn.dataset.apiTab));
        });

        switchTab('api');
    }

    function hookAppLifecycle() {
        if (typeof window.openChatRoom === 'function' && !window.openChatRoom.__mouxiUiWrapped) {
            const origOpen = window.openChatRoom;
            const wrapped = function () {
                const ret = origOpen.apply(this, arguments);
                setTimeout(() => {
                    bindHeaderTitleTrigger();
                    organizePlusPanel();
                }, 60);
                return ret;
            };
            wrapped.__mouxiUiWrapped = true;
            window.openChatRoom = wrapped;
        }
        if (typeof window.injectChatSettingsHtml === 'function' && !window.injectChatSettingsHtml.__mouxiUiWrapped) {
            const origInject = window.injectChatSettingsHtml;
            const wrapped = function () {
                const ret = origInject.apply(this, arguments);
                setTimeout(organizeChatSettings, 120);
                return ret;
            };
            wrapped.__mouxiUiWrapped = true;
            window.injectChatSettingsHtml = wrapped;
        }
    }

    function init() {
        ensureStyles();
        const run = () => {
            hookAppLifecycle();
            bindHeaderTitleTrigger();
            organizePlusPanel();
            organizeApiSettings();
        };
        run();
        setTimeout(run, 900);
        setTimeout(run, 2500);
    }

    window.MouxiUiOrganizer = { openSpace, closeSpace, organizePlusPanel, organizeChatSettings, organizeApiSettings };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
