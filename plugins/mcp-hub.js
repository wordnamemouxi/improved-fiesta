/**
 * Mouxi MCP Hub Plugin (独立主界面 MCP 工具中心)
 * 支持标准 Streamable HTTP (JSON-RPC 2.0) MCP 服务接入：
 * - 自动优先走 Android 原生 HTTP 桥接 (window.mouxiMcpHttpRequest / window.MouxiAndroid.mcpRequest)，无桥接时降级为 fetch
 * - 服务级与工具级角色权限 + 写操作/支付类工具默认关闭 + 执行前弹窗确认
 * - 角色级授权、单轮调用次数熔断、调用日志
 */
(() => {
    'use strict';

    if (window.__mouxiMcpHubLoaded) return;
    window.__mouxiMcpHubLoaded = true;

    const LS_KEY = 'mouxi_mcp_hub_v1';
    const LOG_LS_KEY = 'mouxi_mcp_logs_v1';
    const STYLE_ID = 'mouxi-mcp-hub-style';
    const MODAL_ID = 'mouxi-mcp-hub-modal';
    const CONFIRM_ID = 'mouxi-mcp-confirm-modal';
    const FORM_ID = 'mouxi-mcp-form-modal';
    const MAX_LOGS = 80;
    const MAX_RESULT_CHARS = 3500;

    const RISKY_TOOL_RE = /(?:^|[_\-\s])(pay|payment|checkout|order|buy|purchase|cart|add[\s_]+to[\s_]+cart|alipay|wechat[\s_]+pay|submit|publish|post|create[\s_]+note|create|comment|reply|like|unlike|favorite|collect|follow|unfollow|delete|remove|cancel|send|transfer|withdraw|upload|file[\s_]+upload|set[\s_]+input[\s_]+files|edit|update|modify|write|save|clear|reset|exec|execute|shell|eval|evaluate|run[\s_]+code|run[\s_]+script|run[\s_]+command|script|click|dblclick|tap|type|fill|fill[\s_]+form|press[\s_]+key|select[\s_]+option|drag|handle[\s_]+dialog|accept[\s_]+dialog|install|click[\s_]+pay|confirm[\s_]+order|login|logout|sign[\s_]+in|sign[\s_]+out|register|subscribe|unsubscribe|share|repost|forward)(?:$|[_\-\s])|(?:支付|下单|付款|结算|加购|购物车|点击|输入|填写|拖拽|弹窗|提交|发布|发帖|评论|回复|点赞|收藏|关注|取关|删除|移除|取消|转账|发送|上传|修改|编辑|写入|执行|运行代码|脚本|登录|退出)/i;
    const SAFE_READONLY_NAME_RE = /^(?:check|get|list|is|read|fetch|query|search|find|view|show|inspect|snapshot|screenshot|take_screenshot|browser_snapshot|browser_take_screenshot|browser_navigate|browser_navigate_back|browser_console_messages|browser_network_requests|browser_tabs|browser_wait_for|user_profile)(?:$|[_\-\s])/i;

    const PRESETS = [
        {
            id: 'xhs',
            label: '小红书 MCP',
            name: '小红书 MCP (xiaohongshu-mcp)',
            url: 'http://127.0.0.1:18060/mcp',
            authType: 'none',
            token: '',
            customHeaders: '',
            timeoutMs: 30000,
            hint: '默认端口 18060，手机连电脑时请把 127.0.0.1 换成电脑的局域网或 ZeroTier IP'
        },
        {
            id: 'playwright',
            label: '逛店/浏览 MCP',
            name: 'Playwright 逛店浏览 MCP',
            url: 'http://127.0.0.1:8931/mcp',
            authType: 'none',
            token: '',
            customHeaders: '',
            timeoutMs: 35000,
            hint: '建议只开启页面打开、截图、读取文本/搜索类工具，支付与提交类保持关闭'
        },
        {
            id: 'custom',
            label: '自定义 HTTP MCP',
            name: '自定义 MCP 服务',
            url: 'https://',
            authType: 'bearer',
            token: '',
            customHeaders: '',
            timeoutMs: 25000,
            hint: '支持标准 Streamable HTTP (JSON-RPC 2.0) 协议的远程或本地 MCP 服务'
        }
    ];

    const DEFAULT_STATE = {
        enabled: true,
        maxCallsPerTurn: 2,
        globalAllowAllChars: true,
        allowedCharIds: [],
        servers: []
    };

    let state = loadState();
    let logs = loadLogs();
    let activeTab = 'servers';
    let expandedServers = {};
    let busyServerIds = {};
    let rpcSeq = 1;

    function loadState() {
        try {
            const raw = localStorage.getItem(LS_KEY);
            if (!raw) return cloneDefaultState();
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return cloneDefaultState();
            return {
                enabled: parsed.enabled !== false,
                maxCallsPerTurn: clampInt(parsed.maxCallsPerTurn, 1, 3, 2),
                globalAllowAllChars: parsed.globalAllowAllChars !== false,
                allowedCharIds: Array.isArray(parsed.allowedCharIds) ? parsed.allowedCharIds.map(String) : [],
                servers: Array.isArray(parsed.servers) ? parsed.servers.map(normalizeServer) : []
            };
        } catch {
            return cloneDefaultState();
        }
    }

    function cloneDefaultState() {
        return {
            enabled: true,
            maxCallsPerTurn: 2,
            globalAllowAllChars: true,
            allowedCharIds: [],
            servers: []
        };
    }

    function normalizeServer(s) {
        const obj = (s && typeof s === 'object') ? s : {};
        return {
            id: String(obj.id || ('srv_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7))),
            name: String(obj.name || '未命名 MCP').trim(),
            url: String(obj.url || '').trim(),
            enabled: obj.enabled !== false,
            authType: obj.authType === 'bearer' ? 'bearer' : 'none',
            token: String(obj.token || ''),
            customHeaders: String(obj.customHeaders || ''),
            timeoutMs: clampInt(obj.timeoutMs, 3000, 120000, 25000),
            lastCheckedAt: obj.lastCheckedAt || null,
            lastStatus: String(obj.lastStatus || ''),
            syncedUrl: String(obj.syncedUrl || obj.url || '').trim(),
            protocolSessionId: String(obj.protocolSessionId || ''),
            protocolSessionUrl: String(obj.protocolSessionUrl || (obj.protocolSessionId ? (obj.syncedUrl || obj.url || '') : '')).trim(),
            restrictChars: Boolean(obj.restrictChars),
            allowedCharIds: Array.isArray(obj.allowedCharIds)
                ? Array.from(new Set(obj.allowedCharIds.map(String).filter(Boolean)))
                : [],
            tools: Array.isArray(obj.tools) ? obj.tools.map(normalizeTool) : []
        };
    }

    function normalizeTool(t) {
        const obj = (t && typeof t === 'object') ? t : {};
        const name = String(obj.name || '').trim();
        const description = String(obj.description || '').trim();
        const annotations = (obj.annotations && typeof obj.annotations === 'object') ? obj.annotations : null;
        const detectedRisky = isRiskyTool(name, description, annotations);
        const risky = detectedRisky || Boolean(obj.risky);
        const wasNonRisky = obj.risky === false && detectedRisky;
        return {
            name,
            description,
            inputSchema: (obj.inputSchema && typeof obj.inputSchema === 'object') ? obj.inputSchema : {},
            annotations,
            risky,
            enabled: wasNonRisky ? false : (typeof obj.enabled === 'boolean' ? obj.enabled : !risky),
            confirmBeforeRun: wasNonRisky ? true : (typeof obj.confirmBeforeRun === 'boolean' ? obj.confirmBeforeRun : risky),
            restrictChars: Boolean(obj.restrictChars),
            allowedCharIds: Array.isArray(obj.allowedCharIds)
                ? Array.from(new Set(obj.allowedCharIds.map(String).filter(Boolean)))
                : []
        };
    }

    function splitIdentifierWords(str) {
        return String(str || '')
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
            .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .replace(/[_\-\/\.]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function isRiskyTool(name, description, annotations) {
        if (annotations && typeof annotations === 'object') {
            if (annotations.destructiveHint === true) return true;
            if (annotations.readOnlyHint === false) return true;
        }
        const nRaw = String(name || '').trim();
        const nNorm = splitIdentifierWords(nRaw);
        const dNorm = splitIdentifierWords(description || '');
        if (/^check login status$/i.test(nNorm)) return false;
        if (RISKY_TOOL_RE.test(nRaw) || RISKY_TOOL_RE.test(nNorm)) {
            return true;
        }
        // 工具名本身明确只读（如 browser_snapshot / search_feeds / getFeedDetail）时不因描述背景词误伤，
        // 否则继续检查描述中的高风险动词
        if (!SAFE_READONLY_NAME_RE.test(nRaw) && !SAFE_READONLY_NAME_RE.test(nNorm)) {
            if (RISKY_TOOL_RE.test(String(description || '')) || RISKY_TOOL_RE.test(dNorm)) {
                return true;
            }
        }
        return false;
    }

    function saveState() {
        try {
            localStorage.setItem(LS_KEY, JSON.stringify(state));
        } catch (e) {
            console.warn('[McpHub] saveState failed:', e);
        }
    }

    function loadLogs() {
        try {
            const raw = localStorage.getItem(LOG_LS_KEY);
            if (!raw) return [];
            const arr = JSON.parse(raw);
            return Array.isArray(arr) ? arr.slice(0, MAX_LOGS) : [];
        } catch {
            return [];
        }
    }

    function saveLogs() {
        try {
            localStorage.setItem(LOG_LS_KEY, JSON.stringify(logs.slice(0, MAX_LOGS)));
        } catch {}
    }

    function pushLog(entry) {
        logs.unshift({
            id: 'log_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            ts: Date.now(),
            ...entry
        });
        if (logs.length > MAX_LOGS) logs = logs.slice(0, MAX_LOGS);
        saveLogs();
    }

    function clampInt(val, min, max, fallback) {
        const n = parseInt(val, 10);
        if (Number.isNaN(n)) return fallback;
        return Math.max(min, Math.min(max, n));
    }

    function escHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function toast(msg) {
        try {
            if (typeof window.showToast === 'function') {
                window.showToast(msg, 2400);
                return;
            }
        } catch {}
        console.log('[McpHub]', msg);
    }

    function hasNativeBridge() {
        return typeof window.mouxiMcpHttpRequest === 'function'
            || Boolean(window.MouxiAndroid && typeof window.MouxiAndroid.mcpRequest === 'function');
    }

    function parseCustomHeaders(raw) {
        const headers = {};
        const text = String(raw || '').trim();
        if (!text) return headers;
        if (text.startsWith('{')) {
            try {
                const obj = JSON.parse(text);
                if (obj && typeof obj === 'object') {
                    for (const [k, v] of Object.entries(obj)) {
                        if (k && v != null) headers[String(k).trim()] = String(v).trim();
                    }
                    return headers;
                }
            } catch {}
        }
        text.split(/\r?\n/).forEach(line => {
            const idx = line.indexOf(':');
            if (idx > 0) {
                const k = line.slice(0, idx).trim();
                const v = line.slice(idx + 1).trim();
                if (k) headers[k] = v;
            }
        });
        return headers;
    }

    function normalizeHeadersMap(rawHeaders) {
        const out = {};
        if (!rawHeaders) return out;
        if (typeof rawHeaders.forEach === 'function') {
            rawHeaders.forEach((v, k) => {
                out[String(k).toLowerCase()] = String(v);
            });
            return out;
        }
        if (typeof rawHeaders === 'object') {
            for (const [k, v] of Object.entries(rawHeaders)) {
                out[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
            }
        }
        return out;
    }

    async function httpPost(url, headers, bodyStr, timeoutMs) {
        const safeTimeout = clampInt(timeoutMs, 3000, 120000, 25000);

        // 1. 优先走 Android 原生异步桥接（Part 2 android-bridge.js 提供）
        if (typeof window.mouxiMcpHttpRequest === 'function') {
            const res = await window.mouxiMcpHttpRequest({
                url,
                method: 'POST',
                headers,
                body: bodyStr,
                timeoutMs: safeTimeout
            });
            if (!res || res.error) {
                throw new Error(res?.error || '原生桥接请求失败');
            }
            return {
                status: Number(res.status || 200),
                ok: res.ok !== undefined ? Boolean(res.ok) : (Number(res.status || 200) >= 200 && Number(res.status || 200) < 300),
                headers: normalizeHeadersMap(res.headers),
                text: String(res.body ?? res.text ?? '')
            };
        }

        // 2. 兼容直接注入的 MouxiAndroid.mcpRequest
        if (window.MouxiAndroid && typeof window.MouxiAndroid.mcpRequest === 'function') {
            const raw = window.MouxiAndroid.mcpRequest(JSON.stringify({
                url,
                method: 'POST',
                headers,
                body: bodyStr,
                timeoutMs: safeTimeout
            }));
            const res = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!res || res.error) {
                throw new Error(res?.error || '原生桥接请求失败');
            }
            return {
                status: Number(res.status || 200),
                ok: res.ok !== undefined ? Boolean(res.ok) : (Number(res.status || 200) >= 200 && Number(res.status || 200) < 300),
                headers: normalizeHeadersMap(res.headers),
                text: String(res.body ?? res.text ?? '')
            };
        }

        // 3. 浏览器/WebView fetch 降级
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), safeTimeout) : null;
        try {
            const resp = await fetch(url, {
                method: 'POST',
                headers,
                body: bodyStr,
                signal: controller ? controller.signal : undefined
            });
            const text = await resp.text();
            return {
                status: resp.status,
                ok: resp.ok,
                headers: normalizeHeadersMap(resp.headers),
                text
            };
        } catch (err) {
            if (err && err.name === 'AbortError') {
                throw new Error(`请求超时（>${Math.round(safeTimeout / 1000)}s）`);
            }
            const msg = String(err?.message || err || '网络请求失败');
            if (/failed to fetch|networkerror|load failed|cors/i.test(msg)) {
                const isHttp = /^http:\/\//i.test(url);
                throw new Error(
                    isHttp
                        ? '网络被拦截（WebView 禁止明文 HTTP 或被 CORS 拦截；装好原生桥接 APK 后即可直连局域网/ZeroTier）'
                        : '网络请求失败（可能被目标站点 CORS 拦截或地址不可达）'
                );
            }
            throw err;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    function isValidRpcResponseObj(obj, expectedId) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
        const hasPayload = Object.prototype.hasOwnProperty.call(obj, 'result')
            || Object.prototype.hasOwnProperty.call(obj, 'error');
        if (!hasPayload) return false;
        if (expectedId !== undefined && obj.id !== expectedId) return false;
        return true;
    }

    function parseJsonRpcResponse(text, expectedId) {
        const trimmed = String(text || '').trim();
        if (!trimmed) return null;

        // 直接 JSON
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            let parsed;
            try {
                parsed = JSON.parse(trimmed);
            } catch (e) {
                throw new Error('MCP 返回了无效 JSON：' + trimmed.slice(0, 120));
            }
            if (Array.isArray(parsed)) {
                const matched = parsed.find(x => isValidRpcResponseObj(x, expectedId));
                if (!matched) {
                    throw new Error(`MCP 响应中未找到匹配请求 ID (${expectedId}) 的结果`);
                }
                return matched;
            }
            if (!isValidRpcResponseObj(parsed, expectedId)) {
                const gotId = parsed && typeof parsed === 'object' ? parsed.id : undefined;
                throw new Error(`MCP 响应 ID 不匹配或缺少 result/error（期望 ${expectedId}，实际 ${gotId}）`);
            }
            return parsed;
        }

        // Streamable HTTP SSE: event: message\ndata: {...}
        const blocks = trimmed.split(/\r?\n\r?\n/);
        let sawAnyJson = false;
        for (const block of blocks) {
            const dataLines = block
                .split(/\r?\n/)
                .filter(line => line.startsWith('data:'))
                .map(line => line.slice(5).trim())
                .filter(Boolean);
            if (!dataLines.length) continue;
            const joined = dataLines.join('\n');
            if (joined === '[DONE]') continue;
            try {
                const parsed = JSON.parse(joined);
                sawAnyJson = true;
                if (Array.isArray(parsed)) {
                    const matched = parsed.find(x => isValidRpcResponseObj(x, expectedId));
                    if (matched) return matched;
                } else if (isValidRpcResponseObj(parsed, expectedId)) {
                    return parsed;
                }
            } catch {}
        }
        if (sawAnyJson) {
            throw new Error(`MCP SSE 响应中未找到匹配请求 ID (${expectedId}) 的结果`);
        }
        throw new Error('无法解析 MCP 返回内容：' + trimmed.slice(0, 120));
    }

    // 配置变更时淘汰旧请求，不把凭据复制到调用记录里。
    const configVersions = new WeakMap();
    const versionOf = server => configVersions.get(server) || 0;

    async function jsonRpcCall(server, method, params, isNotification = false) {
        if (!server || !server.url) {
            throw new Error('MCP 服务地址为空');
        }
        const reqId = isNotification ? undefined : (rpcSeq++);
        const payload = isNotification
            ? { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
            : { jsonrpc: '2.0', id: reqId, method, ...(params !== undefined ? { params } : {}) };

        const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
            ...parseCustomHeaders(server.customHeaders)
        };
        if (server.authType === 'bearer' && server.token) {
            headers['Authorization'] = `Bearer ${server.token.trim()}`;
        }
        const requestVersion = versionOf(server);
        const requestUrl = String(server.url || '').trim();
        if (server.protocolSessionId && server.protocolSessionUrl === requestUrl) {
            headers['Mcp-Session-Id'] = server.protocolSessionId;
        }

        const resp = await httpPost(requestUrl, headers, JSON.stringify(payload), server.timeoutMs);
        // 若请求在途期间用户修改了服务地址，绝不把旧服务器的 sessionId 写入新地址，也丢弃旧响应
        if (String(server.url || '').trim() !== requestUrl) {
            throw new Error('请求期间服务地址已变更，已放弃旧服务器响应');
        }
        if (versionOf(server) !== requestVersion) {
            throw new Error('MCP 配置已变更，已丢弃旧连接的响应');
        }
        const newSessionId = resp.headers['mcp-session-id'];
        if (newSessionId && (newSessionId !== server.protocolSessionId || server.protocolSessionUrl !== requestUrl)) {
            server.protocolSessionId = newSessionId;
            server.protocolSessionUrl = requestUrl;
        }

        if (!resp.ok) {
            const snippet = (resp.text || '').trim().slice(0, 180);
            throw new Error(`HTTP ${resp.status}${snippet ? ': ' + snippet : ''}`);
        }
        if (isNotification) {
            return null;
        }
        if (resp.status === 202 || !resp.text.trim()) {
            throw new Error(`MCP 服务返回空响应（HTTP ${resp.status}）`);
        }
        const rpc = parseJsonRpcResponse(resp.text, reqId);
        if (!rpc) {
            throw new Error('MCP 服务返回空响应');
        }
        if (rpc.error) {
            const errMsg = rpc.error.message || JSON.stringify(rpc.error);
            throw new Error(`MCP 错误 (${rpc.error.code ?? 'ERR'}): ${errMsg}`);
        }
        if (!Object.prototype.hasOwnProperty.call(rpc, 'result') || rpc.result === undefined) {
            throw new Error('MCP 响应缺少 result 字段');
        }
        return rpc.result;
    }

    async function ensureInitialized(server) {
        try {
            await jsonRpcCall(server, 'initialize', {
                protocolVersion: '2025-03-26',
                capabilities: {},
                clientInfo: { name: 'mouxi-mcp-hub', version: '1.0.0' }
            });
            // 通知 initialized（部分无状态服务可能返回 400/202，忽略即可）
            try {
                await jsonRpcCall(server, 'notifications/initialized', {}, true);
            } catch {}
        } catch (err) {
            // 无状态服务（如 xpzouying/xiaohongshu-mcp）允许直接跳过 initialize，仅在非网络错误时继续
            const msg = String(err?.message || '');
            if (/HTTP 401|HTTP 403|网络|超时|CORS/i.test(msg)) {
                throw err;
            }
            console.warn('[McpHub] initialize skipped/fallback:', msg);
        }
    }

    async function syncServerTools(serverId) {
        const server = state.servers.find(s => s.id === serverId);
        if (!server) return;
        busyServerIds[serverId] = true;
        renderModal();
        const syncVersion = versionOf(server);
        const syncUrl = String(server.url || '').trim();
        try {
            server.protocolSessionId = '';
            server.protocolSessionUrl = '';
            await ensureInitialized(server);
            if (versionOf(server) !== syncVersion || String(server.url || '').trim() !== syncUrl) {
                throw new Error('连接期间服务地址已变更，已中止本次同步');
            }

            const discovered = [];
            let cursor = undefined;
            for (let page = 0; page < 5; page++) {
                const params = cursor ? { cursor } : {};
                const res = await jsonRpcCall(server, 'tools/list', params);
                if (versionOf(server) !== syncVersion || String(server.url || '').trim() !== syncUrl) {
                    throw new Error('同步期间服务地址已变更，已放弃旧服务器工具列表');
                }
                const batch = Array.isArray(res?.tools) ? res.tools : [];
                discovered.push(...batch);
                cursor = res?.nextCursor;
                if (!cursor) break;
            }

            const sameEndpoint = Boolean(server.syncedUrl && server.syncedUrl === server.url);
            const prevMap = sameEndpoint ? new Map((server.tools || []).map(t => [t.name, t])) : new Map();
            server.syncedUrl = server.url;
            server.tools = discovered
                .filter(t => t && t.name)
                .map(t => {
                    const name = String(t.name).trim();
                    const description = String(t.description || '').trim();
                    const annotations = (t.annotations && typeof t.annotations === 'object') ? t.annotations : null;
                    const risky = isRiskyTool(name, description, annotations);
                    const prev = prevMap.get(name);
                    const upgradedToRisky = Boolean(prev && prev.risky === false && risky);
                    return {
                        name,
                        description,
                        inputSchema: (t.inputSchema && typeof t.inputSchema === 'object') ? t.inputSchema : {},
                        annotations,
                        risky,
                        enabled: upgradedToRisky ? false : (prev ? Boolean(prev.enabled) : !risky),
                        confirmBeforeRun: upgradedToRisky ? true : (prev ? Boolean(prev.confirmBeforeRun) : risky),
                        restrictChars: prev ? Boolean(prev.restrictChars) : false,
                        allowedCharIds: (prev && Array.isArray(prev.allowedCharIds))
                            ? Array.from(new Set(prev.allowedCharIds.map(String).filter(Boolean)))
                            : []
                    };
                });

            server.lastCheckedAt = Date.now();
            const enabledCount = server.tools.filter(t => t.enabled).length;
            server.lastStatus = `已连接 · 拉取 ${server.tools.length} 个工具（已开 ${enabledCount} 个）`;
            expandedServers[serverId] = true;
            saveState();
            toast(`${server.name} 连接成功，发现 ${server.tools.length} 个工具`);
        } catch (err) {
            server.lastCheckedAt = Date.now();
            server.lastStatus = '连接失败：' + String(err?.message || err);
            saveState();
            toast('连接失败：' + String(err?.message || err));
        } finally {
            delete busyServerIds[serverId];
            renderModal();
        }
    }

    function isChatAllowed(chat) {
        if (!state.enabled) return false;
        if (!chat || !chat.id) return false;
        if (state.globalAllowAllChars) return true;
        return state.allowedCharIds.includes(String(chat.id));
    }

    function isToolAllowedForChat(tool, chat) {
        if (!isChatAllowed(chat)) return false;
        if (!tool || !tool.enabled) return false;
        if (!tool.restrictChars) return true;
        const cid = String(chat?.id || '');
        if (!cid) return false;
        return Array.isArray(tool.allowedCharIds) && tool.allowedCharIds.includes(cid);
    }

    function isServerAllowedForChat(server, chat) {
        if (!isChatAllowed(chat)) return false;
        if (!server || !server.enabled) return false;
        if (!server.restrictChars) return true;
        const cid = String(chat?.id || '');
        return Boolean(cid && Array.isArray(server.allowedCharIds) && server.allowedCharIds.includes(cid));
    }

    function getEnabledToolsCatalog(chat) {
        const items = [];
        for (const srv of state.servers) {
            if (!srv.enabled || !srv.url) continue;
            if (chat !== undefined && !isServerAllowedForChat(srv, chat)) continue;
            for (const tool of (srv.tools || [])) {
                if (!tool.enabled) continue;
                if (chat !== undefined && !isToolAllowedForChat(tool, chat)) continue;
                items.push({ server: srv, tool });
            }
        }
        return items;
    }

    function summarizeSchema(schema) {
        if (!schema || typeof schema !== 'object') return '{}';
        const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
        if (!props) return '{}';
        const required = new Set(Array.isArray(schema.required) ? schema.required : []);
        const parts = Object.entries(props).slice(0, 12).map(([k, v]) => {
            const type = v?.type || 'any';
            const reqMark = required.has(k) ? '*' : '';
            const desc = v?.description ? `(${String(v.description).replace(/\s+/g, ' ').slice(0, 32)})` : '';
            return `${k}${reqMark}:${type}${desc}`;
        });
        return `{${parts.join(', ')}}`;
    }

    function formatToolCallResult(result) {
        if (result == null) return '（工具返回空结果）';
        if (typeof result === 'string') return result.slice(0, MAX_RESULT_CHARS);

        const parts = [];
        if (Array.isArray(result.content)) {
            for (const item of result.content) {
                if (!item || typeof item !== 'object') continue;
                if (item.type === 'text' && typeof item.text === 'string') {
                    parts.push(item.text);
                } else if (item.type === 'image') {
                    parts.push(`[图片内容: ${item.mimeType || 'image'}]`);
                } else if (item.type === 'resource' && item.resource) {
                    const txt = item.resource.text || item.resource.uri || '';
                    if (txt) parts.push(String(txt));
                } else {
                    try { parts.push(JSON.stringify(item)); } catch {}
                }
            }
        }
        if (!parts.length) {
            try { parts.push(JSON.stringify(result)); } catch { parts.push(String(result)); }
        }
        const joined = parts.join('\n').trim();
        if (joined.length <= MAX_RESULT_CHARS) return joined;
        return joined.slice(0, MAX_RESULT_CHARS) + `\n...(结果已截断，原长 ${joined.length} 字符)`;
    }

    function prepareChatContext(chat, historySlice, mcpRound) {
        if (!isChatAllowed(chat)) return '';
        const catalog = getEnabledToolsCatalog(chat);
        if (!catalog.length) return '';

        const round = mcpRound || {};
        const callsMade = Number(round.callsMade || 0);
        const maxCalls = clampInt(state.maxCallsPerTurn, 1, 3, 2);
        const remaining = Math.max(0, maxCalls - callsMade);

        const lines = [
            '[MCP 外部工具能力]',
            '当前你可以按需调用以下已授权的外部 MCP 工具来获取真实信息或执行已放行的操作：'
        ];

        catalog.forEach(({ server, tool }) => {
            const desc = (tool.description || '无描述').replace(/\s+/g, ' ').slice(0, 120);
            const params = summarizeSchema(tool.inputSchema);
            lines.push(`- server="${server.id}" (${server.name}) | tool="${tool.name}" | 参数:${params} | 说明:${desc}`);
        });

        lines.push('使用规则：');
        lines.push('1. 普通闲聊或不需要外部数据时，直接正常按角色口吻回复，不要调用工具。');
        if (remaining > 0) {
            lines.push(`2. 需要调用工具时，请只输出一行严格格式标签（不要夹杂其他废话）：[MCP_CALL:{"server":"服务id","tool":"工具名","arguments":{参数JSON}}]`);
            lines.push(`3. 本轮你最多还可以调用 ${remaining} 次工具；严禁编造未实际查询到的外部结果。`);
        } else {
            lines.push('2. 本轮工具调用次数已用完，请直接根据下方已有工具结果自然回复用户，不要再输出 [MCP_CALL:...] 标签。');
        }

        if (Array.isArray(round.results) && round.results.length > 0) {
            lines.push('');
            lines.push('[本轮已执行的 MCP 工具结果]');
            round.results.forEach((r, idx) => {
                lines.push(`#${idx + 1} [${r.serverName} / ${r.toolName}] 状态:${r.ok ? '成功' : '失败/已拒绝'}`);
                lines.push(r.output || r.error || '无返回');
            });
            lines.push('请结合上述真实返回结果，用符合你人设的自然语气回复对方（不要把原始 JSON 标签直接发给用户）。');
        }

        return lines.join('\n');
    }

    function findBalancedMcpTags(text) {
        const str = String(text || '');
        const matches = [];
        const marker = '[MCP_CALL:';
        let pos = 0;

        while (pos < str.length) {
            const start = str.indexOf(marker, pos);
            if (start === -1) break;
            let i = start + marker.length;
            while (i < str.length && /\s/.test(str[i])) i++;
            if (str[i] !== '{') {
                pos = start + marker.length;
                continue;
            }
            let depth = 0;
            let inStr = false;
            let escape = false;
            let jsonEnd = -1;
            for (let j = i; j < str.length; j++) {
                const ch = str[j];
                if (inStr) {
                    if (escape) {
                        escape = false;
                    } else if (ch === '\\') {
                        escape = true;
                    } else if (ch === '"') {
                        inStr = false;
                    }
                } else {
                    if (ch === '"') {
                        inStr = true;
                    } else if (ch === '{') {
                        depth++;
                    } else if (ch === '}') {
                        depth--;
                        if (depth === 0) {
                            jsonEnd = j;
                            break;
                        }
                    }
                }
            }
            if (jsonEnd === -1) break;
            let closeBracket = jsonEnd + 1;
            while (closeBracket < str.length && /\s/.test(str[closeBracket])) closeBracket++;
            if (str[closeBracket] !== ']') {
                pos = jsonEnd + 1;
                continue;
            }
            const end = closeBracket + 1;
            matches.push({
                start,
                end,
                jsonStr: str.slice(i, jsonEnd + 1)
            });
            pos = end;
        }
        return matches;
    }

    function isStandaloneBareMcpCall(obj) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
        const keys = Object.keys(obj);
        if (!keys.length || keys.length > 3) return false;
        if (!keys.every(k => k === 'server' || k === 'tool' || k === 'arguments')) return false;
        if (typeof obj.server !== 'string' || !obj.server.trim()) return false;
        if (typeof obj.tool !== 'string' || !obj.tool.trim()) return false;
        if (obj.arguments !== undefined && (typeof obj.arguments !== 'object' || obj.arguments === null || Array.isArray(obj.arguments))) {
            return false;
        }
        return true;
    }

    function extractStandaloneMcpJson(text) {
        // 仅当整条回复（去除 [incipere] 及 <thinking>/<think>/<thought>/<reasoning> 思维链块后）严格为单个独立调用时才提取：
        // (a) 标准闭合的 [MCP_CALL:{...}] 标签；
        // (b) 漏掉左括号的 MCP_CALL:{...}] 或 MCP_CALL:{...}；
        // (c) 裸 MCP 调用 JSON（{...} 或 {...}]，且严格仅含 server/tool/arguments 键）。
        // 绝不从普通正文、代码块或截断的 [MCP_CALL:{...（缺闭合 ]）中触发执行。
        let cleaned = String(text || '').trim();
        // 只跳过完整的前导标记，保留正文和参数中的同名文本。
        while (cleaned) {
            const prefix = /^(?:\[incipere\]|<(thinking|think|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>)/i.exec(cleaned);
            if (!prefix) break;
            cleaned = cleaned.slice(prefix[0].length).trimStart();
        }
        if (!cleaned || cleaned.includes('```')) return null;

        if (cleaned.startsWith('[MCP_CALL:')) {
            const tags = findBalancedMcpTags(cleaned);
            if (tags.length === 1 && tags[0].start === 0 && tags[0].end === cleaned.length) {
                return tags[0].jsonStr;
            }
            return null;
        }

        let candidateJson = '';
        if (/^MCP_CALL\s*[:：]/.test(cleaned)) {
            candidateJson = cleaned.replace(/^MCP_CALL\s*[:：]/, '').trim();
            if (candidateJson.endsWith(']')) {
                candidateJson = candidateJson.slice(0, -1).trim();
            }
        } else if (cleaned.startsWith('{')) {
            candidateJson = cleaned;
            if (candidateJson.endsWith(']')) {
                candidateJson = candidateJson.slice(0, -1).trim();
            }
        } else {
            return null;
        }

        if (!candidateJson.startsWith('{') || !candidateJson.endsWith('}')) {
            return null;
        }
        try {
            const parsed = JSON.parse(candidateJson);
            return isStandaloneBareMcpCall(parsed) ? candidateJson : null;
        } catch {
            return null;
        }
    }

    function extractAiToolCall(text, mcpRound, chat) {
        // 严格校验总开关与角色授权：关闭或未授权时直接忽略，不进入执行链路
        if (!state.enabled) return null;
        if (chat !== undefined) {
            if (!isChatAllowed(chat)) return null;
        } else if (!state.globalAllowAllChars) {
            return null;
        }

        const round = mcpRound || {};
        const callsMade = Number(round.callsMade || 0);
        const maxCalls = clampInt(state.maxCallsPerTurn, 1, 3, 2);
        if (callsMade >= maxCalls) return null;

        const standaloneJson = extractStandaloneMcpJson(text);
        if (!standaloneJson) return null;
        const tags = [{ start: 0, end: standaloneJson.length, jsonStr: standaloneJson }];

        for (const tag of tags) {
            try {
                const parsed = JSON.parse(tag.jsonStr);
                if (!parsed || typeof parsed !== 'object') continue;
                const serverRef = String(parsed.server || '').trim();
                const toolName = String(parsed.tool || '').trim();
                const args = (parsed.arguments && typeof parsed.arguments === 'object') ? parsed.arguments : {};
                if (!toolName) continue;

                let server = null;
                if (serverRef) {
                    // 显式指定了 server 时先按唯一 id 匹配，再按唯一 name 匹配；同名多服务绝不模糊选第一个
                    const byId = state.servers.filter(s => s.enabled && s.id === serverRef);
                    if (byId.length === 1) {
                        server = byId[0];
                    } else {
                        const byName = state.servers.filter(s => s.enabled && s.name === serverRef);
                        if (byName.length === 1) {
                            server = byName[0];
                        } else if (byName.length > 1) {
                            return {
                                blocked: true,
                                serverId: serverRef,
                                serverName: serverRef,
                                toolName,
                                arguments: args,
                                reason: `存在多个同名的已启用 MCP 服务 "${serverRef}"，请使用唯一 server id，已拒绝模糊匹配`
                            };
                        } else {
                            return {
                                blocked: true,
                                serverId: serverRef,
                                serverName: serverRef,
                                toolName,
                                arguments: args,
                                reason: `指定的 MCP 服务 "${serverRef}" 不存在或未启用，已拒绝跨服调用`
                            };
                        }
                    }
                } else {
                    // 未指定 server 时，仅当全库唯一一个已启用服务开启了该工具时才允许匹配
                    const matches = state.servers.filter(s => s.enabled && (s.tools || []).some(t => t.enabled && t.name === toolName));
                    if (matches.length === 1) {
                        server = matches[0];
                    } else if (matches.length > 1) {
                        return {
                            blocked: true,
                            serverId: '',
                            serverName: '多个服务',
                            toolName,
                            arguments: args,
                            reason: '未指定服务 ID 且多个已启用服务包含同名工具，已拦截调用'
                        };
                    } else {
                        return {
                            blocked: true,
                            serverId: '',
                            serverName: '未知服务',
                            toolName,
                            arguments: args,
                            reason: '对应的 MCP 服务未开启或工具未启用'
                        };
                    }
                }

                const tool = (server.tools || []).find(t => t.name === toolName);
                if (!tool || !tool.enabled) {
                    return {
                        blocked: true,
                        serverId: server.id,
                        serverName: server.name,
                        toolName,
                        arguments: args,
                        reason: '该工具未在权限列表里开启，已拦截执行'
                    };
                }
                if (tool.restrictChars) {
                    const cid = String(chat?.id || '');
                    const allowedList = Array.isArray(tool.allowedCharIds) ? tool.allowedCharIds : [];
                    if (!cid || !allowedList.includes(cid)) {
                        return {
                            blocked: true,
                            serverId: server.id,
                            serverName: server.name,
                            toolName,
                            arguments: args,
                            reason: '该工具仅限指定角色使用，当前角色无权调用'
                        };
                    }
                }
                if (server.restrictChars && (!chat?.id || !Array.isArray(server.allowedCharIds) || !server.allowedCharIds.includes(String(chat.id)))) {
                    return { blocked: true, serverId: server.id, serverName: server.name, toolName, arguments: args, reason: '该 MCP 服务仅限指定角色使用，当前角色无权调用' };
                }
                return {
                    blocked: false,
                    configVersion: versionOf(server),
                    server,
                    tool,
                    arguments: args
                };
            } catch (e) {
                console.warn('[McpHub] Failed to parse MCP_CALL JSON:', e);
            }
        }
        return null;
    }

    const confirmQueue = [];
    let isConfirmOpen = false;

    function pumpConfirmQueue() {
        if (isConfirmOpen || !confirmQueue.length) return;
        const item = confirmQueue.shift();
        isConfirmOpen = true;

        injectStyles();
        const existing = document.getElementById(CONFIRM_ID);
        if (existing) existing.remove();

        const { server, tool, args, chat, resolve } = item;
        const charName = chat?.remarkName || chat?.name || 'AI 角色';
        let prettyArgs = '{}';
        try { prettyArgs = JSON.stringify(args || {}, null, 2); } catch {}
        const pendingCount = confirmQueue.length;

        const wrap = document.createElement('div');
        wrap.id = CONFIRM_ID;
        wrap.className = 'mx-mcp-overlay';
        wrap.innerHTML = `
            <div class="mx-mcp-dialog">
                <div class="mx-mcp-dialog-title">确认执行 MCP 工具？${pendingCount ? ` <span style="font-size:12px;font-weight:500;color:#6b7280;">(队列中还有 ${pendingCount} 条)</span>` : ''}</div>
                <div class="mx-mcp-dialog-sub">${escHtml(charName)} 请求调用敏感或需确认的工具</div>
                <div class="mx-mcp-confirm-meta">
                    <div><span>服务</span><strong>${escHtml(server.name)}</strong></div>
                    <div><span>工具</span><strong>${escHtml(tool.name)}</strong></div>
                </div>
                <div class="mx-mcp-code-label">调用参数（共 ${prettyArgs.length} 字符，可上下滚动查看全文）</div>
                <pre class="mx-mcp-code mx-mcp-code-confirm">${escHtml(prettyArgs)}</pre>
                <div class="mx-mcp-dialog-actions">
                    <button type="button" class="mx-mcp-btn mx-mcp-btn-ghost" data-act="deny">拒绝执行</button>
                    <button type="button" class="mx-mcp-btn mx-mcp-btn-primary" data-act="allow">允许本次</button>
                </div>
            </div>
        `;

        let settled = false;
        const finish = (allowed) => {
            if (settled) return;
            settled = true;
            wrap.remove();
            isConfirmOpen = false;
            try {
                resolve(allowed);
            } finally {
                pumpConfirmQueue();
            }
        };
        wrap.addEventListener('click', (e) => {
            const act = e.target?.dataset?.act;
            if (act === 'allow') finish(true);
            else if (act === 'deny' || e.target === wrap) finish(false);
        });
        document.body.appendChild(wrap);
    }

    function askUserConfirm(server, tool, args, chat) {
        return new Promise(resolve => {
            confirmQueue.push({ server, tool, args, chat, resolve });
            pumpConfirmQueue();
        });
    }

    async function executeAiToolCall(mcpRound, callReq, chat) {
        const baseRound = {
            callsMade: Number(mcpRound?.callsMade || 0),
            results: Array.isArray(mcpRound?.results) ? mcpRound.results.slice() : []
        };
        const charId = String(chat?.id || '');
        const charName = String(chat?.remarkName || chat?.name || '未知角色');
        const startTs = Date.now();

        if (!callReq) return null;

        // 执行层二次硬校验：即使外部直接调用 executeAiToolCall，关闭总开关或未授权角色也绝对禁止执行
        if (!isChatAllowed(chat)) {
            pushLog({
                charId,
                charName,
                serverId: callReq.server?.id || callReq.serverId || '',
                serverName: callReq.server?.name || callReq.serverName || '未知服务',
                toolName: callReq.tool?.name || callReq.toolName || '未知工具',
                arguments: callReq.arguments || {},
                status: 'denied',
                durationMs: 0,
                preview: '',
                error: !state.enabled ? 'MCP 全局总开关已关闭，已拦截执行' : '当前角色未获得 MCP 调用授权，已拦截执行'
            });
            return null;
        }

        if (callReq.blocked) {
            pushLog({
                charId,
                charName,
                serverId: callReq.serverId || '',
                serverName: callReq.serverName || '未知服务',
                toolName: callReq.toolName || '未知工具',
                arguments: callReq.arguments || {},
                status: 'denied',
                durationMs: 0,
                preview: '',
                error: callReq.reason
            });
            baseRound.callsMade += 1;
            baseRound.results.push({
                serverName: callReq.serverName || '未知服务',
                toolName: callReq.toolName || '未知工具',
                ok: false,
                error: callReq.reason
            });
            return baseRound;
        }

        const checkLiveAccess = (expectedUrl) => {
            if (!isChatAllowed(chat)) {
                return { ok: false, fatal: true, reason: !state.enabled ? 'MCP 全局总开关已关闭，已中止调用' : '当前角色 MCP 授权已撤销，已中止调用' };
            }
            const srv = state.servers.find(s => s.id === callReq.server?.id && s.enabled);
            if (!srv) {
                return { ok: false, fatal: false, reason: 'MCP 服务已被关闭或删除，已中止调用' };
            }
            if (srv !== callReq.server || versionOf(srv) !== (callReq.configVersion ?? 0)) {
                return { ok: false, fatal: false, reason: 'MCP 配置已变更，请重新发起调用' };
            }
            if (srv.restrictChars && (!charId || !Array.isArray(srv.allowedCharIds) || !srv.allowedCharIds.includes(charId))) {
                return { ok: false, fatal: false, reason: '该 MCP 服务仅限指定角色使用，当前角色无权调用' };
            }
            if (srv.syncedUrl && srv.syncedUrl !== srv.url) {
                srv.protocolSessionId = ''; srv.protocolSessionUrl = '';
                return { ok: false, fatal: false, reason: 'MCP 服务地址已变更，请先重新拉取工具并确认权限' };
            }
            if (expectedUrl && srv.url !== expectedUrl) {
                srv.protocolSessionId = ''; srv.protocolSessionUrl = '';
                return { ok: false, fatal: false, reason: 'MCP 服务地址在调用期间发生变更，已中止调用' };
            }
            const tl = (srv.tools || []).find(t => t.name === callReq.tool?.name && t.enabled);
            if (!tl) {
                return { ok: false, fatal: false, reason: '该 MCP 工具已被关闭，已中止调用' };
            }
            if (tl.restrictChars && (!charId || !Array.isArray(tl.allowedCharIds) || !tl.allowedCharIds.includes(charId))) {
                return { ok: false, fatal: false, reason: '该工具仅限指定角色使用，当前角色无权调用' };
            }
            return { ok: true, server: srv, tool: tl };
        };

        const denyNow = (reason, fatal, srvObj, tlObj) => {
            pushLog({
                charId,
                charName,
                serverId: srvObj?.id || callReq.server?.id || '',
                serverName: srvObj?.name || callReq.server?.name || '未知服务',
                toolName: tlObj?.name || callReq.tool?.name || '未知工具',
                arguments: callReq.arguments || {},
                status: 'denied',
                durationMs: Date.now() - startTs,
                preview: '',
                error: reason
            });
            if (fatal) return null;
            baseRound.callsMade += 1;
            baseRound.results.push({
                serverName: srvObj?.name || callReq.server?.name || '未知服务',
                toolName: tlObj?.name || callReq.tool?.name || '未知工具',
                ok: false,
                error: reason
            });
            return baseRound;
        };

        const check1 = checkLiveAccess();
        if (!check1.ok) {
            return denyNow(check1.reason, check1.fatal);
        }
        const server = check1.server;
        const tool = check1.tool;
        const initialUrl = server.url;
        const args = callReq.arguments || {};
        let userConfirmed = false;

        if (tool.confirmBeforeRun) {
            const allowed = await askUserConfirm(server, tool, args, chat);
            if (!allowed) {
                return denyNow('用户拒绝了本次工具调用', false, server, tool);
            }
            userConfirmed = true;
            // 弹窗等待期间可能关闭了 MCP 或修改了权限，二次复核
            const checkAfterConfirm = checkLiveAccess(initialUrl);
            if (!checkAfterConfirm.ok) {
                return denyNow(checkAfterConfirm.reason, checkAfterConfirm.fatal, server, tool);
            }
        }

        toast(`正在调用 MCP：${tool.name}...`);
        try {
            if (!server.protocolSessionId || server.protocolSessionUrl !== initialUrl) {
                await ensureInitialized(server);
            }
            // 初始化等待期间可能关闭了总开关、撤销了角色授权、停用了服务/工具或修改了地址，发 tools/call 前再次硬校验
            let checkBeforeCall = checkLiveAccess(initialUrl);
            if (!checkBeforeCall.ok) {
                return denyNow(checkBeforeCall.reason, checkBeforeCall.fatal, server, tool);
            }
            // 初始化期间如果用户开启了「执行前确认」且尚未确认过，必须补弹确认框并再次复核权限
            if (checkBeforeCall.tool.confirmBeforeRun && !userConfirmed) {
                const allowedLate = await askUserConfirm(checkBeforeCall.server, checkBeforeCall.tool, args, chat);
                if (!allowedLate) {
                    return denyNow('用户拒绝了本次工具调用', false, checkBeforeCall.server, checkBeforeCall.tool);
                }
                userConfirmed = true;
                checkBeforeCall = checkLiveAccess(initialUrl);
                if (!checkBeforeCall.ok) {
                    return denyNow(checkBeforeCall.reason, checkBeforeCall.fatal, server, tool);
                }
            }
            const res = await jsonRpcCall(checkBeforeCall.server, 'tools/call', {
                name: checkBeforeCall.tool.name,
                arguments: args || {}
            });
            if (res == null) {
                throw new Error('MCP 工具调用返回空结果');
            }
            const output = formatToolCallResult(res);
            const isErr = Boolean(res.isError);
            pushLog({
                charId,
                charName,
                serverId: server.id,
                serverName: server.name,
                toolName: tool.name,
                arguments: args,
                status: isErr ? 'error' : 'ok',
                durationMs: Date.now() - startTs,
                preview: output.slice(0, 600),
                error: isErr ? output.slice(0, 240) : ''
            });
            baseRound.callsMade += 1;
            baseRound.results.push({
                serverName: server.name,
                toolName: tool.name,
                ok: !isErr,
                output
            });
            return baseRound;
        } catch (err) {
            const errMsg = String(err?.message || err || '调用失败');
            pushLog({
                charId,
                charName,
                serverId: server.id,
                serverName: server.name,
                toolName: tool.name,
                arguments: args,
                status: 'error',
                durationMs: Date.now() - startTs,
                preview: '',
                error: errMsg
            });
            baseRound.callsMade += 1;
            baseRound.results.push({
                serverName: server.name,
                toolName: tool.name,
                ok: false,
                error: errMsg
            });
            return baseRound;
        }
    }

    function normalizeReply(text) {
        const str = String(text || '');
        // 仅当整条回复是独立工具调用（标准标签、缺左括号 MCP_CALL:{...}] 或裸 MCP JSON）时才剥离；
        // 普通聊天正文、代码块或举例说明中的格式示例原样保留，不误删
        if (extractStandaloneMcpJson(str)) {
            return '';
        }
        return str;
    }

    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            #${MODAL_ID} {
                position: fixed;
                inset: 0;
                z-index: 9990;
                background: #f5f5f7;
                color: #1d1d1f;
                display: flex;
                flex-direction: column;
                font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
                padding-top: env(safe-area-inset-top, 0px);
                padding-bottom: env(safe-area-inset-bottom, 0px);
            }
            .mx-mcp-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 14px 16px 10px;
                background: rgba(255, 255, 255, 0.92);
                backdrop-filter: blur(16px);
                border-bottom: 1px solid rgba(0, 0, 0, 0.06);
                flex-shrink: 0;
            }
            .mx-mcp-title-wrap {
                display: flex;
                flex-direction: column;
                gap: 3px;
            }
            .mx-mcp-title {
                font-size: 18px;
                font-weight: 700;
                letter-spacing: -0.2px;
                color: #111827;
            }
            .mx-mcp-pill {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                font-size: 11px;
                font-weight: 600;
                padding: 2px 8px;
                border-radius: 999px;
                width: fit-content;
            }
            .mx-mcp-pill.native {
                background: #e6f7ee;
                color: #0e7a43;
            }
            .mx-mcp-pill.web {
                background: #fff4e5;
                color: #9a5b13;
            }
            .mx-mcp-close {
                border: none;
                background: #eceef2;
                color: #1f2937;
                font-size: 14px;
                font-weight: 600;
                padding: 7px 14px;
                border-radius: 999px;
                cursor: pointer;
            }
            .mx-mcp-tabs {
                display: flex;
                gap: 6px;
                padding: 10px 16px;
                background: #f5f5f7;
                flex-shrink: 0;
            }
            .mx-mcp-tab {
                flex: 1;
                border: none;
                background: rgba(0, 0, 0, 0.05);
                color: #4b5563;
                font-size: 13px;
                font-weight: 600;
                padding: 8px 10px;
                border-radius: 10px;
                cursor: pointer;
                transition: all 0.15s ease;
            }
            .mx-mcp-tab.active {
                background: #111827;
                color: #ffffff;
            }
            .mx-mcp-body {
                flex: 1;
                overflow-y: auto;
                -webkit-overflow-scrolling: touch;
                padding: 4px 16px 28px;
            }
            .mx-mcp-card {
                background: #f9fafb;
                border-radius: 16px;
                padding: 14px;
                margin-bottom: 12px;
                box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
                border: 1px solid rgba(0, 0, 0, 0.05);
            }
            .mx-mcp-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 12px;
            }
            .mx-mcp-row + .mx-mcp-row {
                margin-top: 12px;
                padding-top: 12px;
                border-top: 1px solid rgba(0, 0, 0, 0.05);
            }
            .mx-mcp-label {
                font-size: 14px;
                font-weight: 600;
                color: #111827;
            }
            .mx-mcp-desc {
                font-size: 12px;
                color: #6b7280;
                margin-top: 2px;
                line-height: 1.45;
            }
            .mx-mcp-switch {
                position: relative;
                width: 44px;
                height: 26px;
                flex-shrink: 0;
            }
            .mx-mcp-switch input {
                opacity: 0;
                width: 0;
                height: 0;
            }
            .mx-mcp-slider {
                position: absolute;
                inset: 0;
                background: #d1d5db;
                border-radius: 999px;
                transition: 0.2s;
                cursor: pointer;
            }
            .mx-mcp-slider::before {
                content: "";
                position: absolute;
                width: 22px;
                height: 22px;
                left: 2px;
                top: 2px;
                background: #f9fafb;
                border-radius: 50%;
                box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
                transition: 0.2s;
            }
            .mx-mcp-switch input:checked + .mx-mcp-slider {
                background: #10b981;
            }
            .mx-mcp-switch input:checked + .mx-mcp-slider::before {
                transform: translateX(18px);
            }
            .mx-mcp-seg {
                display: inline-flex;
                background: #f3f4f6;
                border-radius: 10px;
                padding: 2px;
                gap: 2px;
            }
            .mx-mcp-seg button {
                border: none;
                background: transparent;
                color: #4b5563;
                font-size: 12px;
                font-weight: 600;
                padding: 5px 11px;
                border-radius: 8px;
                cursor: pointer;
            }
            .mx-mcp-seg button.active {
                background: #f9fafb;
                color: #111827;
                box-shadow: 0 1px 2px rgba(0,0,0,0.08);
            }
            .mx-mcp-presets {
                display: flex;
                flex-wrap: wrap;
                gap: 8px;
                margin-bottom: 12px;
            }
            .mx-mcp-btn {
                border: none;
                border-radius: 10px;
                padding: 8px 12px;
                font-size: 13px;
                font-weight: 600;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 4px;
            }
            .mx-mcp-btn-primary {
                background: #111827;
                color: #ffffff;
            }
            .mx-mcp-btn-soft {
                background: #eef2ff;
                color: #3730a3;
            }
            .mx-mcp-btn-ghost {
                background: #f3f4f6;
                color: #374151;
            }
            .mx-mcp-btn-danger {
                background: #fef2f2;
                color: #b91c1c;
            }
            .mx-mcp-btn:disabled {
                opacity: 0.5;
                cursor: not-allowed;
            }
            .mx-mcp-srv-url {
                font-size: 12px;
                color: #6b7280;
                word-break: break-all;
                margin-top: 2px;
            }
            .mx-mcp-srv-status {
                font-size: 12px;
                color: #374151;
                background: #f9fafb;
                border-radius: 8px;
                padding: 6px 9px;
                margin-top: 8px;
                line-height: 1.4;
            }
            .mx-mcp-srv-actions {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                margin-top: 10px;
            }
            .mx-mcp-tools-box {
                margin-top: 12px;
                padding-top: 10px;
                border-top: 1px solid rgba(0,0,0,0.06);
            }
            .mx-mcp-tools-bar {
                display: flex;
                align-items: center;
                justify-content: space-between;
                margin-bottom: 8px;
                gap: 8px;
            }
            .mx-mcp-tool-item {
                padding: 10px;
                border-radius: 12px;
                background: #f9fafb;
                border: 1px solid rgba(0,0,0,0.04);
                margin-bottom: 8px;
            }
            .mx-mcp-tool-head {
                display: flex;
                align-items: flex-start;
                justify-content: space-between;
                gap: 8px;
            }
            .mx-mcp-tool-name {
                font-size: 13px;
                font-weight: 700;
                color: #111827;
                word-break: break-all;
            }
            .mx-mcp-badge {
                display: inline-block;
                font-size: 10px;
                font-weight: 700;
                padding: 1px 6px;
                border-radius: 6px;
                margin-left: 4px;
                vertical-align: middle;
            }
            .mx-mcp-badge.safe {
                background: #e6f7ee;
                color: #0e7a43;
            }
            .mx-mcp-badge.risky {
                background: #fee2e2;
                color: #b91c1c;
            }
            .mx-mcp-tool-opts {
                display: flex;
                align-items: center;
                justify-content: space-between;
                margin-top: 8px;
                padding-top: 8px;
                border-top: 1px dashed rgba(0,0,0,0.08);
                font-size: 12px;
                color: #4b5563;
            }
            .mx-mcp-tool-chars {
                margin-top: 8px;
                padding: 8px 10px;
                border-radius: 10px;
                background: #f9fafb;
                border: 1px solid rgba(0, 0, 0, 0.06);
            }
            .mx-mcp-tool-chars-title {
                font-size: 11px;
                color: #6b7280;
                margin-bottom: 6px;
                line-height: 1.4;
            }
            .mx-mcp-tool-chars-list {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
            }
            .mx-mcp-char-chip {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                padding: 4px 9px;
                border-radius: 999px;
                font-size: 12px;
                background: #f3f4f6;
                color: #1d1d1f;
                cursor: pointer;
                user-select: none;
                border: 1px solid rgba(0, 0, 0, 0.06);
            }
            .mx-mcp-char-chip input {
                margin: 0;
                accent-color: #1d1d1f;
            }
            .mx-mcp-char-chip.checked {
                background: #1d1d1f;
                color: #ffffff;
                border-color: #1d1d1f;
            }
            .mx-mcp-char-chip.checked input {
                accent-color: #ffffff;
            }
            .mx-mcp-char-chip.muted {
                opacity: 0.58;
            }
            .mx-mcp-char-chip-tag {
                font-size: 10px;
                opacity: 0.78;
            }
            .mx-mcp-badge.restrict {
                background: #eef2ff;
                color: #4338ca;
            }
            .mx-mcp-check-inline {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                cursor: pointer;
                user-select: none;
            }
            .mx-mcp-char-item {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 10px 0;
                border-bottom: 1px solid rgba(0,0,0,0.05);
            }
            .mx-mcp-char-item:last-child { border-bottom: none; }
            .mx-mcp-char-left {
                display: flex;
                align-items: center;
                gap: 10px;
            }
            .mx-mcp-char-avatar {
                width: 36px;
                height: 36px;
                border-radius: 10px;
                object-fit: cover;
                background: #e5e7eb;
            }
            .mx-mcp-log-item {
                padding: 10px 12px;
                border-radius: 12px;
                background: #f9fafb;
                border: 1px solid rgba(0,0,0,0.05);
                margin-bottom: 8px;
            }
            .mx-mcp-log-top {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                font-size: 12px;
            }
            .mx-mcp-code {
                margin: 6px 0 0;
                padding: 8px 10px;
                background: #111827;
                color: #e5e7eb;
                border-radius: 10px;
                font-size: 11px;
                line-height: 1.45;
                white-space: pre-wrap;
                word-break: break-all;
                max-height: 180px;
                overflow-y: auto;
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            }
            .mx-mcp-overlay {
                position: fixed;
                inset: 0;
                z-index: 10010;
                background: rgba(0, 0, 0, 0.45);
                display: flex;
                align-items: center;
                justify-content: center;
                padding: 18px;
            }
            .mx-mcp-dialog {
                width: 100%;
                max-width: 420px;
                max-height: 86vh;
                overflow-y: auto;
                background: #f9fafb;
                color: #111827;
                border-radius: 18px;
                padding: 18px;
                box-shadow: 0 20px 45px rgba(0, 0, 0, 0.25);
            }
            .mx-mcp-dialog-title {
                font-size: 16px;
                font-weight: 700;
            }
            .mx-mcp-dialog-sub {
                font-size: 12px;
                color: #6b7280;
                margin-top: 3px;
            }
            .mx-mcp-field {
                margin-top: 12px;
            }
            .mx-mcp-field label {
                display: block;
                font-size: 12px;
                font-weight: 600;
                color: #374151;
                margin-bottom: 5px;
            }
            .mx-mcp-field input,
            .mx-mcp-field select,
            .mx-mcp-field textarea {
                width: 100%;
                box-sizing: border-box;
                border: 1px solid #d1d5db;
                border-radius: 10px;
                padding: 9px 10px;
                font-size: 13px;
                color: #111827;
                background: #f9fafb;
            }
            .mx-mcp-field textarea {
                min-height: 64px;
                resize: vertical;
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                font-size: 12px;
            }
            .mx-mcp-dialog-actions {
                display: flex;
                justify-content: flex-end;
                gap: 8px;
                margin-top: 16px;
            }
            .mx-mcp-confirm-meta {
                margin-top: 10px;
                padding: 10px;
                border-radius: 10px;
                background: #f9fafb;
                font-size: 12px;
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            .mx-mcp-confirm-meta div {
                display: flex;
                justify-content: space-between;
                gap: 10px;
            }
            .mx-mcp-confirm-meta span { color: #6b7280; }
            .mx-mcp-code-label {
                margin-top: 10px;
                font-size: 12px;
                font-weight: 600;
                color: #374151;
            }
            .mx-mcp-code-confirm {
                max-height: 42vh;
                overflow-y: auto;
                -webkit-overflow-scrolling: touch;
                word-break: break-word;
            }
            .mx-mcp-empty {
                text-align: center;
                padding: 28px 16px;
                color: #6b7280;
                font-size: 13px;
                line-height: 1.6;
            }
        `;
        document.head.appendChild(style);
    }

    function openServerForm(editingServer, preset) {
        injectStyles();
        const existing = document.getElementById(FORM_ID);
        if (existing) existing.remove();

        const isEdit = Boolean(editingServer);
        const init = editingServer || preset || PRESETS[2];

        const wrap = document.createElement('div');
        wrap.id = FORM_ID;
        wrap.className = 'mx-mcp-overlay';
        wrap.innerHTML = `
            <div class="mx-mcp-dialog">
                <div class="mx-mcp-dialog-title">${isEdit ? '编辑 MCP 服务' : '添加 MCP 服务'}</div>
                ${preset?.hint ? `<div class="mx-mcp-dialog-sub">${escHtml(preset.hint)}</div>` : ''}
                <div class="mx-mcp-field">
                    <label>服务名称</label>
                    <input id="mx-mcp-f-name" type="text" value="${escHtml(init.name || '')}" placeholder="例如：小红书 MCP">
                </div>
                <div class="mx-mcp-field">
                    <label>MCP Endpoint URL（Streamable HTTP）</label>
                    <input id="mx-mcp-f-url" type="url" value="${escHtml(init.url || '')}" placeholder="http://192.168.1.10:18060/mcp">
                </div>
                <div class="mx-mcp-field">
                    <label>鉴权方式</label>
                    <select id="mx-mcp-f-auth">
                        <option value="none" ${init.authType !== 'bearer' ? 'selected' : ''}>无鉴权</option>
                        <option value="bearer" ${init.authType === 'bearer' ? 'selected' : ''}>Bearer Token</option>
                    </select>
                </div>
                <div class="mx-mcp-field" id="mx-mcp-f-token-wrap" style="display:${init.authType === 'bearer' ? 'block' : 'none'};">
                    <label>Bearer Token</label>
                    <input id="mx-mcp-f-token" type="password" value="${escHtml(init.token || '')}" placeholder="填入服务端的 Token">
                </div>
                <div class="mx-mcp-field">
                    <label>自定义请求头（可选，每行 Key: Value）</label>
                    <textarea id="mx-mcp-f-headers" placeholder="X-Api-Key: your_key">${escHtml(init.customHeaders || '')}</textarea>
                </div>
                <div class="mx-mcp-field">
                    <label>超时时间（毫秒）</label>
                    <input id="mx-mcp-f-timeout" type="number" min="3000" max="120000" value="${escHtml(init.timeoutMs || 25000)}">
                </div>
                <div class="mx-mcp-dialog-actions">
                    <button type="button" class="mx-mcp-btn mx-mcp-btn-ghost" data-act="cancel">取消</button>
                    <button type="button" class="mx-mcp-btn mx-mcp-btn-primary" data-act="save">保存</button>
                </div>
            </div>
        `;

        const authSel = wrap.querySelector('#mx-mcp-f-auth');
        const tokenWrap = wrap.querySelector('#mx-mcp-f-token-wrap');
        authSel.addEventListener('change', () => {
            tokenWrap.style.display = authSel.value === 'bearer' ? 'block' : 'none';
        });

        wrap.addEventListener('click', (e) => {
            const act = e.target?.dataset?.act;
            if (act === 'cancel' || e.target === wrap) {
                wrap.remove();
                return;
            }
            if (act === 'save') {
                const name = wrap.querySelector('#mx-mcp-f-name').value.trim();
                const url = wrap.querySelector('#mx-mcp-f-url').value.trim();
                const authType = authSel.value === 'bearer' ? 'bearer' : 'none';
                const token = wrap.querySelector('#mx-mcp-f-token').value.trim();
                const customHeaders = wrap.querySelector('#mx-mcp-f-headers').value.trim();
                const timeoutMs = clampInt(wrap.querySelector('#mx-mcp-f-timeout').value, 3000, 120000, 25000);

                if (!name) { toast('请填写服务名称'); return; }
                if (!/^https?:\/\/.+/i.test(url)) { toast('请填写以 http:// 或 https:// 开头的有效地址'); return; }

                if (isEdit) {
                    const urlChanged = String(editingServer.url || '').trim() !== url;
                    const authChanged = editingServer.authType !== authType
                        || String(editingServer.token || '') !== token
                        || String(editingServer.customHeaders || '') !== customHeaders;
                    if (urlChanged || authChanged) configVersions.set(editingServer, versionOf(editingServer) + 1);
                    editingServer.name = name;
                    editingServer.url = url;
                    editingServer.authType = authType;
                    editingServer.token = token;
                    editingServer.customHeaders = customHeaders;
                    editingServer.timeoutMs = timeoutMs;
                    if (urlChanged) {
                        editingServer.protocolSessionId = '';
                        editingServer.protocolSessionUrl = '';
                        editingServer.syncedUrl = '';
                        editingServer.tools = [];
                        editingServer.lastCheckedAt = null;
                        editingServer.lastStatus = '服务地址已变更，请重新测试连接并拉取工具';
                    } else if (authChanged) {
                        // 鉴权/请求头变更时重置会话，避免继续复用未鉴权旧会话
                        editingServer.protocolSessionId = '';
                        editingServer.protocolSessionUrl = '';
                    }
                } else {
                    const created = normalizeServer({
                        name, url, authType, token, customHeaders, timeoutMs, enabled: true, tools: []
                    });
                    state.servers.push(created);
                    expandedServers[created.id] = true;
                }
                saveState();
                wrap.remove();
                renderModal();
                toast(isEdit ? '已保存修改' : '已添加服务，点「测试连接 & 拉取工具」即可');
            }
        });

        document.body.appendChild(wrap);
    }

    function renderServersTab() {
        const nativeReady = hasNativeBridge();
        let html = `
            <div class="mx-mcp-card">
                <div class="mx-mcp-row">
                    <div>
                        <div class="mx-mcp-label">启用 MCP 工具接入</div>
                        <div class="mx-mcp-desc">关闭后，所有聊天角色均不会收到或调用外部 MCP 工具</div>
                    </div>
                    <label class="mx-mcp-switch">
                        <input type="checkbox" data-act="toggle-global" ${state.enabled ? 'checked' : ''}>
                        <span class="mx-mcp-slider"></span>
                    </label>
                </div>
                <div class="mx-mcp-row">
                    <div>
                        <div class="mx-mcp-label">单轮最多调用次数</div>
                        <div class="mx-mcp-desc">防止 AI 连续死循环调用外部工具</div>
                    </div>
                    <div class="mx-mcp-seg">
                        ${[1, 2, 3].map(n => `<button type="button" class="${state.maxCallsPerTurn === n ? 'active' : ''}" data-act="set-max-calls" data-val="${n}">${n} 次</button>`).join('')}
                    </div>
                </div>
            </div>
        `;

        if (!nativeReady) {
            html += `
                <div class="mx-mcp-card" style="background:#fffbeb;border-color:#fde68a;">
                    <div class="mx-mcp-label" style="color:#92400e;">当前为浏览器直连模式</div>
                    <div class="mx-mcp-desc" style="color:#92400e;">支持已开放 CORS 的 HTTPS MCP 服务。如需直连局域网 / ZeroTier 的 HTTP 服务（如小红书 MCP），后续把 Part 2 原生桥接打包进 APK 即可自动无缝切换。</div>
                </div>
            `;
        }

        html += `
            <div class="mx-mcp-presets">
                ${PRESETS.map(p => `<button type="button" class="mx-mcp-btn mx-mcp-btn-soft" data-act="add-preset" data-preset="${p.id}">+ ${escHtml(p.label)}</button>`).join('')}
            </div>
        `;

        if (!state.servers.length) {
            html += `
                <div class="mx-mcp-card mx-mcp-empty">
                    还没有配置任何 MCP 服务。<br>
                    点上方按钮快速添加「小红书 MCP」或任意标准 HTTP MCP 服务，拉取工具后就能按单个工具自由开关权限。
                </div>
            `;
            return html;
        }

        const allChars = (typeof db !== 'undefined' && Array.isArray(db?.characters)) ? db.characters : [];

        state.servers.forEach(srv => {
            const tools = srv.tools || [];
            const enabledCount = tools.filter(t => t.enabled).length;
            const isExpanded = Boolean(expandedServers[srv.id]);
            const isBusy = Boolean(busyServerIds[srv.id]);
            const srvAllowedIds = Array.isArray(srv.allowedCharIds) ? srv.allowedCharIds : [];
            let srvRestrictBoxHtml = '';
            if (srv.restrictChars) {
                const chipsHtml = !allChars.length
                    ? `<div class="mx-mcp-desc" style="margin:0;">暂无可选角色</div>`
                    : `<div class="mx-mcp-tool-chars-list">` + allChars.map(c => {
                        const cid = String(c.id || '');
                        const cname = c.remarkName || c.name || '未命名角色';
                        const checked = srvAllowedIds.includes(cid);
                        const topAuth = state.globalAllowAllChars || state.allowedCharIds.includes(cid);
                        return `<label class="mx-mcp-char-chip ${checked ? 'checked' : ''} ${topAuth ? '' : 'muted'}"><input type="checkbox" data-act="toggle-server-char" data-id="${escHtml(srv.id)}" data-cid="${escHtml(cid)}" ${checked ? 'checked' : ''}><span>${escHtml(cname)}</span>${topAuth ? '' : '<span class="mx-mcp-char-chip-tag">未开角色授权</span>'}</label>`;
                    }).join('') + `</div>`;
                srvRestrictBoxHtml = `<div class="mx-mcp-tool-chars"><div class="mx-mcp-tool-chars-title">选择可使用此 MCP 的角色（需同时在「角色授权」中已开启）：</div>${chipsHtml}</div>`;
            }

            html += `
                <div class="mx-mcp-card">
                    <div class="mx-mcp-row">
                        <div style="min-width:0;flex:1;">
                            <div class="mx-mcp-label">${escHtml(srv.name)} ${srv.restrictChars ? `<span class="mx-mcp-badge restrict">限 ${srvAllowedIds.length} 个角色</span>` : ''}</div>
                            <div class="mx-mcp-srv-url">${escHtml(srv.url)}</div>
                        </div>
                        <label class="mx-mcp-switch">
                            <input type="checkbox" data-act="toggle-server" data-id="${escHtml(srv.id)}" ${srv.enabled ? 'checked' : ''}>
                            <span class="mx-mcp-slider"></span>
                        </label>
                    </div>
                    ${srv.lastStatus ? `<div class="mx-mcp-srv-status">${escHtml(srv.lastStatus)}</div>` : ''}
                    <div class="mx-mcp-srv-actions">
                        <button type="button" class="mx-mcp-btn mx-mcp-btn-primary" data-act="sync-server" data-id="${escHtml(srv.id)}" ${isBusy ? 'disabled' : ''}>
                            ${isBusy ? '连接中...' : '测试连接 & 拉取工具'}
                        </button>
                        <button type="button" class="mx-mcp-btn mx-mcp-btn-ghost" data-act="toggle-expand" data-id="${escHtml(srv.id)}">
                            工具权限 (${enabledCount}/${tools.length}) ${isExpanded ? '▴' : '▾'}
                        </button>
                        <button type="button" class="mx-mcp-btn mx-mcp-btn-ghost" data-act="edit-server" data-id="${escHtml(srv.id)}">编辑</button>
                        <button type="button" class="mx-mcp-btn mx-mcp-btn-danger" data-act="delete-server" data-id="${escHtml(srv.id)}">删除</button>
                    </div>
                    <div style="margin-top:10px;padding-top:10px;border-top:1px dashed rgba(0,0,0,0.08);font-size:12px;color:#4b5563;"><label class="mx-mcp-check-inline"><input type="checkbox" data-act="toggle-server-restrict" data-id="${escHtml(srv.id)}" ${srv.restrictChars ? 'checked' : ''}>仅限指定角色使用此 MCP</label>${srvRestrictBoxHtml}</div>
            `;

            if (isExpanded) {
                html += `<div class="mx-mcp-tools-box">`;
                if (!tools.length) {
                    html += `<div class="mx-mcp-desc">暂未拉取到工具，请先点击「测试连接 & 拉取工具」。</div>`;
                } else {
                    html += `
                        <div class="mx-mcp-tools-bar">
                            <span class="mx-mcp-desc" style="margin:0;">写操作/支付类工具默认锁定关闭</span>
                            <div style="display:flex;gap:6px;">
                                <button type="button" class="mx-mcp-btn mx-mcp-btn-ghost" style="padding:4px 8px;font-size:11px;" data-act="readonly-tools" data-id="${escHtml(srv.id)}">仅开只读</button>
                                <button type="button" class="mx-mcp-btn mx-mcp-btn-ghost" style="padding:4px 8px;font-size:11px;" data-act="disable-all-tools" data-id="${escHtml(srv.id)}">全关</button>
                            </div>
                        </div>
                    `;
                    const allChars = (typeof db !== 'undefined' && Array.isArray(db?.characters)) ? db.characters : [];
                    tools.forEach(tool => {
                        const toolAllowedIds = Array.isArray(tool.allowedCharIds) ? tool.allowedCharIds : [];
                        let restrictBoxHtml = '';
                        if (tool.restrictChars) {
                            let chipsHtml = '';
                            if (!allChars.length) {
                                chipsHtml = `<div class="mx-mcp-desc" style="margin:0;">暂无可选角色</div>`;
                            } else {
                                chipsHtml = `<div class="mx-mcp-tool-chars-list">` + allChars.map(c => {
                                    const cid = String(c.id || '');
                                    const cname = c.remarkName || c.name || '未命名角色';
                                    const isChecked = toolAllowedIds.includes(cid);
                                    const hasTopAuth = state.globalAllowAllChars || state.allowedCharIds.includes(cid);
                                    return `
                                        <label class="mx-mcp-char-chip ${isChecked ? 'checked' : ''} ${hasTopAuth ? '' : 'muted'}">
                                            <input type="checkbox" data-act="toggle-tool-char" data-id="${escHtml(srv.id)}" data-tool="${escHtml(tool.name)}" data-cid="${escHtml(cid)}" ${isChecked ? 'checked' : ''}>
                                            <span>${escHtml(cname)}</span>
                                            ${hasTopAuth ? '' : '<span class="mx-mcp-char-chip-tag">未开角色授权</span>'}
                                        </label>
                                    `;
                                }).join('') + `</div>`;
                            }
                            restrictBoxHtml = `
                                <div class="mx-mcp-tool-chars">
                                    <div class="mx-mcp-tool-chars-title">选择可使用该工具的角色（需同时在「角色授权」中已开启，否则不生效）：</div>
                                    ${chipsHtml}
                                </div>
                            `;
                        }
                        html += `
                            <div class="mx-mcp-tool-item">
                                <div class="mx-mcp-tool-head">
                                    <div style="min-width:0;flex:1;">
                                        <div class="mx-mcp-tool-name">
                                            ${escHtml(tool.name)}
                                            <span class="mx-mcp-badge ${tool.risky ? 'risky' : 'safe'}">${tool.risky ? '写操作/敏感' : '只读'}</span>
                                            ${tool.restrictChars ? `<span class="mx-mcp-badge restrict">限 ${toolAllowedIds.length} 个角色</span>` : ''}
                                        </div>
                                        <div class="mx-mcp-desc">${escHtml(tool.description || '无工具说明')}</div>
                                    </div>
                                    <label class="mx-mcp-switch">
                                        <input type="checkbox" data-act="toggle-tool" data-id="${escHtml(srv.id)}" data-tool="${escHtml(tool.name)}" ${tool.enabled ? 'checked' : ''}>
                                        <span class="mx-mcp-slider"></span>
                                    </label>
                                </div>
                                <div class="mx-mcp-tool-opts">
                                    <span>参数：${escHtml(summarizeSchema(tool.inputSchema).slice(0, 64))}</span>
                                    <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;">
                                        <label class="mx-mcp-check-inline">
                                            <input type="checkbox" data-act="toggle-confirm" data-id="${escHtml(srv.id)}" data-tool="${escHtml(tool.name)}" ${tool.confirmBeforeRun ? 'checked' : ''}>
                                            执行前弹窗确认
                                        </label>
                                        <label class="mx-mcp-check-inline">
                                            <input type="checkbox" data-act="toggle-tool-restrict" data-id="${escHtml(srv.id)}" data-tool="${escHtml(tool.name)}" ${tool.restrictChars ? 'checked' : ''}>
                                            仅限指定角色
                                        </label>
                                    </div>
                                </div>
                                ${restrictBoxHtml}
                            </div>
                        `;
                    });
                }
                html += `</div>`;
            }

            html += `</div>`;
        });

        return html;
    }

    function renderCharsTab() {
        const chars = (typeof db !== 'undefined' && Array.isArray(db?.characters)) ? db.characters : [];
        let html = `
            <div class="mx-mcp-card">
                <div class="mx-mcp-row">
                    <div>
                        <div class="mx-mcp-label">允许所有角色使用 MCP</div>
                        <div class="mx-mcp-desc">关闭后，仅下方勾选的角色可以调用已开启的 MCP 工具</div>
                    </div>
                    <label class="mx-mcp-switch">
                        <input type="checkbox" data-act="toggle-all-chars" ${state.globalAllowAllChars ? 'checked' : ''}>
                        <span class="mx-mcp-slider"></span>
                    </label>
                </div>
            </div>
        `;

        if (!state.globalAllowAllChars) {
            html += `<div class="mx-mcp-card">`;
            if (!chars.length) {
                html += `<div class="mx-mcp-empty">暂无角色卡</div>`;
            } else {
                chars.forEach(c => {
                    const cid = String(c.id);
                    const checked = state.allowedCharIds.includes(cid);
                    const name = c.remarkName || c.realName || c.name || cid;
                    const avatar = c.avatar || '';
                    html += `
                        <div class="mx-mcp-char-item">
                            <div class="mx-mcp-char-left">
                                ${avatar ? `<img class="mx-mcp-char-avatar" src="${escHtml(avatar)}" alt="">` : `<div class="mx-mcp-char-avatar"></div>`}
                                <div>
                                    <div class="mx-mcp-label">${escHtml(name)}</div>
                                    ${c.realName && c.realName !== name ? `<div class="mx-mcp-desc">${escHtml(c.realName)}</div>` : ''}
                                </div>
                            </div>
                            <label class="mx-mcp-switch">
                                <input type="checkbox" data-act="toggle-char" data-cid="${escHtml(cid)}" ${checked ? 'checked' : ''}>
                                <span class="mx-mcp-slider"></span>
                            </label>
                        </div>
                    `;
                });
            }
            html += `</div>`;
        }
        return html;
    }

    function formatTime(ts) {
        try {
            const d = new Date(ts);
            const p = n => String(n).padStart(2, '0');
            return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
        } catch {
            return '';
        }
    }

    function renderLogsTab() {
        let html = `
            <div class="mx-mcp-row" style="margin-bottom:10px;">
                <span class="mx-mcp-desc" style="margin:0;">最近 ${logs.length} 条 MCP 工具调用记录</span>
                ${logs.length ? `<button type="button" class="mx-mcp-btn mx-mcp-btn-ghost" style="padding:5px 10px;font-size:12px;" data-act="clear-logs">清空日志</button>` : ''}
            </div>
        `;
        if (!logs.length) {
            html += `<div class="mx-mcp-card mx-mcp-empty">还没有调用记录。聊天时触发 MCP 工具后会显示在这里。</div>`;
            return html;
        }
        logs.forEach(item => {
            const badgeClass = item.status === 'ok' ? 'safe' : 'risky';
            const statusText = item.status === 'ok' ? '成功' : (item.status === 'denied' ? '已拦截/拒绝' : '失败');
            let argsStr = '';
            try { argsStr = JSON.stringify(item.arguments || {}); } catch {}
            html += `
                <div class="mx-mcp-log-item">
                    <div class="mx-mcp-log-top">
                        <strong>${escHtml(item.serverName)} / ${escHtml(item.toolName)}</strong>
                        <span class="mx-mcp-badge ${badgeClass}">${statusText}</span>
                    </div>
                    <div class="mx-mcp-desc">${escHtml(formatTime(item.ts))} · 角色：${escHtml(item.charName || '-')} · ${item.durationMs || 0}ms</div>
                    ${argsStr && argsStr !== '{}' ? `<pre class="mx-mcp-code">参数: ${escHtml(argsStr.slice(0, 400))}</pre>` : ''}
                    ${item.error ? `<pre class="mx-mcp-code" style="color:#fca5a5;">${escHtml(item.error)}</pre>` : ''}
                    ${item.preview ? `<pre class="mx-mcp-code">${escHtml(item.preview)}</pre>` : ''}
                </div>
            `;
        });
        return html;
    }

    function renderModal() {
        const modal = document.getElementById(MODAL_ID);
        if (!modal) return;
        const nativeReady = hasNativeBridge();
        const prevTab = modal.dataset.activeTab || '';
        const existingBody = modal.querySelector('.mx-mcp-body');
        const shouldKeepScroll = Boolean(existingBody && prevTab === activeTab);
        const savedScrollTop = shouldKeepScroll ? existingBody.scrollTop : 0;

        const bodyHtml = activeTab === 'servers'
            ? renderServersTab()
            : (activeTab === 'chars' ? renderCharsTab() : renderLogsTab());

        if (!existingBody) {
            modal.innerHTML = `
                <div class="mx-mcp-header">
                    <div class="mx-mcp-title-wrap">
                        <div class="mx-mcp-title">MCP 工具中心</div>
                        <span class="mx-mcp-pill ${nativeReady ? 'native' : 'web'}">
                            ${nativeReady ? '● 原生桥接已就绪' : '● 浏览器直连模式'}
                        </span>
                    </div>
                    <button type="button" class="mx-mcp-close" data-act="close">关闭</button>
                </div>
                <div class="mx-mcp-tabs">
                    <button type="button" class="mx-mcp-tab ${activeTab === 'servers' ? 'active' : ''}" data-act="tab" data-tab="servers">服务与工具</button>
                    <button type="button" class="mx-mcp-tab ${activeTab === 'chars' ? 'active' : ''}" data-act="tab" data-tab="chars">角色授权</button>
                    <button type="button" class="mx-mcp-tab ${activeTab === 'logs' ? 'active' : ''}" data-act="tab" data-tab="logs">调用日志</button>
                </div>
                <div class="mx-mcp-body">${bodyHtml}</div>
            `;
        } else {
            const pill = modal.querySelector('.mx-mcp-pill');
            if (pill) {
                pill.className = `mx-mcp-pill ${nativeReady ? 'native' : 'web'}`;
                pill.textContent = nativeReady ? '● 原生桥接已就绪' : '● 浏览器直连模式';
            }
            modal.querySelectorAll('.mx-mcp-tab').forEach(tabBtn => {
                tabBtn.classList.toggle('active', tabBtn.dataset.tab === activeTab);
            });
            existingBody.innerHTML = bodyHtml;
        }

        modal.dataset.activeTab = activeTab;
        const bodyEl = modal.querySelector('.mx-mcp-body');
        if (bodyEl) {
            const targetTop = shouldKeepScroll ? savedScrollTop : 0;
            bodyEl.scrollTop = targetTop;
            if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(() => {
                    bodyEl.scrollTop = targetTop;
                });
            }
        }
    }

    function handleModalClick(e) {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const act = btn.dataset.act;
        if (btn.tagName === 'INPUT') return; // checkbox 由 change 处理

        if (act === 'close') {
            close();
        } else if (act === 'tab') {
            activeTab = btn.dataset.tab || 'servers';
            renderModal();
        } else if (act === 'set-max-calls') {
            state.maxCallsPerTurn = clampInt(btn.dataset.val, 1, 3, 2);
            saveState();
            renderModal();
        } else if (act === 'add-preset') {
            const preset = PRESETS.find(p => p.id === btn.dataset.preset) || PRESETS[2];
            openServerForm(null, preset);
        } else if (act === 'sync-server') {
            syncServerTools(btn.dataset.id);
        } else if (act === 'toggle-expand') {
            const id = btn.dataset.id;
            expandedServers[id] = !expandedServers[id];
            renderModal();
        } else if (act === 'edit-server') {
            const srv = state.servers.find(s => s.id === btn.dataset.id);
            if (srv) openServerForm(srv, null);
        } else if (act === 'delete-server') {
            const srv = state.servers.find(s => s.id === btn.dataset.id);
            if (!srv) return;
            if (!window.confirm(`确定删除「${srv.name}」吗？`)) return;
            state.servers = state.servers.filter(s => s.id !== srv.id);
            saveState();
            renderModal();
            toast('已删除 MCP 服务');
        } else if (act === 'readonly-tools') {
            const srv = state.servers.find(s => s.id === btn.dataset.id);
            if (!srv) return;
            (srv.tools || []).forEach(t => {
                t.enabled = !t.risky;
                if (t.risky) t.confirmBeforeRun = true;
            });
            saveState();
            renderModal();
            toast('已设为仅开启只读工具');
        } else if (act === 'disable-all-tools') {
            const srv = state.servers.find(s => s.id === btn.dataset.id);
            if (!srv) return;
            (srv.tools || []).forEach(t => { t.enabled = false; });
            saveState();
            renderModal();
            toast('已关闭该服务下的全部工具');
        } else if (act === 'clear-logs') {
            logs = [];
            saveLogs();
            renderModal();
            toast('已清空调用日志');
        }
    }

    function handleModalChange(e) {
        const input = e.target;
        if (!input || !input.dataset) return;
        const act = input.dataset.act;
        if (!act) return;

        if (act === 'toggle-global') {
            state.enabled = Boolean(input.checked);
            saveState();
        } else if (act === 'toggle-server') {
            const srv = state.servers.find(s => s.id === input.dataset.id);
            if (srv) {
                srv.enabled = Boolean(input.checked);
                saveState();
            }
        } else if (act === 'toggle-server-restrict') {
            const srv = state.servers.find(s => s.id === input.dataset.id);
            if (srv) { srv.restrictChars = Boolean(input.checked); if (!Array.isArray(srv.allowedCharIds)) srv.allowedCharIds = []; saveState(); renderModal(); }
        } else if (act === 'toggle-server-char') {
            const srv = state.servers.find(s => s.id === input.dataset.id);
            const cid = String(input.dataset.cid || '');
            if (srv && cid) { const ids = new Set((srv.allowedCharIds || []).map(String)); if (input.checked) ids.add(cid); else ids.delete(cid); srv.allowedCharIds = Array.from(ids); saveState(); renderModal(); }
        } else if (act === 'toggle-tool') {
            const srv = state.servers.find(s => s.id === input.dataset.id);
            const tool = srv?.tools?.find(t => t.name === input.dataset.tool);
            if (tool) {
                tool.enabled = Boolean(input.checked);
                saveState();
                renderModal();
            }
        } else if (act === 'toggle-confirm') {
            const srv = state.servers.find(s => s.id === input.dataset.id);
            const tool = srv?.tools?.find(t => t.name === input.dataset.tool);
            if (tool) {
                tool.confirmBeforeRun = Boolean(input.checked);
                saveState();
            }
        } else if (act === 'toggle-tool-restrict') {
            const srv = state.servers.find(s => s.id === input.dataset.id);
            const tool = srv?.tools?.find(t => t.name === input.dataset.tool);
            if (tool) {
                tool.restrictChars = Boolean(input.checked);
                if (!Array.isArray(tool.allowedCharIds)) tool.allowedCharIds = [];
                saveState();
                renderModal();
            }
        } else if (act === 'toggle-tool-char') {
            const srv = state.servers.find(s => s.id === input.dataset.id);
            const tool = srv?.tools?.find(t => t.name === input.dataset.tool);
            const cid = String(input.dataset.cid || '');
            if (tool && cid) {
                const set = new Set(Array.isArray(tool.allowedCharIds) ? tool.allowedCharIds.map(String) : []);
                if (input.checked) set.add(cid);
                else set.delete(cid);
                tool.allowedCharIds = Array.from(set);
                saveState();
                renderModal();
            }
        } else if (act === 'toggle-all-chars') {
            state.globalAllowAllChars = Boolean(input.checked);
            saveState();
            renderModal();
        } else if (act === 'toggle-char') {
            const cid = String(input.dataset.cid || '');
            if (!cid) return;
            const set = new Set(state.allowedCharIds);
            if (input.checked) set.add(cid);
            else set.delete(cid);
            state.allowedCharIds = Array.from(set);
            saveState();
        }
    }

    function open() {
        injectStyles();
        let modal = document.getElementById(MODAL_ID);
        if (!modal) {
            modal = document.createElement('div');
            modal.id = MODAL_ID;
            modal.addEventListener('click', handleModalClick);
            modal.addEventListener('change', handleModalChange);
            document.body.appendChild(modal);
        }
        renderModal();
    }

    function close() {
        const modal = document.getElementById(MODAL_ID);
        if (modal) modal.remove();
    }

    window.MouxiMcpHub = {
        version: '20261220-02',
        open,
        close,
        prepareChatContext,
        extractAiToolCall,
        executeAiToolCall,
        normalizeReply,
        getState: () => state,
        syncServerTools
    };
})();
