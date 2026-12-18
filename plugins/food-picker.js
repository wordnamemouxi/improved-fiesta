/**
 * Mouxi Food Picker Plugin (ins 极简风 · 仿真帮点外卖 + 出去吃探店双模式)
 * - 帮点外卖（5km 默认）：完全融入原有 [A为B下单了：...] 锯齿小票（.receipt-bubble），聊天界面零违和感；
 *   高德连通时静默拉取周边真实干净连锁店，连不上时由 AI 自然生成；点击小票本身弹出 ins 风底部抽屉跳转领券/淘宝闪购/美团比价，绝不碰付款。
 * - 出去吃推荐（2km 默认）：展示为 ins 极简探店名片（与帮点小票区分），点击跳转高德导航或复制店名。
 * - 隐私优先：定位仅留本地查周边公开门店，绝不向 AI 发送用户经纬度或家庭住址。
 */
(() => {
    'use strict';

    if (window.__mouxiFoodPickerLoaded) return;
    window.__mouxiFoodPickerLoaded = true;

    const LS_KEY = 'mouxi_food_picker_v1';
    const STYLE_ID = 'mouxi-food-picker-style';
    const MODAL_ID = 'mouxi-food-picker-modal';
    const SHEET_ID = 'mouxi-food-action-sheet';

    const KNOWN_CHAINS = [
        '麦当劳', '肯德基', 'KFC', '瑞幸', '霸王茶姬', '喜茶', '奈雪', '古茗', '茶百道',
        '库迪', '星巴克', '老乡鸡', '和府捞面', '塔斯汀', '萨莉亚', '南城香', '米村拌饭',
        '必胜客', '汉堡王', '赛百味', '达美乐', '永和大王', '真功夫', '乡村基', '大米先生',
        '吉野家', '味千拉面', '遇见小面', '陈香贵', '马记永', '张亮麻辣烫', '杨国福',
        '西贝', '费大厨', '太二', '绿茶', '外婆家', '海底捞', '呷哺呷哺', '凑凑',
        '麻六记', '袁记云饺', '喜家德', '紫燕百味鸡', '绝味', '煲仔皇', '鱼你在一起',
        '蜜雪冰城', '沪上阿姨', '爷爷不泡茶', '一点点', '乐乐茶', '茉莉奶白', '煲珠公',
        'Wagas', 'Manner', 'Tims', '棒约翰', '蓝蛙', '寿司郎', '争鲜', '摩打食堂',
        '池奈', '探鱼', '蛙来哒', '胖哥俩', '绿茶餐厅', '小菜园', '兰湘子',
        '超意兴', '谷田稻香', '曼玲粥', '三米粥铺', '嘉和一品', '庆丰包子', '巴比馒头',
        '夸父炸串', '正新鸡排', '华莱士', '德克士', 'CoCo都可', '书亦烧仙草', '益禾堂'
    ];

    const TAKEOUT_EXCLUDE_RE = /宴会|大酒店|农家乐|度假村|茶楼|会所|洗浴|KTV|酒吧|清吧/;
    const TAKEOUT_TRIGGER_RE = /(点外卖|帮我点|帮点|选外卖|点个外卖|点份外卖|点奶茶|点咖啡|买点吃的|叫外卖|外卖吃啥|外卖吃什么|点点吃的|给我点|想点.{0,6}(吃|喝|外卖|奶茶|咖啡|夜宵|午饭|晚饭|早饭))/;
    const DINEOUT_TRIGGER_RE = /(出去吃|去哪吃|去哪儿吃|吃什么好|不知道吃啥|不知道吃什么|附近吃啥|附近吃什么|挑家店|找家店|推荐一家店|推荐个店|下馆子|堂食|出去觅食|去外面吃)/;

    const DEFAULT_STATE = {
        autoTrigger: true,
        city: '',
        areaLabel: '',
        localLat: null,
        localLng: null,
        amapKey: '',
        amapProxyBase: '',
        takeoutRadiusKm: 5,
        dineoutRadiusKm: 2,
        budgetMin: 18,
        budgetMax: 38,
        preferChain: true,
        minRating: 4.2,
        tasteNotes: '',
        whitelist: '',
        blacklist: ''
    };

    let state = loadState();
    let cachedStores = { key: '', ts: 0, list: [] };
    let oneShotMode = null;

    function loadState() {
        try {
            const raw = localStorage.getItem(LS_KEY);
            if (!raw) return { ...DEFAULT_STATE };
            const parsed = JSON.parse(raw);
            return { ...DEFAULT_STATE, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
        } catch {
            return { ...DEFAULT_STATE };
        }
    }

    function saveState() {
        try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch {}
    }

    function exportBackupState() {
        return { ...state, localLat: null, localLng: null };
    }

    function importBackupState(data) {
        if (!data || typeof data !== 'object') return;
        state = {
            ...DEFAULT_STATE,
            ...state,
            ...data,
            localLat: state.localLat ?? null,
            localLng: state.localLng ?? null
        };
        saveState();
    }

    function esc(s) {
        return String(s ?? '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function notify(msg) {
        if (typeof showToast === 'function') showToast(msg);
        else console.log('[FoodPicker]', msg);
    }

    function parseListText(str) {
        return String(str || '').split(/[,，、\n;；]+/).map(s => s.trim()).filter(Boolean);
    }

    function isKnownChain(name) {
        const lower = String(name || '').toLowerCase();
        const wl = parseListText(state.whitelist).map(s => s.toLowerCase());
        if (wl.some(k => lower.includes(k))) return true;
        return KNOWN_CHAINS.some(brand => lower.includes(brand.toLowerCase()));
    }

    function isBlacklisted(name) {
        const lower = String(name || '').toLowerCase();
        return parseListText(state.blacklist).map(s => s.toLowerCase()).some(k => lower.includes(k));
    }

    function detectFoodIntent(text) {
        if (oneShotMode) {
            const m = oneShotMode;
            oneShotMode = null;
            return m;
        }
        if (!state.autoTrigger) return null;
        const t = String(text || '').trim();
        if (!t || t.length > 160) return null;
        if (TAKEOUT_TRIGGER_RE.test(t)) return 'takeout';
        if (DINEOUT_TRIGGER_RE.test(t)) return 'dineout';
        return null;
    }

    function getAmapBase() {
        const custom = String(state.amapProxyBase || '').trim().replace(/\/+$/, '');
        return custom || 'https://restapi.amap.com';
    }

    async function resolveLocalCoords() {
        if (Number.isFinite(Number(state.localLat)) && Number.isFinite(Number(state.localLng)) && state.localLat && state.localLng) {
            return { lat: Number(state.localLat), lng: Number(state.localLng) };
        }
        const key = String(state.amapKey || '').trim();
        const addr = `${state.city || ''}${state.areaLabel || ''}`.trim();
        if (!key || !addr) return null;
        try {
            const url = `${getAmapBase()}/v3/geocode/geo?key=${encodeURIComponent(key)}&address=${encodeURIComponent(addr)}${state.city ? '&city=' + encodeURIComponent(state.city) : ''}`;
            const resp = await fetch(url);
            const data = await resp.json();
            const loc = data?.geocodes?.[0]?.location;
            if (loc && loc.includes(',')) {
                const [lngStr, latStr] = loc.split(',');
                const lng = parseFloat(lngStr), lat = parseFloat(latStr);
                if (Number.isFinite(lat) && Number.isFinite(lng)) {
                    state.localLat = lat;
                    state.localLng = lng;
                    saveState();
                    return { lat, lng };
                }
            }
        } catch (e) {
            console.warn('[FoodPicker] geocode failed:', e);
        }
        return null;
    }

    async function fetchNearbyStores(mode, forceRefresh = false) {
        const radiusKm = mode === 'takeout'
            ? Math.max(0.5, Math.min(15, Number(state.takeoutRadiusKm) || 5))
            : Math.max(0.5, Math.min(10, Number(state.dineoutRadiusKm) || 2));
        const radiusM = Math.round(radiusKm * 1000);
        const key = String(state.amapKey || '').trim();

        const cacheKey = `${mode}:${radiusM}:${state.localLat || ''}:${state.localLng || ''}:${state.city}:${state.areaLabel}:${state.preferChain}:${state.minRating}`;
        if (!forceRefresh && cachedStores.key === cacheKey && Date.now() - cachedStores.ts < 10 * 60 * 1000 && cachedStores.list.length) {
            return { live: true, list: cachedStores.list };
        }

        const coords = await resolveLocalCoords();
        if (!key || !coords) {
            return { live: false, list: [] };
        }

        try {
            const base = getAmapBase();
            const locationParam = `${coords.lng.toFixed(6)},${coords.lat.toFixed(6)}`;
            const types = mode === 'takeout'
                ? '050100|050300|050500|050600|050700|050800|050900'
                : '050100|050200|050300|050500|050600|050700|050800|050900';

            const url = `${base}/v3/place/around?key=${encodeURIComponent(key)}&location=${encodeURIComponent(locationParam)}&types=${encodeURIComponent(types)}&radius=${radiusM}&offset=25&page=1&extensions=all&sortrule=weight`;
            const resp = await fetch(url);
            const data = await resp.json();
            if (data?.status !== '1' || !Array.isArray(data?.pois)) {
                return { live: false, list: [] };
            }

            const minRating = Number(state.minRating) || 0;
            const maxBudget = Math.max(10, Number(state.budgetMax) || 40);
            const wl = parseListText(state.whitelist).map(s => s.toLowerCase());

            const normalized = data.pois.map(p => {
                const name = String(p.name || '').trim();
                const ratingRaw = p.biz_ext?.rating;
                const rating = ratingRaw && !Array.isArray(ratingRaw) && !isNaN(parseFloat(ratingRaw)) ? parseFloat(ratingRaw) : null;
                const costRaw = p.biz_ext?.cost;
                const cost = costRaw && !Array.isArray(costRaw) && !isNaN(parseFloat(costRaw)) ? Math.round(parseFloat(costRaw)) : null;
                const addr = typeof p.address === 'string' ? p.address : (Array.isArray(p.address) ? p.address.join('') : '');
                const district = [p.adname, addr].filter(Boolean).join(' ');
                const category = String(p.type || '').split(';').slice(-2).join('/') || '餐饮';
                const chain = isKnownChain(name);
                const inWhitelist = wl.some(w => name.toLowerCase().includes(w));
                return { name, category, address: district || '附近门店', rating, cost, chain, inWhitelist };
            }).filter(item => {
                if (!item.name || isBlacklisted(item.name)) return false;
                if (mode === 'takeout' && !item.inWhitelist && TAKEOUT_EXCLUDE_RE.test(item.name + item.category)) return false;
                if (item.rating !== null && item.rating < minRating && !item.inWhitelist) return false;
                const costCeiling = mode === 'takeout' ? Math.max(maxBudget * 1.9, maxBudget + 30) : Math.max(maxBudget * 1.6, maxBudget + 35);
                if (item.cost !== null && item.cost > costCeiling && !item.inWhitelist) return false;
                return true;
            });

            normalized.sort((a, b) => {
                if (a.inWhitelist !== b.inWhitelist) return a.inWhitelist ? -1 : 1;
                if (state.preferChain && a.chain !== b.chain) return a.chain ? -1 : 1;
                return (b.rating || 4.0) - (a.rating || 4.0);
            });

            const finalList = normalized.slice(0, 14);
            if (finalList.length) {
                cachedStores = { key: cacheKey, ts: Date.now(), list: finalList };
                return { live: true, list: finalList };
            }
            return { live: false, list: [] };
        } catch (e) {
            console.warn('[FoodPicker] fetchNearbyStores error:', e);
            return { live: false, list: [] };
        }
    }

    function extractLastUserText(historySlice) {
        if (!Array.isArray(historySlice)) return '';
        for (let i = historySlice.length - 1; i >= 0; i--) {
            const m = historySlice[i];
            if (m && m.role === 'user') return String(m.content || m.text || '');
        }
        return '';
    }

    /**
     * 主聊天调用钩子：平时返回空字符串，零打扰；
     * - 帮点外卖模式：直接让 AI 使用原有仿真小票格式 [角色名为你下单了：店名·骑手配送|券后价|菜品 x1]，
     *   连上高德时喂周边真实干净连锁店，连不上时由 AI 按预算/偏好自然生成。
     * - 出去吃推荐模式：使用 [FOOD_ORDER:dineout|店名|招牌菜1, 招牌菜2|人均|券后|推荐理由|评分|门店地址] 渲染探店名片。
     */
    async function prepareChatContext(chat, historySlice) {
        const lastText = extractLastUserText(historySlice);
        const mode = detectFoodIntent(lastText);
        if (!mode) return '';

        const { live, list } = await fetchNearbyStores(mode);
        const minB = Number(state.budgetMin) || 18;
        const maxB = Number(state.budgetMax) || 38;
        const charName = chat?.realName || '角色';
        const myName = chat?.myName || '你';
        const tasteLine = state.tasteNotes ? `- 口味/忌口：${state.tasteNotes}\n` : '';
        const wlLine = state.whitelist ? `- 常吃偏好门店：${state.whitelist}\n` : '';

        const storeSection = live && list.length
            ? `- 周边公开门店参考（仅公开门店信息，不含用户位置）：\n` + list.map((s, idx) => [
                `${idx + 1}. ${s.name}`,
                s.chain ? '[连锁]' : '',
                s.category ? `品类:${s.category}` : '',
                s.rating ? `评分:${s.rating}` : '',
                s.cost ? `人均:¥${s.cost}` : '',
                s.address ? `地址:${s.address}` : ''
            ].filter(Boolean).join(' | ')).join('\n')
            : `- 当前未连接周边门店数据：请你结合常见干净的知名连锁品牌与用户偏好，自然挑选一家合适的店与菜品。`;

        if (mode === 'takeout') {
            return `<food_picker_context>
【本轮无感帮点外卖辅助 · 仅本轮有效 · 保持沉浸式角色扮演，切勿提及系统或列表】
- 优惠后目标预算：¥${minB} ~ ¥${maxB}（搭配菜品按领券/满减后预估实付价控制在此范围内）
- 选店原则：优先干净卫生的知名连锁店和高评分店。
${tasteLine}${wlLine}${storeSection}
- 输出方式（极重要·融入原有下单小票）：像真的帮对方点好外卖一样自然聊天，并使用系统原本的下单格式单独发一条小票（配送方式处写“店名·骑手配送”，总价只写券后预估数字）：
  [${charName}为${myName}下单了：店名·骑手配送|券后预估数字|菜品1 x1, 菜品2 x1]
</food_picker_context>`;
        }

        return `<food_picker_context>
【本轮无感探店推荐辅助 · 仅本轮有效 · 保持角色人设自然聊天，切勿提及系统或列表】
- 场景：出去吃 / 堂食推荐（2km 内近距离优先）
- 目标预算：人均约 ¥${minB} ~ ¥${maxB}
- 选店原则：优先环境干净的连锁正餐或高评分店。
${tasteLine}${wlLine}${storeSection}
- 输出方式：自然回复并在回复中附上一条探店名片指令（字段用 | 分隔，价格只写数字）：
  [FOOD_ORDER:dineout|店名|招牌菜1, 招牌菜2|人均数字|人均数字|一句话推荐理由|评分|门店地址]
</food_picker_context>`;
    }

    function copyTextQuiet(text) {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).catch(() => {});
                return;
            }
        } catch {}
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
        } catch {}
    }

    function isAndroidEnv() {
        return /Android/i.test(navigator.userAgent || '') || !!window.MouxiAndroid;
    }

    function openExternalUrl(primaryUrl, fallbackUrl, copyKeyword, toastMsg) {
        if (copyKeyword) copyTextQuiet(copyKeyword);
        if (toastMsg) notify(toastMsg);

        if (isAndroidEnv() && primaryUrl) {
            window.location.href = primaryUrl;
            if (fallbackUrl && fallbackUrl !== primaryUrl) {
                setTimeout(() => {
                    if (document.visibilityState === 'visible') {
                        window.open(fallbackUrl, '_blank', 'noopener');
                    }
                }, 1400);
            }
        } else {
            window.open(fallbackUrl || primaryUrl, '_blank', 'noopener');
        }
    }

    function jumpToPlatform(platform, keyword, address) {
        const kw = String(keyword || '').trim();
        const encKw = encodeURIComponent(kw);
        if (platform === 'taobao') {
            openExternalUrl(`eleme://search?keyword=${encKw}`, `https://s.taobao.com/search?q=${encKw}`, kw, `已复制「${kw}」，正在前往淘宝闪购…`);
        } else if (platform === 'meituan') {
            openExternalUrl(`imeituan://www.meituan.com/search?q=${encKw}`, `https://h5.waimai.meituan.com/waimai/mindex/home`, kw, `已复制「${kw}」，正在前往美团比价…`);
        } else if (platform === 'tb-coupon') {
            openExternalUrl('eleme://home', 'https://h5.ele.me/', kw, '正在打开淘宝闪购 / 饿了么领红包…');
        } else if (platform === 'mt-coupon') {
            openExternalUrl('imeituan://www.meituan.com/waimai/home', 'https://h5.waimai.meituan.com/waimai/mindex/home', kw, '正在打开美团外卖天天神券…');
        } else if (platform === 'amap') {
            const q = encodeURIComponent([kw, address].filter(Boolean).join(' '));
            openExternalUrl(`https://uri.amap.com/search?keyword=${q}`, `https://uri.amap.com/search?keyword=${q}`, kw, `正在打开高德地图查看「${kw}」…`);
        }
    }

    /**
     * 点击仿真小票后，从底部滑出的极简 ins 风跳转抽屉（聊天流里完全不露馅）
     */
    function openOrderJumpSheet(storeOrKeyword, itemsSummary, priceStr) {
        ensureStyles();
        const old = document.getElementById(SHEET_ID);
        if (old) old.remove();

        const kw = String(storeOrKeyword || '').trim() || '外卖';
        const overlay = document.createElement('div');
        overlay.id = SHEET_ID;
        overlay.className = 'mfp-sheet-overlay open';
        overlay.innerHTML = `
            <div class="mfp-action-sheet">
                <div class="mfp-sheet-handle"></div>
                <div class="mfp-as-kicker">REAL ORDER · 去真实下单</div>
                <div class="mfp-as-title">${esc(kw)}</div>
                ${itemsSummary ? `<div class="mfp-as-sub">${esc(itemsSummary)}${priceStr ? ` · 预估 ¥${esc(priceStr)}` : ''}</div>` : ''}
                <div class="mfp-as-list">
                    <button type="button" class="mfp-as-btn dark" data-act="taobao">去淘宝闪购下单（自动复制店名）</button>
                    <button type="button" class="mfp-as-btn" data-act="meituan">去美团外卖比价</button>
                    <div class="mfp-as-row2">
                        <button type="button" class="mfp-as-btn rose" data-act="tb-coupon">领淘宝闪购红包</button>
                        <button type="button" class="mfp-as-btn rose" data-act="mt-coupon">领美团天天神券</button>
                    </div>
                    <button type="button" class="mfp-as-btn ghost" data-act="copy">仅复制店名 / 菜品</button>
                </div>
            </div>
        `;
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) { overlay.remove(); return; }
            const btn = e.target.closest('button[data-act]');
            if (!btn) return;
            const act = btn.dataset.act;
            overlay.remove();
            if (act === 'copy') {
                copyTextQuiet(kw);
                notify(`已复制「${kw}」`);
            } else {
                jumpToPlatform(act, kw, '');
            }
        });
        document.body.appendChild(overlay);
    }

    /**
     * 增强原有 UwU MART 仿真小票（.receipt-bubble）：
     * 外观 100% 保持原本真实的锯齿热敏小票，不加任何破坏沉浸感的按钮；
     * 仅让整张小票可点击（若配送方式带“店名·骑手配送”，顺手把店名展示在品牌位更仿真），点一下弹出 ins 跳转抽屉。
     */
    function enhanceLegacyReceipt(bubbleEl, itemsStr) {
        if (!bubbleEl || bubbleEl.dataset.mfpBound === '1') return;
        bubbleEl.dataset.mfpBound = '1';
        bubbleEl.style.cursor = 'pointer';

        // 从配送信息里提取真实店名（如 "老乡鸡·骑手配送"）
        const deliverySpan = bubbleEl.querySelector('.receipt-delivery-info span:first-child');
        const deliveryTxt = (deliverySpan?.textContent || '').trim();
        let storeName = '';
        if (deliveryTxt.includes('·')) {
            const segs = deliveryTxt.split('·').map(s => s.trim()).filter(Boolean);
            if (segs.length >= 2) {
                storeName = segs[0];
                // 把仿真小票顶部 brand 替换成真实店名，配送栏保留干净的"骑手配送"
                const brandEl = bubbleEl.querySelector('.receipt-brand');
                if (brandEl) brandEl.textContent = storeName;
                if (deliverySpan) deliverySpan.textContent = segs.slice(1).join(' · ');
            }
        }
        const firstItem = String(itemsStr || '').split(/[,，]/)[0].replace(/\s*[x×]\d+$/i, '').trim();
        const searchKw = storeName || firstItem || '外卖';
        const priceTxt = (bubbleEl.querySelector('.receipt-total-price')?.textContent || '').replace(/[^\d.]/g, '');

        bubbleEl.addEventListener('click', (e) => {
            // 自提未核销订单保留原自提逻辑，不抢点击
            if (bubbleEl.querySelector('.receipt-pickup-code')) return;
            e.stopPropagation();
            openOrderJumpSheet(searchKw, itemsStr, priceTxt);
        });
    }

    /**
     * 渲染 [FOOD_ORDER:...] 消息：
     * - dineout：ins 极简探店推荐名片（与帮点小票明确区分）
     * - takeout（兼容旧消息）：直接按原 .receipt-bubble 仿真小票渲染，点击弹出 ins 跳转抽屉
     */
    function renderOrderBubble(mode, payloadStr, timestamp, fullRawContent) {
        ensureStyles();
        const parts = String(payloadStr || '').split('|').map(s => s.trim());
        const storeName = parts[0] || '精选门店';
        const itemsStr = parts[1] || '招牌推荐';
        const origPrice = (parts[2] || '').replace(/[^\d.]/g, '');
        const finalPrice = (parts[3] || origPrice || '').replace(/[^\d.]/g, '');
        const reason = parts[4] || '';
        const rating = parts[5] || '';
        const address = parts[6] || '';

        const wrap = document.createElement('div');
        wrap.className = 'mfp-bubble-wrap';

        if (fullRawContent) {
            const cleaned = String(fullRawContent).replace(/\[FOOD_ORDER:(?:takeout|dineout)\|[^\]]+\]/g, '').trim();
            if (cleaned) {
                const textDiv = document.createElement('div');
                textDiv.className = 'mfp-lead-text';
                textDiv.textContent = cleaned;
                wrap.appendChild(textDiv);
            }
        }

        if (mode === 'takeout') {
            // 兼容旧标签：渲染为原生仿真锯齿小票，点击弹跳转抽屉
            const now = new Date(timestamp || Date.now());
            const pad = n => String(n).padStart(2, '0');
            const orderId = `NO.${now.getTime().toString().slice(-8)}`;
            const dateStr = `${now.getMonth() + 1}/${now.getDate()} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
            const items = itemsStr.split(/[,，、]\s*/).filter(Boolean).map(s => {
                const m = s.match(/(.+?)\s*[x×](\d+)$/i);
                return m ? { name: m[1].trim(), qty: m[2] } : { name: s.trim(), qty: '1' };
            });
            const rcpt = document.createElement('div');
            rcpt.className = 'receipt-bubble';
            rcpt.style.cursor = 'pointer';
            rcpt.innerHTML = `
                <div class="receipt-header">
                    <div class="receipt-brand">${esc(storeName)}</div>
                    <div class="receipt-id">${orderId}</div>
                </div>
                <div class="receipt-items">
                    ${items.map(it => `<div class="receipt-item-row"><span class="receipt-item-name">${esc(it.name)}</span><span class="receipt-dots"></span><span class="receipt-item-qty">x${esc(it.qty)}</span></div>`).join('')}
                </div>
                <div class="receipt-total-section">
                    <span class="receipt-total-price">¥${esc(finalPrice || '0')}</span>
                </div>
                <div class="receipt-footer">
                    <div class="receipt-delivery-info"><span>骑手配送</span><span>${dateStr}</span></div>
                </div>
            `;
            rcpt.addEventListener('click', (e) => {
                e.stopPropagation();
                openOrderJumpSheet(storeName, itemsStr, finalPrice);
            });
            wrap.appendChild(rcpt);
            return wrap;
        }

        // dineout：ins 极简探店推荐名片
        const dishes = itemsStr.split(/[,，、]\s*/).filter(Boolean).slice(0, 4);
        const card = document.createElement('div');
        card.className = 'mfp-ins-place';
        card.innerHTML = `
            <div class="mfp-place-top">
                <span class="mfp-place-kicker">PLACE PICK · ${esc(state.dineoutRadiusKm || 2)}KM</span>
                ${rating ? `<span class="mfp-place-rate">★ ${esc(rating)}</span>` : ''}
            </div>
            <div class="mfp-place-name">${esc(storeName)}</div>
            <div class="mfp-place-meta">${esc(address || '附近门店')}${finalPrice ? ` · 人均约 ¥${esc(finalPrice)}` : ''}</div>
            <div class="mfp-place-tags">
                ${isKnownChain(storeName) ? '<span class="mfp-place-tag">连锁优选</span>' : ''}
                ${dishes.map(d => `<span class="mfp-place-tag">${esc(d)}</span>`).join('')}
            </div>
            ${reason ? `<div class="mfp-place-quote">${esc(reason)}</div>` : ''}
            <div class="mfp-place-foot">
                <button type="button" class="mfp-ins-btn dark" data-act="amap">高德导航</button>
                <button type="button" class="mfp-ins-btn" data-act="copy">复制店名</button>
            </div>
        `;
        card.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-act]');
            if (!btn) return;
            e.stopPropagation();
            if (btn.dataset.act === 'amap') jumpToPlatform('amap', storeName, address);
            else if (btn.dataset.act === 'copy') {
                copyTextQuiet(storeName);
                notify(`已复制店名「${storeName}」`);
            }
        });
        wrap.appendChild(card);
        return wrap;
    }

    /**
     * ins 极简暖纸白设置抽屉
     */
    function openSettingsModal() {
        ensureStyles();
        let modal = document.getElementById(MODAL_ID);
        if (!modal) {
            modal = document.createElement('div');
            modal.id = MODAL_ID;
            modal.className = 'mfp-modal-backdrop';
            modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('open'); });
            document.body.appendChild(modal);
        }

        const hasCoords = !!(state.localLat && state.localLng);
        modal.innerHTML = `
            <div class="mfp-ins-modal">
                <div class="mfp-ins-mhead">
                    <div>
                        <div class="mfp-eyebrow">FOOD PICKER</div>
                        <div class="mfp-mh2">选外卖 / 出去吃</div>
                        <div class="mfp-msub">帮点无缝融入小票，点击小票跳真实下单；定位仅留本地。</div>
                    </div>
                    <button type="button" class="mfp-mclose" id="mfp-close">✕</button>
                </div>

                <div class="mfp-ins-mbody">
                    <div class="mfp-inline-msg" id="mfp-msg" style="display:none;"></div>

                    <div class="mfp-ins-group">
                        <div class="mfp-ins-row">
                            <div class="mfp-ins-col">
                                <div class="mfp-ilabel">聊天关键词无感触发</div>
                                <div class="mfp-idesc">提到帮点外卖或推荐去哪吃时静默生效</div>
                            </div>
                            <label class="mfp-switch"><input type="checkbox" id="mfp-auto" ${state.autoTrigger ? 'checked' : ''} /><span class="mfp-slider"></span></label>
                        </div>
                        <div class="mfp-ins-row">
                            <div class="mfp-ins-col">
                                <div class="mfp-ilabel">优先知名连锁店</div>
                                <div class="mfp-idesc">优先干净卫生的连锁与高评分门店</div>
                            </div>
                            <label class="mfp-switch"><input type="checkbox" id="mfp-chain" ${state.preferChain ? 'checked' : ''} /><span class="mfp-slider"></span></label>
                        </div>
                    </div>

                    <div class="mfp-ins-group">
                        <div class="mfp-ins-row">
                            <div class="mfp-ilabel">城市</div>
                            <input id="mfp-city" class="mfp-iinput" placeholder="如：上海" value="${esc(state.city)}" />
                        </div>
                        <div class="mfp-ins-row">
                            <div class="mfp-ilabel">常点商圈</div>
                            <input id="mfp-area" class="mfp-iinput" placeholder="商圈或地铁站" value="${esc(state.areaLabel)}" />
                        </div>
                        <div class="mfp-chip-bar">
                            <button type="button" class="mfp-chip-btn" id="mfp-gps-btn">${hasCoords ? '已缓存模糊定位 · 更新' : '获取模糊定位'}</button>
                            <button type="button" class="mfp-chip-btn subtle" id="mfp-clear-gps">清除坐标</button>
                        </div>
                    </div>

                    <div class="mfp-ins-group">
                        <div class="mfp-ins-row">
                            <div class="mfp-ilabel">券后预算 (¥)</div>
                            <div class="mfp-pair">
                                <input id="mfp-bmin" type="number" class="mfp-num-pill" value="${esc(state.budgetMin)}" />
                                <span class="mfp-sep">—</span>
                                <input id="mfp-bmax" type="number" class="mfp-num-pill" value="${esc(state.budgetMax)}" />
                            </div>
                        </div>
                        <div class="mfp-ins-row">
                            <div class="mfp-ilabel">搜索半径 (km)</div>
                            <div class="mfp-pair">
                                <span class="mfp-sep">外卖</span>
                                <input id="mfp-r-takeout" type="number" step="0.5" class="mfp-num-pill" value="${esc(state.takeoutRadiusKm)}" />
                                <span class="mfp-sep">堂食</span>
                                <input id="mfp-r-dineout" type="number" step="0.5" class="mfp-num-pill" value="${esc(state.dineoutRadiusKm)}" />
                            </div>
                        </div>
                        <div class="mfp-ins-row">
                            <div class="mfp-ilabel">口味忌口</div>
                            <input id="mfp-taste" class="mfp-iinput" placeholder="如：不辣、清淡" value="${esc(state.tasteNotes)}" />
                        </div>
                    </div>

                    <div class="mfp-ins-group">
                        <button type="button" class="mfp-fold-head" id="mfp-fold-btn">
                            <span>高德 Key · 白黑名单 · 测试查店</span>
                            <span id="mfp-fold-arrow">展开 ›</span>
                        </button>
                        <div class="mfp-fold-body" id="mfp-fold-body">
                            <div class="mfp-ins-row">
                                <div class="mfp-ilabel">高德 Web Key</div>
                                <input id="mfp-amap-key" class="mfp-iinput" type="password" placeholder="填 Web服务 Key" value="${esc(state.amapKey)}" />
                            </div>
                            <div class="mfp-ins-row">
                                <div class="mfp-ilabel">VPS 代理（可选）</div>
                                <input id="mfp-amap-proxy" class="mfp-iinput" placeholder="留空直连高德" value="${esc(state.amapProxyBase)}" />
                            </div>
                            <div class="mfp-ins-row">
                                <div class="mfp-ilabel">最低评分</div>
                                <input id="mfp-rating" type="number" step="0.1" min="0" max="5" class="mfp-num-pill" value="${esc(state.minRating)}" />
                            </div>
                            <div class="mfp-ins-row">
                                <input id="mfp-wl" class="mfp-full-input" placeholder="常吃白名单（逗号分隔，如：老乡鸡, 萨莉亚）" value="${esc(state.whitelist)}" />
                            </div>
                            <div class="mfp-ins-row">
                                <input id="mfp-bl" class="mfp-full-input" placeholder="避雷黑名单（逗号分隔，自动排除）" value="${esc(state.blacklist)}" />
                            </div>
                            <div class="mfp-chip-bar">
                                <button type="button" class="mfp-chip-btn" id="mfp-test-takeout">测试外卖店</button>
                                <button type="button" class="mfp-chip-btn" id="mfp-test-dineout">测试堂食店</button>
                            </div>
                            <div class="mfp-preview-list" id="mfp-preview"></div>
                        </div>
                    </div>
                </div>

                <div class="mfp-ins-mfoot">
                    <button type="button" class="mfp-save-btn" id="mfp-save">保存设置</button>
                </div>
            </div>
        `;

        const showBanner = (txt) => {
            const b = modal.querySelector('#mfp-msg');
            if (!b) return;
            b.textContent = txt;
            b.style.display = 'block';
        };

        const collectForm = () => {
            const oldArea = `${state.city}|${state.areaLabel}`;
            state.autoTrigger = !!modal.querySelector('#mfp-auto').checked;
            state.preferChain = !!modal.querySelector('#mfp-chain').checked;
            state.city = modal.querySelector('#mfp-city').value.trim();
            state.areaLabel = modal.querySelector('#mfp-area').value.trim();
            if (`${state.city}|${state.areaLabel}` !== oldArea) {
                state.localLat = null;
                state.localLng = null;
            }
            state.budgetMin = Math.max(1, Number(modal.querySelector('#mfp-bmin').value) || 18);
            state.budgetMax = Math.max(state.budgetMin, Number(modal.querySelector('#mfp-bmax').value) || 38);
            state.takeoutRadiusKm = Math.max(0.5, Number(modal.querySelector('#mfp-r-takeout').value) || 5);
            state.dineoutRadiusKm = Math.max(0.5, Number(modal.querySelector('#mfp-r-dineout').value) || 2);
            state.tasteNotes = modal.querySelector('#mfp-taste').value.trim();
            state.amapKey = modal.querySelector('#mfp-amap-key').value.trim();
            state.amapProxyBase = modal.querySelector('#mfp-amap-proxy').value.trim();
            state.minRating = Math.max(0, Math.min(5, Number(modal.querySelector('#mfp-rating').value) || 0));
            state.whitelist = modal.querySelector('#mfp-wl').value.trim();
            state.blacklist = modal.querySelector('#mfp-bl').value.trim();
            saveState();
        };

        modal.querySelector('#mfp-close').addEventListener('click', () => modal.classList.remove('open'));
        modal.querySelector('#mfp-fold-btn').addEventListener('click', () => {
            const body = modal.querySelector('#mfp-fold-body');
            const arrow = modal.querySelector('#mfp-fold-arrow');
            const open = body.classList.toggle('open');
            arrow.textContent = open ? '收起 ▾' : '展开 ›';
        });

        modal.querySelector('#mfp-save').addEventListener('click', () => {
            collectForm();
            cachedStores = { key: '', ts: 0, list: [] };
            showBanner('已保存，日常聊天提到点外卖或出去吃会自动生效');
            notify('选外卖设置已保存');
        });

        modal.querySelector('#mfp-gps-btn').addEventListener('click', () => {
            if (!navigator.geolocation) {
                showBanner('当前环境不支持自动定位，填城市和商圈即可');
                return;
            }
            showBanner('正在本地获取模糊定位…');
            navigator.geolocation.getCurrentPosition(
                (pos) => {
                    state.localLat = Math.round(pos.coords.latitude * 1000) / 1000;
                    state.localLng = Math.round(pos.coords.longitude * 1000) / 1000;
                    saveState();
                    modal.querySelector('#mfp-gps-btn').textContent = '已缓存模糊定位 · 更新';
                    showBanner('模糊定位已保存在本地，绝不发给 AI');
                },
                () => showBanner('未获取定位权限，填城市与商圈同样可用'),
                { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 }
            );
        });

        modal.querySelector('#mfp-clear-gps').addEventListener('click', () => {
            state.localLat = null;
            state.localLng = null;
            saveState();
            modal.querySelector('#mfp-gps-btn').textContent = '获取模糊定位';
            showBanner('已清除本地坐标');
        });

        const runTest = async (mode) => {
            collectForm();
            const box = modal.querySelector('#mfp-preview');
            box.innerHTML = '<div class="mfp-idesc" style="padding:4px 0;">正在拉取周边门店…</div>';
            const { live, list } = await fetchNearbyStores(mode, true);
            if (!live || !list.length) {
                box.innerHTML = '<div class="mfp-idesc" style="padding:4px 0;">未连上高德数据（请确认已填 Web服务 Key 与城市商圈；未连接时聊天会由 AI 自然生成）</div>';
                return;
            }
            box.innerHTML = list.slice(0, 8).map(s => `
                <div class="mfp-prev-row">
                    <div>
                        <div class="mfp-prev-name">${esc(s.name)}</div>
                        <div class="mfp-prev-sub">${s.chain ? '连锁 · ' : ''}${esc(s.address)}</div>
                    </div>
                    <div class="mfp-prev-meta">${s.rating ? s.rating : ''}${s.cost ? ` · ¥${s.cost}` : ''}</div>
                </div>
            `).join('');
        };

        modal.querySelector('#mfp-test-takeout').addEventListener('click', () => runTest('takeout'));
        modal.querySelector('#mfp-test-dineout').addEventListener('click', () => runTest('dineout'));

        modal.classList.add('open');
    }

    function ensureStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .mfp-bubble-wrap { display:flex; flex-direction:column; gap:8px; max-width:274px; }
            .mfp-lead-text { font-size:14px; line-height:1.5; color:inherit; white-space:pre-wrap; }

            /* ins 极简探店推荐名片（与帮点小票明确区分） */
            .mfp-ins-place {
                background:#fff; color:#272220; border:1px solid rgba(39,34,32,0.08);
                border-radius:18px; padding:15px; box-shadow:0 8px 24px rgba(39,34,32,0.05);
                font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
            }
            .mfp-place-top { display:flex; justify-content:space-between; align-items:center; margin-bottom:7px; }
            .mfp-place-kicker { font-size:10px; letter-spacing:1.6px; color:#b5aba2; font-weight:600; }
            .mfp-place-rate { font-size:11px; color:#272220; font-weight:700; }
            .mfp-place-name { font-size:15.5px; font-weight:700; color:#272220; }
            .mfp-place-meta { font-size:11px; color:#8b8178; margin-top:4px; line-height:1.4; }
            .mfp-place-tags { display:flex; flex-wrap:wrap; gap:5px; margin:10px 0; }
            .mfp-place-tag { font-size:10.5px; color:#5c534c; background:#f8f5f0; padding:3px 9px; border-radius:999px; }
            .mfp-place-quote { font-size:12px; color:#8b8178; line-height:1.5; padding-left:9px; border-left:2px solid #dfd6cc; margin-bottom:12px; }
            .mfp-place-foot { display:flex; gap:8px; padding-top:10px; border-top:1px solid rgba(39,34,32,0.08); }
            .mfp-ins-btn {
                flex:1; border:1px solid rgba(39,34,32,0.12); background:#fff; color:#272220;
                border-radius:999px; padding:7px 8px; font-size:11.5px; font-weight:600; cursor:pointer;
            }
            .mfp-ins-btn.dark { background:#272220; color:#faf7f2; border-color:#272220; }

            /* 点击仿真小票弹出的 ins 风底部跳转抽屉 */
            .mfp-sheet-overlay, .mfp-modal-backdrop {
                position:fixed; inset:0; z-index:9750; background:rgba(30,25,22,0.4);
                backdrop-filter:blur(5px); display:flex; align-items:flex-end; justify-content:center;
                opacity:0; pointer-events:none; transition:opacity .18s ease;
            }
            .mfp-sheet-overlay.open, .mfp-modal-backdrop.open { opacity:1; pointer-events:auto; }
            .mfp-action-sheet {
                width:100%; max-width:440px; background:#f8f5f0; color:#272220;
                border-radius:26px 26px 0 0; padding:10px 18px 24px;
                box-shadow:0 -12px 36px rgba(0,0,0,0.14);
                font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
            }
            .mfp-sheet-handle { width:36px; height:4px; border-radius:999px; background:#d6cec5; margin:0 auto 14px; }
            .mfp-as-kicker { font-size:10px; letter-spacing:1.8px; color:#b5aba2; font-weight:600; }
            .mfp-as-title { font-size:17px; font-weight:700; color:#272220; margin-top:3px; }
            .mfp-as-sub { font-size:12px; color:#8b8178; margin-top:4px; line-height:1.45; }
            .mfp-as-list { display:flex; flex-direction:column; gap:8px; margin-top:16px; }
            .mfp-as-row2 { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
            .mfp-as-btn {
                width:100%; border:1px solid rgba(39,34,32,0.1); background:#fff; color:#272220;
                border-radius:999px; padding:11px 12px; font-size:12.5px; font-weight:600; cursor:pointer;
            }
            .mfp-as-btn.dark { background:#272220; color:#faf7f2; border-color:#272220; }
            .mfp-as-btn.rose { color:#c46b7e; border-color:rgba(196,107,126,0.3); background:rgba(196,107,126,0.05); }
            .mfp-as-btn.ghost { background:transparent; border:none; color:#8b8178; padding:8px; font-size:12px; }

            /* ins 暖纸白设置抽屉 */
            .mfp-ins-modal {
                width:100%; max-width:440px; max-height:86vh; background:#f8f5f0; color:#272220;
                border-radius:26px 26px 0 0; overflow:hidden; display:flex; flex-direction:column;
                box-shadow:0 -12px 40px rgba(0,0,0,0.16);
                font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
            }
            .mfp-ins-mhead { display:flex; justify-content:space-between; align-items:flex-start; padding:18px 18px 12px; }
            .mfp-eyebrow { font-size:9.5px; letter-spacing:2px; color:#b5aba2; font-weight:600; }
            .mfp-mh2 { font-size:18px; font-weight:700; color:#272220; margin-top:2px; }
            .mfp-msub { font-size:11.5px; color:#8b8178; margin-top:4px; line-height:1.4; }
            .mfp-mclose { border:none; background:rgba(39,34,32,0.06); color:#5c534c; width:30px; height:30px; border-radius:999px; cursor:pointer; font-size:13px; }
            .mfp-ins-mbody { padding:4px 16px 14px; overflow-y:auto; display:flex; flex-direction:column; gap:12px; }
            .mfp-inline-msg { background:#fff; color:#272220; border:1px solid rgba(196,107,126,0.3); border-radius:12px; padding:9px 12px; font-size:12px; }
            .mfp-ins-group { background:#fff; border-radius:18px; border:1px solid rgba(39,34,32,0.08); overflow:hidden; }
            .mfp-ins-row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:13px 15px; border-bottom:1px solid rgba(39,34,32,0.07); }
            .mfp-ins-row:last-child { border-bottom:none; }
            .mfp-ins-col { display:flex; flex-direction:column; gap:2px; flex:1; }
            .mfp-ilabel { font-size:13px; font-weight:600; color:#272220; }
            .mfp-idesc { font-size:11px; color:#8b8178; line-height:1.35; }
            .mfp-switch { position:relative; width:42px; height:24px; flex-shrink:0; }
            .mfp-switch input { opacity:0; width:0; height:0; }
            .mfp-slider { position:absolute; inset:0; background:#dfd8cf; border-radius:999px; cursor:pointer; transition:background .2s; }
            .mfp-slider::before { content:""; position:absolute; width:18px; height:18px; left:3px; top:3px; background:#fff; border-radius:50%; transition:transform .2s; box-shadow:0 1px 3px rgba(0,0,0,0.16); }
            .mfp-switch input:checked + .mfp-slider { background:#272220; }
            .mfp-switch input:checked + .mfp-slider::before { transform:translateX(18px); }
            .mfp-iinput { border:none; background:transparent; text-align:right; font-size:13px; color:#272220; font-weight:500; width:155px; outline:none; }
            .mfp-iinput::placeholder { color:#b5aba2; font-weight:400; }
            .mfp-full-input { width:100%; border:none; background:transparent; font-size:12.5px; color:#272220; outline:none; }
            .mfp-full-input::placeholder { color:#b5aba2; }
            .mfp-pair { display:flex; align-items:center; gap:6px; }
            .mfp-num-pill { width:52px; text-align:center; border:1px solid rgba(39,34,32,0.1); background:#f8f5f0; border-radius:8px; padding:4px 6px; font-size:12.5px; font-weight:600; color:#272220; outline:none; }
            .mfp-sep { font-size:11px; color:#b5aba2; }
            .mfp-chip-bar { display:flex; gap:8px; padding:10px 15px 13px; }
            .mfp-chip-btn { flex:1; border:1px solid rgba(39,34,32,0.09); background:#f8f5f0; color:#272220; border-radius:999px; padding:8px 10px; font-size:11.5px; font-weight:600; cursor:pointer; }
            .mfp-chip-btn.subtle { background:transparent; color:#8b8178; }
            .mfp-fold-head { width:100%; border:none; background:transparent; padding:13px 15px; display:flex; justify-content:space-between; align-items:center; cursor:pointer; font-size:12.5px; font-weight:600; color:#8b8178; }
            .mfp-fold-body { display:none; border-top:1px solid rgba(39,34,32,0.07); }
            .mfp-fold-body.open { display:block; }
            .mfp-preview-list { padding:0 15px 13px; display:flex; flex-direction:column; gap:7px; }
            .mfp-prev-row { background:#f8f5f0; border-radius:11px; padding:9px 11px; display:flex; justify-content:space-between; align-items:center; gap:8px; }
            .mfp-prev-name { font-size:12px; font-weight:600; color:#272220; }
            .mfp-prev-sub { font-size:10.5px; color:#8b8178; margin-top:2px; }
            .mfp-prev-meta { font-size:11px; color:#8b8178; font-weight:600; white-space:nowrap; }
            .mfp-ins-mfoot { padding:10px 16px 18px; }
            .mfp-save-btn { width:100%; border:none; border-radius:999px; padding:12px; background:#272220; color:#faf7f2; font-size:13.5px; font-weight:600; letter-spacing:0.4px; cursor:pointer; }
        `;
        document.head.appendChild(style);
    }

    function getSummaryMeta() {
        const area = [state.city, state.areaLabel].filter(Boolean).join(' · ') || '点击配置区域与预算';
        return `${area} · 券后 ¥${state.budgetMin}–${state.budgetMax}`;
    }

    window.MouxiFoodPicker = {
        prepareChatContext,
        renderOrderBubble,
        enhanceLegacyReceipt,
        openOrderJumpSheet,
        openSettingsModal,
        getSummaryMeta,
        exportBackupState,
        importBackupState,
        loadState,
        getState: () => ({ ...state })
    };
})();
