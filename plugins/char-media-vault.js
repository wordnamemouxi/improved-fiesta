/**
 * plugins/char-media-vault.js
 * 角色自主存图（TA相册 + 偷看相册联动）与角色专属表情包库（支持共用分组 + 角色自建分组）
 * 核心原则：平时纯文字聊天 0 Token 负担；仅当用户刚发图/表情包时才动态注入轻量可选指令；
 *          静默拦截后台指令，弹出短暂灰色 Toast 提示，不污染聊天气泡。
 */
(function () {
    'use strict';

    const DEFAULT_EXCLUSIVE_GROUP = 'TA的私藏';
    const MAX_GALLERY_PROMPT_ITEMS = 40;
    const MAX_EXCLUSIVE_STICKER_PROMPT_ITEMS = 60;

    function ensureCharFields(char) {
        if (!char || typeof char !== 'object') return char;
        if (!Array.isArray(char.gallery)) char.gallery = [];
        if (!Array.isArray(char.charStickers)) char.charStickers = [];
        if (!Array.isArray(char.charStickerDisabledGroups)) char.charStickerDisabledGroups = [];
        if (typeof char.autoSaveMediaEnabled !== 'boolean') char.autoSaveMediaEnabled = true;
        return char;
    }

    function isEnabled(char) {
        if (!char) return false;
        return char.autoSaveMediaEnabled !== false;
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatShortDate(ts) {
        if (!ts) return '';
        try {
            const d = new Date(ts);
            const m = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            return `${d.getFullYear()}-${m}-${day}`;
        } catch (_) {
            return '';
        }
    }

    function normalizePhotoName(name) {
        return String(name || '')
            .trim()
            .replace(/\s*[（(](?:来自.+?|你发的)[)）]\s*$/, '')
            .trim();
    }

    /**
     * 轻量压缩本地 base64 图片（保留外链 URL 和 GIF 动图原样）
     */
    function compressImageData(dataUrl, maxDim, quality) {
        return new Promise((resolve) => {
            if (!dataUrl || typeof dataUrl !== 'string') return resolve('');
            if (!dataUrl.startsWith('data:image/')) return resolve(dataUrl);
            if (/^data:image\/gif/i.test(dataUrl)) return resolve(dataUrl);
            try {
                const img = new Image();
                img.onload = () => {
                    try {
                        let w = img.naturalWidth || img.width;
                        let h = img.naturalHeight || img.height;
                        if (!w || !h) return resolve(dataUrl);
                        if (w > maxDim || h > maxDim) {
                            const scale = Math.min(maxDim / w, maxDim / h);
                            w = Math.max(1, Math.round(w * scale));
                            h = Math.max(1, Math.round(h * scale));
                        }
                        const canvas = document.createElement('canvas');
                        canvas.width = w;
                        canvas.height = h;
                        const ctx = canvas.getContext('2d');
                        if (!ctx) return resolve(dataUrl);
                        ctx.drawImage(img, 0, 0, w, h);
                        const isPng = /^data:image\/png/i.test(dataUrl);
                        const mime = isPng ? 'image/webp' : 'image/jpeg';
                        const out = canvas.toDataURL(mime, quality);
                        resolve(out && out.length < dataUrl.length ? out : dataUrl);
                    } catch (_) {
                        resolve(dataUrl);
                    }
                };
                img.onerror = () => resolve(dataUrl);
                img.src = dataUrl;
            } catch (_) {
                resolve(dataUrl);
            }
        });
    }

    /**
     * 获取角色当前可用的全部表情包：公共勾选分组 + 角色专属启用分组
     */
    function getAvailableStickers(char) {
        if (!char) return [];
        ensureCharFields(char);

        const sharedGroups = (char.stickerGroups || '')
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter((s) => s && s !== '未分类');

        const sharedList =
            sharedGroups.length > 0 && typeof db !== 'undefined' && Array.isArray(db.myStickers)
                ? db.myStickers.filter((s) => s && sharedGroups.includes(s.group))
                : [];

        const disabledSet = new Set(char.charStickerDisabledGroups || []);
        const exclusiveList = (char.charStickers || []).filter(
            (s) => s && s.name && s.data && !disabledSet.has(s.group || DEFAULT_EXCLUSIVE_GROUP)
        );

        const limitedExclusive =
            exclusiveList.length > MAX_EXCLUSIVE_STICKER_PROMPT_ITEMS
                ? exclusiveList.slice(0, MAX_EXCLUSIVE_STICKER_PROMPT_ITEMS)
                : exclusiveList;

        const seen = new Set();
        const merged = [];
        for (const s of [...limitedExclusive, ...sharedList]) {
            if (!s || !s.name || seen.has(s.name)) continue;
            seen.add(s.name);
            merged.push(s);
        }
        return merged;
    }

    /**
     * 查找角色发送的表情包（优先查角色专属库，再查公共绑定分组，最后全局兜底）
     */
    function findStickerForChar(char, stickerName) {
        const name = String(stickerName || '').trim();
        if (!name) return null;

        if (char && Array.isArray(char.charStickers) && char.charStickers.length > 0) {
            const disabledSet = new Set(char.charStickerDisabledGroups || []);
            const enabledHit = char.charStickers.find(
                (s) => s && s.name === name && !disabledSet.has(s.group || DEFAULT_EXCLUSIVE_GROUP)
            );
            if (enabledHit) return enabledHit;

        }

        if (typeof db !== 'undefined' && Array.isArray(db.myStickers)) {
            const groups = (char?.stickerGroups || '')
                .split(/[,，]/)
                .map((s) => s.trim())
                .filter(Boolean);
            if (groups.length > 0) {
                const groupHit = db.myStickers.find((s) => s && groups.includes(s.group) && s.name === name);
                if (groupHit) return groupHit;
            }
            const fallbackHit = db.myStickers.find((s) => s && s.name === name);
            if (fallbackHit) return fallbackHit;
        }

        return null;
    }

    /**
     * 格式化角色相册列表供提示词使用（带来源标记，且限制上限防止撑爆上下文）
     */
    function visibleGallery(char) {
        return (char.gallery || []).filter(p => p && (char.useRealGallery || p.source === 'user'));
    }

    function formatGalleryPromptNames(char) {
        if (!char || !Array.isArray(char.gallery) || char.gallery.length === 0) return '';
        const all = visibleGallery(char);
        const list = all.filter(p => p.source === 'user').concat(all.filter(p => p.source !== 'user').slice(-MAX_GALLERY_PROMPT_ITEMS)).slice(0, MAX_GALLERY_PROMPT_ITEMS);
        const myName = char.myName || '用户';
        return list
            .map((p) => {
                if (!p || !p.name) return '';
                return p.source === 'user' ? `${p.name}(来自${myName})` : p.name;
            })
            .filter(Boolean)
            .join(', ');
    }

    function hasGalleryForPrompt(char) {
        if (!char || !Array.isArray(char.gallery) || char.gallery.length === 0) return false;
        return Boolean(char.useRealGallery || char.gallery.some((p) => p && p.source === 'user'));
    }

    function findGalleryPhoto(char, pvContent) {
        if (!char || !Array.isArray(char.gallery) || char.gallery.length === 0) return null;
        const raw = String(pvContent || '').trim();
        const normalized = normalizePhotoName(raw);
        return (
            visibleGallery(char).find((item) => item && (item.name === raw || item.name === normalized)) ||
            null
        );
    }

    /**
     * 检查用户刚刚发的消息里是否包含图片或表情包
     */
    function inspectRecentUserMedia(char) {
        const result = { hasUserImage: false, hasUserSticker: false, latestImageMsg: null, latestStickerMsg: null };
        if (!char || !Array.isArray(char.history) || char.history.length === 0) return result;

        // 从最后一条消息往前扫，直到遇到上一条 assistant 消息（最多检查最近 6 条）
        let checked = 0;
        for (let i = char.history.length - 1; i >= 0 && checked < 6; i--) {
            const m = char.history[i];
            if (!m) continue;
            if (m.isThinking || m.isWithdrawn || m.isContextDisabled) continue;
            if (m.role === 'assistant') break;
            if (m.role !== 'user') continue;
            checked++;

            if (!result.latestImageMsg && extractImageFromMessage(m)) {
                result.hasUserImage = true;
                result.latestImageMsg = m;
            }
            if (!result.latestStickerMsg && extractStickerFromMessage(m)) {
                result.hasUserSticker = true;
                result.latestStickerMsg = m;
            }
        }
        return result;
    }

    function extractImageFromMessage(m) {
        if (!m) return '';
        if (Array.isArray(m.parts)) {
            const imgPart = m.parts.find((p) => p && p.type === 'image' && p.data);
            if (imgPart) return imgPart.data;
        }
        if (m.imageData && typeof m.imageData === 'string') return m.imageData;
        return '';
    }

    function extractStickerFromMessage(m) {
        if (!m) return null;
        if (m.stickerData && typeof m.stickerData === 'string') {
            const match = String(m.content || '').match(/\[(?:.+?)发送的表情包[：:](.+?)\]/i);
            return {
                data: m.stickerData,
                originalName: match ? match[1].trim() : ''
            };
        }
        const match = String(m.content || '').match(/\[(?:.+?)发送的表情包[：:](.+?)\]/i);
        if (match && typeof db !== 'undefined' && Array.isArray(db.myStickers)) {
            const name = match[1].trim();
            const found = db.myStickers.find((s) => s && s.name === name);
            if (found && found.data) {
                return { data: found.data, originalName: name };
            }
        }
        return null;
    }

    /**
     * 条件动态注入提示词：平时纯文字聊天返回空字符串（0 Token 影响）
     */
    function buildPromptInjection(char) {
        if (!char || !isEnabled(char)) return '';
        ensureCharFields(char);

        const media = inspectRecentUserMedia(char);
        if (!media.hasUserImage && !media.hasUserSticker) return '';

        const existingGroups = [
            ...new Set(
                (char.charStickers || [])
                    .map((s) => (s && s.group ? s.group.trim() : ''))
                    .filter(Boolean)
            )
        ];
        const groupHint =
            existingGroups.length > 0
                ? `（你已有的专属分组：[${existingGroups.join(', ')}]，可复用或自建新分组名）`
                : `（分组名可由你自建，如“日常”“偷她的图”等）`;

        const lines = [];
        lines.push(`<可选静默收藏指令(仅当你真的很想保存对方刚发来的图片/表情包时才偶尔使用，不显示在气泡里，不想存请完全忽略)>`);
        if (media.hasUserImage) {
            lines.push(
                `- 保存刚才的图片到你的相册: [${char.realName}保存图片到相册：{简短照片名}|{一句话简短描述，如为什么存/画面印象}]`
            );
            lines.push(
                `- 把刚才的图片存为你的专属表情包: [${char.realName}保存为表情包：{简短表情包名}|{分组名}] ${groupHint}`
            );
        } else if (media.hasUserSticker) {
            lines.push(
                `- 偷存对方刚才的表情包到你的专属表情包库: [${char.realName}保存为表情包：{简短表情包名}|{分组名}] ${groupHint}`
            );
        }
        lines.push(`</可选静默收藏指令>\n`);
        return lines.join('\n');
    }

    function ensureUniqueName(list, baseName) {
        const clean = String(baseName || '').trim() || '未命名';
        if (!Array.isArray(list) || !list.some((x) => x && x.name === clean)) return clean;
        let idx = 2;
        while (list.some((x) => x && x.name === `${clean}${idx}`)) idx++;
        return `${clean}${idx}`;
    }

    /**
     * 拦截并执行 AI 输出中的静默存图/存表情包指令，返回清理后的回复文本
     */
    function snapshot(chat) {
        const media = isEnabled(chat) ? inspectRecentUserMedia(chat) : {};
        return { ...media, owner: chat.id, archive: chat.activeArchiveId };
    }

    function extractAndHandleCommands(fullResponse, chat, isBackground, media = snapshot(chat)) {
        if (!fullResponse || typeof fullResponse !== 'string' || !chat) return fullResponse;
        const valid = m => m && m.role === 'user' && !m.isWithdrawn && !m.isContextDisabled &&
            chat.history.includes(m) && chat.activeArchiveId === media.archive && chat.id === media.owner && isEnabled(chat);
        ensureCharFields(chat);

        const albumTasks = [];
        const stickerTasks = [];

        const albumRegex = /\[([^\[\]\n]*?)保存图片到相册[：:]([^\[\]\n]+)\]/g;
        const stickerRegex = /\[([^\[\]\n]*?)保存为表情包[：:]([^\[\]\n]+)\]/g;

        let cleaned = fullResponse.replace(albumRegex, (_full, sender, payload) => {
            if (sender.trim() && ![chat.realName, chat.remarkName, chat.name].includes(sender.trim())) return '';
            const parts = String(payload || '').split(/[|｜]/);
            const name = normalizePhotoName(parts[0] || '');
            const desc = parts.slice(1).join('｜').trim();
            if (name) albumTasks.push({ name, desc });
            return '';
        });

        cleaned = cleaned.replace(stickerRegex, (_full, sender, payload) => {
            if (sender.trim() && ![chat.realName, chat.remarkName, chat.name].includes(sender.trim())) return '';
            const parts = String(payload || '').split(/[|｜]/);
            const name = String(parts[0] || '').trim();
            const group = String(parts[1] || '').trim() || DEFAULT_EXCLUSIVE_GROUP;
            if (name) stickerTasks.push({ name, group });
            return '';
        });

        if (albumTasks.length === 0 && stickerTasks.length === 0) {
            return cleaned;
        }

        // 异步执行压缩与落盘，不阻塞消息气泡渲染
        (async () => {
            try {

                const charLabel = chat.remarkName || chat.realName || 'TA';
                let changed = false;
                const toastParts = [];

                // 处理存相册
                if (albumTasks.length > 0) {
                    const imgData = extractImageFromMessage(media.latestImageMsg);
                    if (imgData && valid(media.latestImageMsg)) {
                        const compressed = await compressImageData(imgData, 960, 0.82);
                        for (const task of albumTasks) {
                            if (!valid(media.latestImageMsg)) break;
                            const duplicate = chat.gallery.find(
                                (p) => p && (p.url === compressed || p.url === imgData)
                            );
                            if (duplicate) {
                                if (task.desc && !duplicate.desc) {
                                    duplicate.desc = task.desc;
                                    changed = true;
                                }
                                continue;
                            }
                            const uniqueName = ensureUniqueName(chat.gallery, task.name);
                            chat.gallery.unshift({
                                id: `pic_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                                name: uniqueName,
                                url: compressed,
                                desc: task.desc || '',
                                source: 'user',
                                savedAt: Date.now()
                            });
                            changed = true;
                            toastParts.push(`${charLabel} 把你的图片存进了TA的相册`);
                            break; // 单轮同一张图只存一次
                        }
                    }
                }

                // 处理存表情包
                if (stickerTasks.length > 0) {
                    const stickerObj = media.latestImageMsg ? null : extractStickerFromMessage(media.latestStickerMsg);
                    const imgData = extractImageFromMessage(media.latestImageMsg);
                    const sourceType = stickerObj ? 'user_sticker' : imgData ? 'user_image' : '';
                    const rawData = stickerObj ? stickerObj.data : imgData;

                    const sourceMsg = media.latestImageMsg || media.latestStickerMsg;
                    if (rawData && valid(sourceMsg)) {
                        const compressed = await compressImageData(rawData, 360, 0.82);
                        for (const task of stickerTasks) {
                            if (!valid(sourceMsg)) break;
                            const duplicate = chat.charStickers.find(
                                (s) => s && (s.data === compressed || s.data === rawData)
                            );
                            if (duplicate) continue;

                            const uniqueName = ensureUniqueName(chat.charStickers, task.name);
                            chat.charStickers.unshift({
                                id: `cstk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                                name: uniqueName,
                                data: compressed,
                                group: task.group || DEFAULT_EXCLUSIVE_GROUP,
                                source: sourceType || 'user_sticker',
                                savedAt: Date.now()
                            });
                            changed = true;
                            toastParts.push(
                                sourceType === 'user_sticker'
                                    ? `${charLabel} 偷存了你的表情包（${task.group}）`
                                    : `${charLabel} 把你的图片存成了表情包（${task.group}）`
                            );
                            break; // 单轮同一张图只存一次
                        }
                    }
                }

                if (changed) {
                    if (typeof saveData === 'function') await saveData();
                    if (!isBackground && toastParts.length > 0 && typeof showToast === 'function') {
                        showToast(toastParts.join(' · '));
                    }
                }
            } catch (err) {
                console.error('[CharMediaVault] 保存媒体失败:', err);
            }
        })();

        return cleaned.replace(/\n{3,}/g, '\n\n').trim();
    }

    /**
     * 偷看手机 -> 相册 联动：把来自用户的真实照片置顶展示在偷看相册网格里
     */
    function prependSavedPhotosToPeekAlbum(grid, char) {
        if (!grid || !char || !Array.isArray(char.gallery)) return 0;
        const userPhotos = char.gallery.filter((p) => p && p.source === 'user' && p.url);
        if (userPhotos.length === 0) return 0;

        const myName = char.myName || '你';
        userPhotos.forEach((photo) => {
            const photoEl = document.createElement('div');
            photoEl.className = 'album-photo cmv-peek-real-photo';
            photoEl.style.position = 'relative';

            const img = document.createElement('img');
            img.src = photo.url;
            img.alt = photo.name || '来自你的照片';
            img.style.objectFit = 'cover';
            img.style.width = '100%';
            img.style.height = '100%';
            photoEl.appendChild(img);

            const badge = document.createElement('span');
            badge.textContent = '来自你';
            badge.style.cssText =
                'position:absolute;left:4px;top:4px;font-size:10px;line-height:1.2;padding:2px 5px;border-radius:999px;background:rgba(0,0,0,0.58);color:#fff;pointer-events:none;';
            photoEl.appendChild(badge);

            photoEl.addEventListener('click', () => {
                const modal = document.getElementById('peek-photo-modal');
                const imgContainer = document.getElementById('peek-photo-image-container');
                const descriptionEl = document.getElementById('peek-photo-description');
                if (!modal || !imgContainer || !descriptionEl) return;

                imgContainer.innerHTML = `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#111;border-radius:8px;overflow:hidden;"><img src="${escapeHtml(photo.url)}" alt="${escapeHtml(photo.name)}" style="max-width:100%;max-height:100%;object-fit:contain;"></div>`;
                const dateStr = formatShortDate(photo.savedAt);
                const noteText = photo.desc ? `「${photo.desc}」` : '（未写批注）';
                descriptionEl.textContent = `来自 ${myName}${dateStr ? ' · ' + dateStr : ''}｜${photo.name}：${noteText}`;
                modal.classList.add('visible');
            });

            grid.appendChild(photoEl);
        });
        return userPhotos.length;
    }

    // ==================== 角色专属表情包管理 UI ====================

    let activeGroupFilter = '__ALL__';

    function injectStyles() {
        if (document.getElementById('cmv-styles')) return;
        const style = document.createElement('style');
        style.id = 'cmv-styles';
        style.textContent = `
            .cmv-settings-bar {
                margin-top: 10px;
                padding: 10px 12px;
                border-radius: 10px;
                background: rgba(0, 0, 0, 0.03);
                border: 1px solid rgba(0, 0, 0, 0.06);
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
            .cmv-settings-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                font-size: 13px;
            }
            .cmv-vault-btn {
                width: 100%;
                padding: 8px 12px;
                border-radius: 8px;
                border: 1px solid var(--primary-color, #4f7cff);
                background: transparent;
                color: var(--primary-color, #4f7cff);
                font-size: 13px;
                font-weight: 500;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: space-between;
            }
            .cmv-vault-btn:active { opacity: 0.75; }
            .cmv-modal-box {
                max-width: 440px;
                width: 92%;
                max-height: 82vh;
                display: flex;
                flex-direction: column;
            }
            .cmv-group-bar {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                margin-bottom: 10px;
                max-height: 92px;
                overflow-y: auto;
            }
            .cmv-group-chip {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                padding: 4px 10px;
                border-radius: 999px;
                font-size: 12px;
                background: #f2f3f5;
                color: #444;
                cursor: pointer;
                user-select: none;
                border: 1px solid transparent;
            }
            .cmv-group-chip.active {
                background: var(--primary-color, #4f7cff);
                color: #fff;
            }
            .cmv-group-chip.disabled-group {
                opacity: 0.55;
                text-decoration: line-through;
            }
            .cmv-group-toggle {
                font-size: 11px;
                padding: 0 3px;
                border-radius: 4px;
                background: rgba(0,0,0,0.12);
                cursor: pointer;
            }
            .cmv-grid {
                display: grid;
                grid-template-columns: repeat(3, 1fr);
                gap: 8px;
                overflow-y: auto;
                flex: 1;
                min-height: 140px;
                max-height: 45vh;
                padding: 2px;
            }
            .cmv-card {
                border: 1px solid #ececec;
                border-radius: 8px;
                padding: 6px;
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: 4px;
                background: #fff;
                cursor: pointer;
                position: relative;
            }
            .cmv-card img {
                width: 72px;
                height: 72px;
                object-fit: contain;
                border-radius: 6px;
                background: #fafafa;
            }
            .cmv-card-name {
                font-size: 12px;
                color: #333;
                width: 100%;
                text-align: center;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .cmv-card-meta {
                font-size: 10px;
                color: #888;
                width: 100%;
                text-align: center;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .cmv-source-tag {
                position: absolute;
                top: 4px;
                left: 4px;
                font-size: 9px;
                padding: 1px 4px;
                border-radius: 4px;
                background: rgba(0, 0, 0, 0.55);
                color: #fff;
            }
            .cmv-user-badge {
                display: inline-block;
                font-size: 10px;
                padding: 1px 6px;
                border-radius: 999px;
                background: #eef4ff;
                color: #3b6ef6;
                margin-left: 6px;
                vertical-align: middle;
                font-weight: 500;
            }
        `;
        document.head.appendChild(style);
    }

    function getCurrentPrivateChar() {
        if (typeof currentChatType !== 'undefined' && currentChatType !== 'private') return null;
        if (typeof db === 'undefined' || !Array.isArray(db.characters)) return null;
        return db.characters.find((c) => c.id === currentChatId) || null;
    }

    function ensureVaultModal() {
        if (document.getElementById('char-exclusive-sticker-modal')) return;
        const overlay = document.createElement('div');
        overlay.id = 'char-exclusive-sticker-modal';
        overlay.className = 'modal-overlay';
        overlay.style.zIndex = '10002';
        overlay.innerHTML = `
            <div class="modal-window cmv-modal-box">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
                    <h3 id="cmv-modal-title" style="margin:0;font-size:16px;">TA的专属表情包</h3>
                    <button type="button" id="cmv-close-btn" class="btn btn-neutral btn-small" style="padding:4px 10px;">关闭</button>
                </div>
                <div style="font-size:12px;color:#777;margin-bottom:8px;">
                    角色偷存的表情包、存的图或自建分组会收在这里；点分组右侧开关可停用/启用该分组。
                </div>
                <div id="cmv-group-bar" class="cmv-group-bar"></div>
                <div id="cmv-grid" class="cmv-grid"></div>
                <div style="display:flex;gap:8px;margin-top:12px;">
                    <button type="button" id="cmv-add-sticker-btn" class="btn btn-primary" style="flex:1;padding:8px;">+ 添加专属表情包</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) overlay.classList.remove('visible');
        });
        document.getElementById('cmv-close-btn').addEventListener('click', () => {
            overlay.classList.remove('visible');
        });
        document.getElementById('cmv-add-sticker-btn').addEventListener('click', () => {
            openAddOrEditStickerModal(null);
        });
    }

    function ensureEditStickerModal() {
        if (document.getElementById('cmv-edit-sticker-modal')) return;
        const overlay = document.createElement('div');
        overlay.id = 'cmv-edit-sticker-modal';
        overlay.className = 'modal-overlay';
        overlay.style.zIndex = '10003';
        overlay.innerHTML = `
            <div class="modal-window" style="max-width:380px;width:90%;">
                <h3 id="cmv-edit-title" style="margin-top:0;">添加专属表情包</h3>
                <form id="cmv-edit-form">
                    <input type="hidden" id="cmv-edit-id">
                    <div id="cmv-edit-preview" style="width:100%;height:110px;background:#f8f8f8;border:1px dashed #ddd;border-radius:8px;margin-bottom:10px;display:flex;align-items:center;justify-content:center;color:#aaa;background-size:contain;background-repeat:no-repeat;background-position:center;">预览</div>
                    <div class="form-group">
                        <label>表情包名称</label>
                        <input type="text" id="cmv-edit-name" placeholder="例如：无语猫猫" required>
                    </div>
                    <div class="form-group">
                        <label>分组名称（可填已有分组或新分组）</label>
                        <input type="text" id="cmv-edit-group" placeholder="例如：TA的私藏" required>
                    </div>
                    <div class="form-group">
                        <label>图片链接（或下方本地上传）</label>
                        <input type="text" id="cmv-edit-url" placeholder="https://... 或本地上传">
                    </div>
                    <input type="file" id="cmv-edit-file" accept="image/*" style="display:none;">
                    <label for="cmv-edit-file" class="btn btn-secondary" style="width:100%;margin-bottom:10px;text-align:center;">本地上传图片</label>
                    <div style="display:flex;gap:8px;">
                        <button type="submit" class="btn btn-primary" style="flex:1;">保存</button>
                        <button type="button" id="cmv-edit-delete-btn" class="btn btn-danger" style="display:none;">删除</button>
                        <button type="button" id="cmv-edit-cancel-btn" class="btn btn-neutral">取消</button>
                    </div>
                </form>
            </div>
        `;
        document.body.appendChild(overlay);

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) overlay.classList.remove('visible');
        });
        document.getElementById('cmv-edit-cancel-btn').addEventListener('click', () => {
            overlay.classList.remove('visible');
        });

        const fileInput = document.getElementById('cmv-edit-file');
        const urlInput = document.getElementById('cmv-edit-url');
        const preview = document.getElementById('cmv-edit-preview');

        urlInput.addEventListener('input', () => {
            const v = urlInput.value.trim();
            if (v) {
                preview.style.backgroundImage = `url('${v}')`;
                preview.textContent = '';
            } else {
                preview.style.backgroundImage = '';
                preview.textContent = '预览';
            }
        });

        fileInput.addEventListener('change', () => {
            const file = fileInput.files && fileInput.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async (ev) => {
                const compressed = await compressImageData(ev.target.result, 360, 0.82);
                urlInput.value = compressed;
                preview.style.backgroundImage = `url('${compressed}')`;
                preview.textContent = '';
            };
            reader.readAsDataURL(file);
            fileInput.value = '';
        });

        document.getElementById('cmv-edit-delete-btn').addEventListener('click', async () => {
            const char = getCurrentPrivateChar();
            const id = document.getElementById('cmv-edit-id').value;
            if (!char || !id) return;
            if (!confirm('确定删除这张角色专属表情包吗？')) return;
            char.charStickers = (char.charStickers || []).filter((s) => s.id !== id);
            if (typeof saveData === 'function') await saveData();
            overlay.classList.remove('visible');
            renderVaultModal(char);
            refreshSettingsBar(char);
            if (typeof showToast === 'function') showToast('已删除');
        });

        document.getElementById('cmv-edit-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const char = getCurrentPrivateChar();
            if (!char) return;
            ensureCharFields(char);

            const id = document.getElementById('cmv-edit-id').value;
            const name = document.getElementById('cmv-edit-name').value.trim();
            const group = document.getElementById('cmv-edit-group').value.trim() || DEFAULT_EXCLUSIVE_GROUP;
            const data = document.getElementById('cmv-edit-url').value.trim();

            if (!name || !data) {
                if (typeof showToast === 'function') showToast('请填写名称并提供图片');
                return;
            }

            if (id) {
                const idx = char.charStickers.findIndex((s) => s.id === id);
                if (idx > -1) {
                    char.charStickers[idx] = { ...char.charStickers[idx], name, group, data };
                }
            } else {
                const uniqueName = ensureUniqueName(char.charStickers, name);
                char.charStickers.unshift({
                    id: `cstk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    name: uniqueName,
                    group,
                    data,
                    source: 'manual',
                    savedAt: Date.now()
                });
            }

            if (typeof saveData === 'function') await saveData();
            overlay.classList.remove('visible');
            renderVaultModal(char);
            refreshSettingsBar(char);
            if (typeof showToast === 'function') showToast('保存成功');
        });
    }

    function openAddOrEditStickerModal(sticker) {
        ensureEditStickerModal();
        const overlay = document.getElementById('cmv-edit-sticker-modal');
        const preview = document.getElementById('cmv-edit-preview');
        const delBtn = document.getElementById('cmv-edit-delete-btn');

        if (sticker) {
            document.getElementById('cmv-edit-title').textContent = '编辑专属表情包';
            document.getElementById('cmv-edit-id').value = sticker.id;
            document.getElementById('cmv-edit-name').value = sticker.name || '';
            document.getElementById('cmv-edit-group').value = sticker.group || DEFAULT_EXCLUSIVE_GROUP;
            document.getElementById('cmv-edit-url').value = sticker.data || '';
            preview.style.backgroundImage = sticker.data ? `url('${sticker.data}')` : '';
            preview.textContent = sticker.data ? '' : '预览';
            delBtn.style.display = 'inline-block';
        } else {
            document.getElementById('cmv-edit-title').textContent = '添加专属表情包';
            document.getElementById('cmv-edit-id').value = '';
            document.getElementById('cmv-edit-name').value = '';
            document.getElementById('cmv-edit-group').value =
                activeGroupFilter !== '__ALL__' ? activeGroupFilter : DEFAULT_EXCLUSIVE_GROUP;
            document.getElementById('cmv-edit-url').value = '';
            preview.style.backgroundImage = '';
            preview.textContent = '预览';
            delBtn.style.display = 'none';
        }
        overlay.classList.add('visible');
    }

    function renderVaultModal(char) {
        if (!char) return;
        ensureCharFields(char);
        ensureVaultModal();

        const titleEl = document.getElementById('cmv-modal-title');
        const groupBar = document.getElementById('cmv-group-bar');
        const grid = document.getElementById('cmv-grid');
        const charLabel = char.remarkName || char.realName || 'TA';
        titleEl.textContent = `${charLabel} 的专属表情包 (${char.charStickers.length})`;

        const groups = [
            ...new Set(char.charStickers.map((s) => (s && s.group ? s.group : DEFAULT_EXCLUSIVE_GROUP)))
        ];
        if (activeGroupFilter !== '__ALL__' && !groups.includes(activeGroupFilter)) {
            activeGroupFilter = '__ALL__';
        }

        groupBar.innerHTML = '';
        const allChip = document.createElement('span');
        allChip.className = `cmv-group-chip ${activeGroupFilter === '__ALL__' ? 'active' : ''}`;
        allChip.textContent = `全部 (${char.charStickers.length})`;
        allChip.addEventListener('click', () => {
            activeGroupFilter = '__ALL__';
            renderVaultModal(char);
        });
        groupBar.appendChild(allChip);

        const disabledSet = new Set(char.charStickerDisabledGroups || []);
        groups.forEach((g) => {
            const count = char.charStickers.filter((s) => (s.group || DEFAULT_EXCLUSIVE_GROUP) === g).length;
            const isDisabled = disabledSet.has(g);
            const chip = document.createElement('span');
            chip.className = `cmv-group-chip ${activeGroupFilter === g ? 'active' : ''} ${isDisabled ? 'disabled-group' : ''}`;

            const label = document.createElement('span');
            label.textContent = `${g} (${count})`;
            label.addEventListener('click', () => {
                activeGroupFilter = g;
                renderVaultModal(char);
            });

            const toggle = document.createElement('span');
            toggle.className = 'cmv-group-toggle';
            toggle.title = isDisabled ? '点击启用该分组' : '点击停用该分组';
            toggle.textContent = isDisabled ? '停' : '用';
            toggle.addEventListener('click', async (ev) => {
                ev.stopPropagation();
                if (disabledSet.has(g)) {
                    char.charStickerDisabledGroups = char.charStickerDisabledGroups.filter((x) => x !== g);
                } else {
                    char.charStickerDisabledGroups.push(g);
                }
                if (typeof saveData === 'function') await saveData();
                renderVaultModal(char);
                refreshSettingsBar(char);
            });

            chip.appendChild(label);
            chip.appendChild(toggle);
            groupBar.appendChild(chip);
        });

        grid.innerHTML = '';
        const items =
            activeGroupFilter === '__ALL__'
                ? char.charStickers
                : char.charStickers.filter((s) => (s.group || DEFAULT_EXCLUSIVE_GROUP) === activeGroupFilter);

        if (items.length === 0) {
            grid.innerHTML =
                '<div style="grid-column:1/-1;text-align:center;color:#999;padding:30px 10px;font-size:13px;">还没有专属表情包~ 聊天发图/表情包时 TA 可能会悄悄偷存，也可以点下方手动添加。</div>';
            return;
        }

        items.forEach((stk) => {
            const card = document.createElement('div');
            card.className = 'cmv-card';

            const sourceLabel =
                stk.source === 'user_sticker'
                    ? '偷自表情包'
                    : stk.source === 'user_image'
                    ? '存自你的图'
                    : '手动';

            card.innerHTML = `
                <span class="cmv-source-tag">${sourceLabel}</span>
                <img src="${escapeHtml(stk.data)}" alt="${escapeHtml(stk.name)}">
                <div class="cmv-card-name" title="${escapeHtml(stk.name)}">${escapeHtml(stk.name)}</div>
                <div class="cmv-card-meta">${escapeHtml(stk.group || DEFAULT_EXCLUSIVE_GROUP)}</div>
            `;
            card.addEventListener('click', () => openAddOrEditStickerModal(stk));
            grid.appendChild(card);
        });
    }

    function openExclusiveStickerVault() {
        const char = getCurrentPrivateChar();
        if (!char) {
            if (typeof showToast === 'function') showToast('请先进入私聊角色设置');
            return;
        }
        renderVaultModal(char);
        document.getElementById('char-exclusive-sticker-modal').classList.add('visible');
    }

    /**
     * 在聊天设置页的公共表情包分组下方挂载“角色专属表情包”入口与开关
     */
    function refreshSettingsBar(char) {
        const container = document.getElementById('setting-char-sticker-groups-container');
        if (!container || !container.parentElement) return;
        const targetChar = char || getCurrentPrivateChar();
        if (!targetChar) return;
        ensureCharFields(targetChar);

        let bar = document.getElementById('cmv-char-settings-bar');
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'cmv-char-settings-bar';
            bar.className = 'cmv-settings-bar';
            container.parentElement.appendChild(bar);
        }

        const total = targetChar.charStickers.length;
        const groupCount = new Set(targetChar.charStickers.map((s) => s.group || DEFAULT_EXCLUSIVE_GROUP)).size;
        const checked = targetChar.autoSaveMediaEnabled !== false ? 'checked' : '';

        bar.innerHTML = `
            <div class="cmv-settings-row">
                <span>允许TA自主存图到相册 / 偷存表情包</span>
                <input type="checkbox" id="cmv-auto-save-toggle" ${checked} style="width:18px;height:18px;cursor:pointer;">
            </div>
            <button type="button" id="cmv-open-vault-btn" class="cmv-vault-btn">
                <span>管理TA的专属表情包栏</span>
                <span style="font-size:12px;opacity:0.85;">${total} 张 · ${groupCount} 分组 ›</span>
            </button>
        `;

        const toggle = document.getElementById('cmv-auto-save-toggle');
        toggle.addEventListener('change', async () => {
            targetChar.autoSaveMediaEnabled = toggle.checked;
            if (typeof saveData === 'function') await saveData();
        });

        document.getElementById('cmv-open-vault-btn').addEventListener('click', () => {
            openExclusiveStickerVault();
        });
    }

    function hookPeekAlbum() {
        if (typeof window.renderPeekAlbum !== 'function' || window.renderPeekAlbum.__cmvWrapped) return;
        const origRenderPeekAlbum = window.renderPeekAlbum;
        const wrapped = function (photos) {
            origRenderPeekAlbum.apply(this, arguments);
            try {
                const screen = document.getElementById('peek-album-screen');
                const grid = screen && screen.querySelector('.album-grid');
                if (!grid) return;
                const peekChar = getCurrentPrivateChar();
                if (!peekChar) return;
                const userPhotos = (peekChar.gallery || []).filter((p) => p && p.source === 'user' && p.url);
                if (userPhotos.length === 0) return;

                // 如果原本只有占位文字，清掉占位文字
                const placeholder = grid.querySelector('.placeholder-text');
                if (placeholder) placeholder.remove();

                const frag = document.createDocumentFragment();
                const tempHost = document.createElement('div');
                prependSavedPhotosToPeekAlbum(tempHost, peekChar);
                while (tempHost.firstChild) frag.appendChild(tempHost.firstChild);
                grid.insertBefore(frag, grid.firstChild);
            } catch (err) {
                console.error('[CharMediaVault] 偷看相册挂载失败:', err);
            }
        };
        wrapped.__cmvWrapped = true;
        window.renderPeekAlbum = wrapped;
    }

    function initObservers() {
        injectStyles();
        hookPeekAlbum();

    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initObservers);
    } else {
        initObservers();
    }

    window.CharMediaVault = {
        snapshot,
        ensureCharFields,
        isEnabled,
        getAvailableStickers,
        findStickerForChar,
        formatGalleryPromptNames,
        hasGalleryForPrompt,
        findGalleryPhoto,
        buildPromptInjection,
        extractAndHandleCommands,
        prependSavedPhotosToPeekAlbum,
        openExclusiveStickerVault,
        refreshSettingsBar
    };
})();
