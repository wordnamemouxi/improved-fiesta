/**
 * Mouxi Food Picker Plugin (外卖 / 出去吃 双模式无感选餐插件)
 * - 隐私优先：定位仅保存在本地用于查周边公开门店，绝不向 AI 发送用户精确坐标或家庭住址
 * - 无感聊天触发：平时聊天零打扰；提到「点外卖 / 出去吃 / 不知道吃啥」等关键词时自动筛选周边干净连锁店并注入当轮上下文
 * - 默认半径：点外卖 5km 内 / 出去吃 2km 内（均可自定义）
 * - 绝对不碰付款：聊天小票卡片仅提供「先领券」「淘宝闪购」「美团比价」「高德导航」真实跳转按钮，付款 100% 留给用户本人
 */
(() => {
    'use strict';

    if (window.__mouxiFoodPickerLoaded) return;
    window.__mouxiFoodPickerLoaded = true;

    const LS_KEY = 'mouxi_food_picker_v1';
    const STYLE_ID = 'mouxi-food-picker-style';
    const MODAL_ID = 'mouxi-food-picker-modal';

    const KNOWN_CHAINS = [
        '麦当劳', '肯德基', 'KFC', '瑞幸', '霸王茶姬', '喜茶', '奈雪', '古茗', '茶百道',
        '库迪', '星巴克', '老乡鸡', '和府捞面', '塔斯汀', '萨莉亚', '南城香', '米村拌饭',
        '必胜客', '汉堡王', '赛百味', '达美乐', '永和大王', '真功夫', '乡村基', '大米先生',
        '吉野家', '味千拉面', '遇见小面', '陈香贵', '马记永', '张亮麻辣烫', '杨国福',
        '西贝', '费大厨', '太二', '绿茶', '外婆家', '海底捞', '呷哺呷哺', '凑凑',
        '麻六记', '袁记云饺', '喜家德', '紫燕百味鸡', '绝味', '煲仔皇', '鱼你在一起',
        '蜜雪冰城', '沪上阿姨', '爷爷不泡茶', '一点点', '乐乐茶', '茉莉奶白', '煲珠公',
        'Wagas', 'Manner', 'Tims', '棒约翰', '蓝蛙', '寿司郎', '争鲜', '摩打食堂',
        '池奈', '探鱼', '蛙来哒', '费大厨', '胖哥俩', '绿茶餐厅', '小菜园', '兰湘子',
        '超意兴', '谷田稻香', '曼玲粥', '三米粥铺', '嘉和一品', '庆丰包子', '巴比馒头',
        '夸父炸串', '正新鸡排', '华莱士', '德克士', 'CoCo都可', '书亦烧仙草', '益禾堂'
    ];

    const TAKEOUT_EXCLUDE_RE = /宴会|大酒店|农家乐|度假村|茶楼|会所|洗浴|KTV|酒吧|清吧/;
    const TAKEOUT_TRIGGER_RE = /(点外卖|帮我点|选外卖|点个外卖|点份外卖|点奶茶|点咖啡|买点吃的|叫外卖|外卖吃啥|外卖吃什么|点点吃的|想点.{0,6}(吃|喝|外卖|奶茶|咖啡|夜宵|午饭|晚饭|早饭))/;
    const DINEOUT_TRIGGER_RE = /(出去吃|去哪吃|去哪儿吃|吃什么好|不知道吃啥|不知道吃什么|附近吃啥|附近吃什么|挑家店|找家店|推荐一家店|下馆子|堂食|出去觅食|去外面吃)/;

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
        blacklist: '',
        defaultPlatform: 'taobao'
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
        try {
            localStorage.setItem(LS_KEY, JSON.stringify(state));
        } catch (e) {
            console.warn('[FoodPicker] saveState failed:', e);
        }
    }

    function exportBackupState() {
        // 备份中不导出精确经纬度，仅保留脱敏偏好与配置
        const copy = { ...state, localLat: null, localLng: null };
        return copy;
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
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function notify(msg) {
        if (typeof showToast === 'function') {
            showToast(msg);
        } else {
            console.log('[FoodPicker]', msg);
        }
    }

    function parseListText(str) {
        return String(str || '')
            .split(/[,，、\n;；]+/)
            .map(s => s.trim())
            .filter(Boolean);
    }

    function isKnownChain(name) {
        const lower = String(name || '').toLowerCase();
        const wl = parseListText(state.whitelist).map(s => s.toLowerCase());
        if (wl.some(k => lower.includes(k))) return true;
        return KNOWN_CHAINS.some(brand => lower.includes(brand.toLowerCase()));
    }

    function isBlacklisted(name) {
        const lower = String(name || '').toLowerCase();
        const bl = parseListText(state.blacklist).map(s => s.toLowerCase());
        return bl.some(k => lower.includes(k));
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
                const lng = parseFloat(lngStr);
                const lat = parseFloat(latStr);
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
            return cachedStores.list;
        }

        const coords = await resolveLocalCoords();
        if (!key || !coords) {
            return buildFallbackStoreList(mode);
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
                return buildFallbackStoreList(mode);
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
                if (!item.name) return false;
                if (isBlacklisted(item.name)) return false;
                if (mode === 'takeout' && !item.inWhitelist && TAKEOUT_EXCLUDE_RE.test(item.name + item.category)) return false;
                if (item.rating !== null && item.rating < minRating && !item.inWhitelist) return false;
                // 高德人均价为原价，点外卖考虑满减/神券，允许原价高于券后预算上限约 1.8 倍
                const costCeiling = mode === 'takeout' ? Math.max(maxBudget * 1.9, maxBudget + 30) : Math.max(maxBudget * 1.6, maxBudget + 35);
                if (item.cost !== null && item.cost > costCeiling && !item.inWhitelist) return false;
                return true;
            });

            // 排序：白名单 > 连锁优先 > 评分高
            normalized.sort((a, b) => {
                if (a.inWhitelist !== b.inWhitelist) return a.inWhitelist ? -1 : 1;
                if (state.preferChain && a.chain !== b.chain) return a.chain ? -1 : 1;
                return (b.rating || 4.0) - (a.rating || 4.0);
            });

            const finalList = normalized.slice(0, 14);
            if (finalList.length) {
                cachedStores = { key: cacheKey, ts: Date.now(), list: finalList };
                return finalList;
            }
            return buildFallbackStoreList(mode);
        } catch (e) {
            console.warn('[FoodPicker] fetchNearbyStores error:', e);
            return buildFallbackStoreList(mode);
        }
    }

    function buildFallbackStoreList(mode) {
        const wl = parseListText(state.whitelist);
        const list = [];
        wl.forEach(name => {
            if (!isBlacklisted(name)) {
                list.push({
                    name,
                    category: '常吃白名单',
                    address: state.city ? `${state.city}附近门店` : '附近门店',
                    rating: 4.6,
                    cost: Math.round(((Number(state.budgetMin) || 18) + (Number(state.budgetMax) || 38)) / 2),
                    chain: true,
                    inWhitelist: true
                });
            }
        });
        const defaults = mode === 'takeout'
            ? ['老乡鸡', '麦当劳', '肯德基', '和府捞面', '米村拌饭', '塔斯汀', '南城香', '瑞幸咖啡', '霸王茶姬', '喜茶', '袁记云饺', '必胜客']
            : ['萨莉亚', '西贝莜面村', '费大厨辣椒炒肉', '老乡鸡', '和府捞面', '太二酸菜鱼', '绿茶餐厅', '海底捞', '寿司郎', '小菜园'];
        defaults.forEach(name => {
            if (list.length >= 12) return;
            if (isBlacklisted(name)) return;
            if (list.some(x => x.name === name)) return;
            list.push({
                name,
                category: mode === 'takeout' ? '知名连锁·外卖友好' : '知名连锁·堂食干净',
                address: state.city ? `${state.city}附近连锁店` : '附近连锁门店',
                rating: 4.5,
                cost: null,
                chain: true,
                inWhitelist: false
            });
        });
        return list;
    }

    function extractLastUserText(historySlice) {
        if (!Array.isArray(historySlice)) return '';
        for (let i = historySlice.length - 1; i >= 0; i--) {
            const m = historySlice[i];
            if (!m) continue;
            if (m.role === 'user') {
                return String(m.content || m.text || '');
            }
        }
        return '';
    }

    /**
     * 主聊天调用钩子：平时返回空字符串，零打扰；
     * 仅在用户最新消息提到「点外卖 / 出去吃」等意图时，静默返回脱敏后的周边门店与卡片格式指令。
     */
    async function prepareChatContext(chat, historySlice) {
        const lastText = extractLastUserText(historySlice);
        const mode = detectFoodIntent(lastText);
        if (!mode) return '';

        const stores = await fetchNearbyStores(mode);
        if (!stores.length) return '';

        const minB = Number(state.budgetMin) || 18;
        const maxB = Number(state.budgetMax) || 38;
        const radiusKm = mode === 'takeout' ? (Number(state.takeoutRadiusKm) || 5) : (Number(state.dineoutRadiusKm) || 2);
        const modeLabel = mode === 'takeout' ? `点外卖模式（${radiusKm}km内）` : `出去吃/堂食模式（${radiusKm}km内）`;

        const storeLines = stores.map((s, idx) => {
            const parts = [
                `${idx + 1}. ${s.name}`,
                s.chain ? '[连锁]' : '',
                s.category ? `品类:${s.category}` : '',
                s.rating ? `评分:${s.rating}` : '',
                s.cost ? `参考人均:¥${s.cost}` : '',
                s.address ? `门店地址:${s.address}` : ''
            ].filter(Boolean);
            return parts.join(' | ');
        }).join('\n');

        const tasteLine = state.tasteNotes ? `- 用户口味/忌口：${state.tasteNotes}\n` : '';
        const formatLine = mode === 'takeout'
            ? `[FOOD_ORDER:takeout|店名|菜品1 x1, 菜品2 x1|原价数字|券后预估数字|一句话推荐理由|评分|门店地址]`
            : `[FOOD_ORDER:dineout|店名|招牌菜1, 招牌菜2|人均数字|券后预估数字|一句话推荐理由|评分|门店地址]`;

        return `<food_picker_context>
【本轮无感选餐辅助 · 仅当前轮有效 · 切勿向用户提及系统或候选列表】
- 当前场景：${modeLabel}
- 优惠后目标预算：¥${minB} ~ ¥${maxB}（请严格控制搭配后的领券/满减预估实付价落在此范围内）
- 选店原则：优先干净、卫生的知名连锁店与高评分店，结合用户刚才的话和当前时间挑 1 家最合适的店并搭好具体菜品。
${tasteLine}- 绝对安全规则：你只负责帮选店和搭菜，绝不替用户付款，也不要说“已经帮你付好款”。
- 周边公开门店参考（仅公开门店信息，不含用户位置）：
${storeLines}
- 回复要求：保持角色人设自然聊天回复，并在回复中单独附上一条结构化卡片指令（字段用 | 分隔，不要漏字段，价格只写数字）：
  ${formatLine}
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
            // Android WebView 的 shouldOverrideUrlLoading 会拦截非本地 URL 并通过 Intent.ACTION_VIEW 唤起外部 App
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

    function openCouponPicker(storeName) {
        const existing = document.getElementById('mouxi-coupon-sheet');
        if (existing) existing.remove();
        const sheet = document.createElement('div');
        sheet.id = 'mouxi-coupon-sheet';
        sheet.className = 'mfp-coupon-backdrop';
        sheet.innerHTML = `
            <div class="mfp-coupon-card">
                <div class="mfp-coupon-title">🎫 先领今日外卖券</div>
                <div class="mfp-coupon-sub">跳转官方领券页，领完再去下单自动抵扣（绝不触发付款）</div>
                <div class="mfp-coupon-actions">
                    <button type="button" class="mfp-btn taobao" data-act="tb-coupon">🧡 淘宝闪购 / 饿了么领红包</button>
                    <button type="button" class="mfp-btn meituan" data-act="mt-coupon">💛 美团外卖领天天神券</button>
                    <button type="button" class="mfp-btn ghost" data-act="close">先关闭</button>
                </div>
            </div>
        `;
        sheet.addEventListener('click', (e) => {
            if (e.target === sheet || e.target.dataset.act === 'close') {
                sheet.remove();
                return;
            }
            if (e.target.dataset.act === 'tb-coupon') {
                sheet.remove();
                openExternalUrl(
                    'eleme://home',
                    'https://h5.ele.me/',
                    storeName || '',
                    '正在打开淘宝闪购/饿了么领券页…'
                );
            } else if (e.target.dataset.act === 'mt-coupon') {
                sheet.remove();
                openExternalUrl(
                    'imeituan://www.meituan.com/waimai/home',
                    'https://h5.waimai.meituan.com/waimai/mindex/home',
                    storeName || '',
                    '正在打开美团外卖神券页…'
                );
            }
        });
        document.body.appendChild(sheet);
    }

    function jumpToPlatform(platform, storeName, address) {
        const kw = String(storeName || '').trim();
        const encKw = encodeURIComponent(kw);
        if (platform === 'taobao') {
            openExternalUrl(
                `eleme://search?keyword=${encKw}`,
                `https://s.taobao.com/search?q=${encKw}`,
                kw,
                `已复制「${kw}」，正在前往淘宝闪购/饿了么…`
            );
        } else if (platform === 'meituan') {
            openExternalUrl(
                `imeituan://www.meituan.com/search?q=${encKw}`,
                `https://h5.waimai.meituan.com/waimai/mindex/home`,
                kw,
                `已复制「${kw}」，正在前往美团外卖比价…`
            );
        } else if (platform === 'amap') {
            const q = encodeURIComponent([kw, address].filter(Boolean).join(' '));
            openExternalUrl(
                `https://uri.amap.com/search?keyword=${q}`,
                `https://uri.amap.com/search?keyword=${q}`,
                kw,
                `正在打开高德地图查看「${kw}」…`
            );
        }
    }

    /**
     * 渲染 [FOOD_ORDER:...] 消息卡片（兼容同条消息前后附带普通聊天文本）
     */
    function renderOrderBubble(mode, payloadStr, timestamp, fullRawContent) {
        ensureStyles();
        const parts = String(payloadStr || '').split('|').map(s => s.trim());
        const storeName = parts[0] || '精选门店';
        const itemsStr = parts[1] || '推荐套餐 x1';
        const origPrice = (parts[2] || '').replace(/[^\d.]/g, '');
        const finalPrice = (parts[3] || origPrice || '').replace(/[^\d.]/g, '');
        const reason = parts[4] || '';
        const rating = parts[5] || '';
        const address = parts[6] || '';

        const isTakeout = mode !== 'dineout';
        const chainBadge = isKnownChain(storeName) ? '<span class="mfp-tag chain">连锁优选</span>' : '<span class="mfp-tag clean">口碑精选</span>';
        const ratingBadge = rating ? `<span class="mfp-tag rate">★ ${esc(rating)}</span>` : '';

        const items = itemsStr.split(/[,，、]\s*/).filter(Boolean).map(s => {
            const m = s.match(/(.+?)\s*[x×](\d+)$/i);
            return m ? { name: m[1].trim(), qty: m[2] } : { name: s.trim(), qty: '1' };
        });

        const itemsHtml = items.map(it => `
            <div class="mfp-item-row">
                <span class="mfp-item-name">${esc(it.name)}</span>
                <span class="mfp-item-dots"></span>
                <span class="mfp-item-qty">x${esc(it.qty)}</span>
            </div>
        `).join('');

        const container = document.createElement('div');
        container.className = 'mfp-bubble-wrap';

        // 如果同条消息里除了卡片指令外还有角色的自然说话内容，一并保留显示在上方
        if (fullRawContent) {
            const cleaned = String(fullRawContent)
                .replace(/\[FOOD_ORDER:(?:takeout|dineout)\|[^\]]+\]/g, '')
                .trim();
            if (cleaned) {
                const textDiv = document.createElement('div');
                textDiv.className = 'mfp-lead-text';
                textDiv.textContent = cleaned;
                container.appendChild(textDiv);
            }
        }

        const card = document.createElement('div');
        card.className = `mfp-order-card ${isTakeout ? 'is-takeout' : 'is-dineout'}`;
        card.innerHTML = `
            <div class="mfp-card-head">
                <div class="mfp-card-kicker">${isTakeout ? '🛵 外卖比价小票' : '🍽️ 出去吃门店推荐'}</div>
                <div class="mfp-badges">${chainBadge}${ratingBadge}</div>
            </div>
            <div class="mfp-store-name">${esc(storeName)}</div>
            ${address ? `<div class="mfp-store-addr">📍 ${esc(address)}</div>` : ''}
            <div class="mfp-items">${itemsHtml}</div>
            ${reason ? `<div class="mfp-reason">“${esc(reason)}”</div>` : ''}
            <div class="mfp-price-row">
                <span class="mfp-price-label">${isTakeout ? '领券/满减预估实付' : '参考人均'}</span>
                <div class="mfp-price-vals">
                    ${origPrice && finalPrice && origPrice !== finalPrice ? `<span class="mfp-orig-price">¥${esc(origPrice)}</span>` : ''}
                    ${finalPrice ? `<span class="mfp-final-price">¥${esc(finalPrice)}</span>` : ''}
                </div>
            </div>
            <div class="mfp-actions">
                ${isTakeout ? `
                    <button type="button" class="mfp-act-btn coupon" data-act="coupon">🎫 先领券</button>
                    <button type="button" class="mfp-act-btn taobao" data-act="taobao">🧡 淘宝闪购</button>
                    <button type="button" class="mfp-act-btn meituan" data-act="meituan">💛 美团比价</button>
                ` : `
                    <button type="button" class="mfp-act-btn amap" data-act="amap">📍 高德看店/导航</button>
                    <button type="button" class="mfp-act-btn copy" data-act="copy">📋 复制店名</button>
                `}
            </div>
            <div class="mfp-safety-note">🔒 仅跳转真实页面供你比价，付款全程由你本人确认</div>
        `;

        card.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-act]');
            if (!btn) return;
            e.stopPropagation();
            const act = btn.dataset.act;
            if (act === 'coupon') openCouponPicker(storeName);
            else if (act === 'taobao') jumpToPlatform('taobao', storeName, address);
            else if (act === 'meituan') jumpToPlatform('meituan', storeName, address);
            else if (act === 'amap') jumpToPlatform('amap', storeName, address);
            else if (act === 'copy') {
                copyTextQuiet(storeName);
                notify(`已复制店名「${storeName}」`);
            }
        });

        container.appendChild(card);
        return container;
    }

    /**
     * 增强原有 UwU MART 小票（shopOrderMatchNew），直接挂载真实领券 + 淘宝闪购 + 美团比价按钮
     */
    function enhanceLegacyReceipt(bubbleEl, itemsStr) {
        if (!bubbleEl || bubbleEl.querySelector('.mfp-legacy-bar')) return;
        ensureStyles();
        const firstItem = String(itemsStr || '').split(/[,，]/)[0].replace(/\s*[x×]\d+$/i, '').trim() || '外卖';
        const bar = document.createElement('div');
        bar.className = 'mfp-legacy-bar';
        bar.innerHTML = `
            <button type="button" class="mfp-act-btn coupon" data-act="coupon">🎫 领券</button>
            <button type="button" class="mfp-act-btn taobao" data-act="taobao">🧡 淘宝闪购</button>
            <button type="button" class="mfp-act-btn meituan" data-act="meituan">💛 美团比价</button>
        `;
        bar.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-act]');
            if (!btn) return;
            e.stopPropagation();
            const act = btn.dataset.act;
            if (act === 'coupon') openCouponPicker(firstItem);
            else if (act === 'taobao') jumpToPlatform('taobao', firstItem, '');
            else if (act === 'meituan') jumpToPlatform('meituan', firstItem, '');
        });
        bubbleEl.appendChild(bar);
    }

    function openSettingsModal() {
        ensureStyles();
        let modal = document.getElementById(MODAL_ID);
        if (!modal) {
            modal = document.createElement('div');
            modal.id = MODAL_ID;
            modal.className = 'mfp-modal-backdrop';
            modal.addEventListener('click', (e) => {
                if (e.target === modal) modal.classList.remove('open');
            });
            document.body.appendChild(modal);
        }

        const locStatus = (state.localLat && state.localLng)
            ? `已本地缓存坐标（绝不发给 AI）`
            : `尚未缓存坐标（将按城市/商圈或连锁店库运行）`;

        modal.innerHTML = `
            <div class="mfp-modal-sheet">
                <div class="mfp-modal-head">
                    <div>
                        <div class="mfp-modal-title">🍱 选外卖 / 出去吃设置</div>
                        <div class="mfp-modal-sub">平时聊天提到「点外卖 / 出去吃」无感触发 · 绝不泄露精确位置 · 绝不碰付款</div>
                    </div>
                    <button type="button" class="mfp-close-btn" id="mfp-close">✕</button>
                </div>
                <div class="mfp-modal-body">
                    <div class="mfp-inline-msg" id="mfp-msg" style="display:none;"></div>

                    <label class="mfp-toggle-row">
                        <div>
                            <div class="mfp-label-title">聊天关键词无感自动触发</div>
                            <div class="mfp-label-desc">提到“点外卖/帮我点/出去吃/不知道吃啥”时自动附带周边干净店</div>
                        </div>
                        <input type="checkbox" id="mfp-auto" ${state.autoTrigger ? 'checked' : ''} />
                    </label>

                    <div class="mfp-section">
                        <div class="mfp-sec-title">📍 区域定位（仅本地查店用，绝不发给 AI）</div>
                        <div class="mfp-row-2">
                            <input id="mfp-city" class="mfp-input" placeholder="城市（如：上海）" value="${esc(state.city)}" />
                            <input id="mfp-area" class="mfp-input" placeholder="商圈/地铁站（如：静安寺）" value="${esc(state.areaLabel)}" />
                        </div>
                        <div class="mfp-row-2" style="margin-top:8px;">
                            <button type="button" class="mfp-small-btn" id="mfp-gps-btn">📡 一键获取模糊定位</button>
                            <button type="button" class="mfp-small-btn ghost" id="mfp-clear-gps">清除本地坐标</button>
                        </div>
                        <div class="mfp-hint" id="mfp-loc-status">${locStatus}</div>
                    </div>

                    <div class="mfp-section">
                        <div class="mfp-sec-title">💰 优惠后预算 & 搜索半径</div>
                        <div class="mfp-row-2">
                            <label class="mfp-field"><span>券后最低 (¥)</span><input id="mfp-bmin" type="number" class="mfp-input" value="${esc(state.budgetMin)}" /></label>
                            <label class="mfp-field"><span>券后最高 (¥)</span><input id="mfp-bmax" type="number" class="mfp-input" value="${esc(state.budgetMax)}" /></label>
                        </div>
                        <div class="mfp-row-2" style="margin-top:8px;">
                            <label class="mfp-field"><span>🛵 点外卖半径 (km)</span><input id="mfp-r-takeout" type="number" step="0.5" class="mfp-input" value="${esc(state.takeoutRadiusKm)}" /></label>
                            <label class="mfp-field"><span>🍽️ 出去吃半径 (km)</span><input id="mfp-r-dineout" type="number" step="0.5" class="mfp-input" value="${esc(state.dineoutRadiusKm)}" /></label>
                        </div>
                    </div>

                    <div class="mfp-section">
                        <div class="mfp-sec-title">✨ 干净连锁 & 口味筛选</div>
                        <div class="mfp-row-2">
                            <label class="mfp-check-inline"><input type="checkbox" id="mfp-chain" ${state.preferChain ? 'checked' : ''} /> 优先知名连锁店</label>
                            <label class="mfp-field"><span>最低评分</span><input id="mfp-rating" type="number" step="0.1" min="0" max="5" class="mfp-input" value="${esc(state.minRating)}" /></label>
                        </div>
                        <input id="mfp-taste" class="mfp-input" style="margin-top:8px;" placeholder="口味/忌口（如：不吃辣、少油、偏爱奶茶/轻食）" value="${esc(state.tasteNotes)}" />
                        <input id="mfp-wl" class="mfp-input" style="margin-top:8px;" placeholder="常吃干净白名单（逗号分隔，如：老乡鸡, 萨莉亚, 霸王茶姬）" value="${esc(state.whitelist)}" />
                        <input id="mfp-bl" class="mfp-input" style="margin-top:8px;" placeholder="避雷黑名单（逗号分隔，自动排除）" value="${esc(state.blacklist)}" />
                    </div>

                    <div class="mfp-section">
                        <div class="mfp-sec-title">🗺️ 高德地图 Web Key（可选 · 填了可实时查真实周边门店）</div>
                        <input id="mfp-amap-key" class="mfp-input" type="password" placeholder="高德 Web 服务 Key（留空则用连锁店库兜底）" value="${esc(state.amapKey)}" />
                        <input id="mfp-amap-proxy" class="mfp-input" style="margin-top:8px;" placeholder="可选 VPS 代理地址（留空直连高德）" value="${esc(state.amapProxyBase)}" />
                        <div class="mfp-row-2" style="margin-top:8px;">
                            <button type="button" class="mfp-small-btn" id="mfp-test-takeout">🔍 测试 5km 外卖店</button>
                            <button type="button" class="mfp-small-btn" id="mfp-test-dineout">🔍 测试 2km 堂食店</button>
                        </div>
                        <div class="mfp-preview" id="mfp-preview"></div>
                    </div>

                    <div class="mfp-section">
                        <div class="mfp-sec-title">⚡ 立刻在当前聊天让 TA 帮挑</div>
                        <div class="mfp-row-2">
                            <button type="button" class="mfp-act-btn taobao" id="mfp-now-takeout">🛵 帮我挑个外卖</button>
                            <button type="button" class="mfp-act-btn amap" id="mfp-now-dineout">🍽️ 帮我挑家店出去吃</button>
                        </div>
                    </div>
                </div>
                <div class="mfp-modal-foot">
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
            state.preferChain = !!modal.querySelector('#mfp-chain').checked;
            state.minRating = Math.max(0, Math.min(5, Number(modal.querySelector('#mfp-rating').value) || 0));
            state.tasteNotes = modal.querySelector('#mfp-taste').value.trim();
            state.whitelist = modal.querySelector('#mfp-wl').value.trim();
            state.blacklist = modal.querySelector('#mfp-bl').value.trim();
            state.amapKey = modal.querySelector('#mfp-amap-key').value.trim();
            state.amapProxyBase = modal.querySelector('#mfp-amap-proxy').value.trim();
            saveState();
        };

        modal.querySelector('#mfp-close').addEventListener('click', () => modal.classList.remove('open'));
        modal.querySelector('#mfp-save').addEventListener('click', () => {
            collectForm();
            cachedStores = { key: '', ts: 0, list: [] };
            showBanner('设置已保存！日常聊天提到“点外卖”或“出去吃”会自动生效');
            notify('选外卖设置已保存');
        });

        modal.querySelector('#mfp-gps-btn').addEventListener('click', () => {
            if (!navigator.geolocation) {
                showBanner('当前环境不支持自动定位，请在上方手动填城市与商圈');
                return;
            }
            showBanner('正在本地获取模糊定位（绝不发送给 AI）…');
            navigator.geolocation.getCurrentPosition(
                (pos) => {
                    // 仅保留 3 位小数（约百米级模糊精度），进一步保护隐私
                    state.localLat = Math.round(pos.coords.latitude * 1000) / 1000;
                    state.localLng = Math.round(pos.coords.longitude * 1000) / 1000;
                    saveState();
                    const st = modal.querySelector('#mfp-loc-status');
                    if (st) st.textContent = '已本地缓存模糊坐标（绝不发给 AI）';
                    showBanner('模糊定位已保存在本地，仅用于高德查周边店');
                },
                () => {
                    showBanner('未获取到系统定位权限，直接在上方填写城市+商圈一样好用');
                },
                { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 }
            );
        });

        modal.querySelector('#mfp-clear-gps').addEventListener('click', () => {
            state.localLat = null;
            state.localLng = null;
            saveState();
            const st = modal.querySelector('#mfp-loc-status');
            if (st) st.textContent = '已清除本地坐标';
            showBanner('已清除本地缓存坐标');
        });

        const runTest = async (mode) => {
            collectForm();
            const box = modal.querySelector('#mfp-preview');
            box.innerHTML = '<div class="mfp-hint">正在拉取周边干净门店…</div>';
            const list = await fetchNearbyStores(mode, true);
            if (!list.length) {
                box.innerHTML = '<div class="mfp-hint">未查到门店，请检查城市/商圈或高德 Key</div>';
                return;
            }
            box.innerHTML = list.slice(0, 8).map(s => `
                <div class="mfp-prev-item">
                    <strong>${esc(s.name)}</strong>
                    ${s.chain ? '<span class="mfp-tag chain">连锁</span>' : ''}
                    ${s.rating ? `<span class="mfp-tag rate">★${esc(s.rating)}</span>` : ''}
                    ${s.cost ? `<span>人均¥${esc(s.cost)}</span>` : ''}
                    <div class="mfp-prev-addr">${esc(s.address)}</div>
                </div>
            `).join('');
        };

        modal.querySelector('#mfp-test-takeout').addEventListener('click', () => runTest('takeout'));
        modal.querySelector('#mfp-test-dineout').addEventListener('click', () => runTest('dineout'));

        const triggerInChat = (mode, promptText) => {
            collectForm();
            oneShotMode = mode;
            modal.classList.remove('open');
            const input = document.getElementById('message-input');
            const sendBtn = document.getElementById('send-message-btn');
            if (input) {
                input.value = promptText;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                if (sendBtn) sendBtn.click();
            } else {
                notify('请回到私聊界面再触发哦');
            }
        };

        modal.querySelector('#mfp-now-takeout').addEventListener('click', () => triggerInChat('takeout', '帮我点个外卖吧，不知道吃啥'));
        modal.querySelector('#mfp-now-dineout').addEventListener('click', () => triggerInChat('dineout', '想出去吃点好的，帮我挑家店吧'));

        modal.classList.add('open');
    }

    function ensureStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .mfp-bubble-wrap { display:flex; flex-direction:column; gap:8px; max-width:290px; }
            .mfp-lead-text { font-size:14px; line-height:1.5; color:inherit; white-space:pre-wrap; }
            .mfp-order-card {
                background:#fff; color:#1f2937; border-radius:16px; padding:12px 13px;
                border:1px solid rgba(15,23,42,0.08); box-shadow:0 6px 18px rgba(15,23,42,0.08);
                font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
            }
            .mfp-card-head { display:flex; justify-content:space-between; align-items:center; gap:6px; margin-bottom:6px; }
            .mfp-card-kicker { font-size:11px; font-weight:700; color:#ea580c; letter-spacing:0.2px; }
            .mfp-order-card.is-dineout .mfp-card-kicker { color:#0284c7; }
            .mfp-badges { display:flex; gap:4px; flex-wrap:wrap; }
            .mfp-tag { font-size:10px; padding:2px 6px; border-radius:999px; font-weight:600; }
            .mfp-tag.chain { background:#fff7ed; color:#c2410c; border:1px solid #fed7aa; }
            .mfp-tag.clean { background:#ecfdf5; color:#047857; border:1px solid #a7f3d0; }
            .mfp-tag.rate { background:#fefce8; color:#a16207; border:1px solid #fde68a; }
            .mfp-store-name { font-size:15px; font-weight:800; color:#111827; line-height:1.3; }
            .mfp-store-addr { font-size:11px; color:#6b7280; margin-top:3px; line-height:1.35; }
            .mfp-items { margin:9px 0; padding:8px 0; border-top:1px dashed #e5e7eb; border-bottom:1px dashed #e5e7eb; display:flex; flex-direction:column; gap:5px; }
            .mfp-item-row { display:flex; align-items:center; gap:6px; font-size:13px; color:#374151; }
            .mfp-item-dots { flex:1; border-bottom:1px dotted #d1d5db; height:1px; }
            .mfp-item-qty { font-size:12px; color:#6b7280; font-weight:600; }
            .mfp-reason { font-size:12px; color:#4b5563; background:#f9fafb; padding:6px 8px; border-radius:8px; margin-bottom:8px; line-height:1.4; }
            .mfp-price-row { display:flex; justify-content:space-between; align-items:baseline; margin-bottom:10px; }
            .mfp-price-label { font-size:11px; color:#6b7280; }
            .mfp-price-vals { display:flex; align-items:baseline; gap:6px; }
            .mfp-orig-price { font-size:12px; color:#9ca3af; text-decoration:line-through; }
            .mfp-final-price { font-size:18px; font-weight:800; color:#ea580c; }
            .mfp-actions, .mfp-legacy-bar { display:flex; gap:6px; flex-wrap:wrap; }
            .mfp-legacy-bar { margin-top:10px; padding-top:8px; border-top:1px dashed rgba(0,0,0,0.12); }
            .mfp-act-btn {
                flex:1; min-width:74px; border:none; border-radius:10px; padding:7px 8px;
                font-size:12px; font-weight:700; cursor:pointer; text-align:center;
            }
            .mfp-act-btn.coupon { background:#fef2f2; color:#dc2626; }
            .mfp-act-btn.taobao { background:#ff6a00; color:#fff; }
            .mfp-act-btn.meituan { background:#ffd000; color:#222; }
            .mfp-act-btn.amap { background:#0284c7; color:#fff; }
            .mfp-act-btn.copy { background:#f3f4f6; color:#374151; }
            .mfp-safety-note { margin-top:7px; font-size:10px; color:#9ca3af; text-align:center; }

            .mfp-coupon-backdrop, .mfp-modal-backdrop {
                position:fixed; inset:0; z-index:9750; background:rgba(15,23,42,0.52);
                display:flex; align-items:flex-end; justify-content:center; padding:12px;
                opacity:0; pointer-events:none; transition:opacity .18s ease;
            }
            .mfp-coupon-backdrop { opacity:1; pointer-events:auto; align-items:center; }
            .mfp-modal-backdrop.open { opacity:1; pointer-events:auto; }
            .mfp-coupon-card {
                width:100%; max-width:340px; background:#fff; border-radius:18px; padding:16px;
                box-shadow:0 16px 40px rgba(0,0,0,0.22);
            }
            .mfp-coupon-title { font-size:16px; font-weight:800; color:#111827; }
            .mfp-coupon-sub { font-size:12px; color:#6b7280; margin:4px 0 12px; line-height:1.4; }
            .mfp-coupon-actions { display:flex; flex-direction:column; gap:8px; }
            .mfp-btn { border:none; border-radius:12px; padding:11px; font-size:13px; font-weight:700; cursor:pointer; }
            .mfp-btn.taobao { background:#ff6a00; color:#fff; }
            .mfp-btn.meituan { background:#ffd000; color:#222; }
            .mfp-btn.ghost { background:#f3f4f6; color:#4b5563; }

            .mfp-modal-sheet {
                width:100%; max-width:480px; max-height:86vh; background:#fff; border-radius:20px;
                display:flex; flex-direction:column; overflow:hidden; box-shadow:0 20px 50px rgba(0,0,0,0.28);
            }
            .mfp-modal-head { display:flex; justify-content:space-between; align-items:flex-start; padding:15px 16px 12px; border-bottom:1px solid #f1f5f9; }
            .mfp-modal-title { font-size:16px; font-weight:800; color:#111827; }
            .mfp-modal-sub { font-size:11px; color:#64748b; margin-top:2px; }
            .mfp-close-btn { border:none; background:#f1f5f9; color:#334155; width:30px; height:30px; border-radius:999px; cursor:pointer; font-size:14px; }
            .mfp-modal-body { padding:12px 16px; overflow-y:auto; display:flex; flex-direction:column; gap:12px; }
            .mfp-inline-msg { background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0; border-radius:10px; padding:8px 10px; font-size:12px; }
            .mfp-toggle-row { display:flex; align-items:center; justify-content:space-between; gap:10px; background:#f8fafc; padding:10px 12px; border-radius:12px; }
            .mfp-label-title { font-size:13px; font-weight:700; color:#1e293b; }
            .mfp-label-desc { font-size:11px; color:#64748b; margin-top:2px; }
            .mfp-section { background:#f8fafc; border-radius:14px; padding:11px 12px; }
            .mfp-sec-title { font-size:12px; font-weight:700; color:#334155; margin-bottom:8px; }
            .mfp-row-2 { display:grid; grid-template-columns:1fr 1fr; gap:8px; align-items:center; }
            .mfp-field { display:flex; flex-direction:column; gap:4px; font-size:11px; color:#64748b; }
            .mfp-input { width:100%; box-sizing:border-box; border:1px solid #cbd5e1; border-radius:10px; padding:8px 10px; font-size:13px; background:#fff; color:#0f172a; }
            .mfp-check-inline { display:flex; align-items:center; gap:6px; font-size:13px; color:#1e293b; font-weight:600; }
            .mfp-small-btn { border:none; border-radius:10px; padding:8px 10px; font-size:12px; font-weight:700; background:#e0f2fe; color:#0369a1; cursor:pointer; }
            .mfp-small-btn.ghost { background:#e2e8f0; color:#475569; }
            .mfp-hint { font-size:11px; color:#64748b; margin-top:6px; }
            .mfp-preview { margin-top:8px; display:flex; flex-direction:column; gap:6px; max-height:180px; overflow-y:auto; }
            .mfp-prev-item { background:#fff; border:1px solid #e2e8f0; border-radius:10px; padding:7px 9px; font-size:12px; color:#1e293b; }
            .mfp-prev-addr { font-size:11px; color:#64748b; margin-top:2px; }
            .mfp-modal-foot { padding:10px 16px 14px; border-top:1px solid #f1f5f9; }
            .mfp-save-btn { width:100%; border:none; border-radius:12px; padding:11px; font-size:14px; font-weight:800; background:#111827; color:#fff; cursor:pointer; }
        `;
        document.head.appendChild(style);
    }

    function getSummaryMeta() {
        const area = [state.city, state.areaLabel].filter(Boolean).join(' · ') || '点击配置区域与预算';
        return `${area} · 券后 ¥${state.budgetMin}~${state.budgetMax}`;
    }

    window.MouxiFoodPicker = {
        prepareChatContext,
        renderOrderBubble,
        enhanceLegacyReceipt,
        openSettingsModal,
        getSummaryMeta,
        exportBackupState,
        importBackupState,
        loadState,
        getState: () => ({ ...state })
    };
})();
