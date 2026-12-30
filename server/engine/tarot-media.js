/**
 * 塔罗对战 — QQ 媒体素材三步上传与官方指令面板 API（/v2/panels）
 *
 * 与游戏核心规则完全解耦：网页端将 TAROT_FAKE_MEDIA=1 且不调用面板同步。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MAJOR_BY_ID } from './tarot-data.js';

const API_BASE = 'https://api.bot.qq.com';

/** 面板元素：name ≤14 字符，desc ≤30 字符，最多 20 项。
 *  只挂一个总入口——开局后所有操作都是游戏内按钮。 */
export const PANEL_ITEMS = [
    { type: 'command', name: '/tarot', desc: '塔罗对战：开局 / 查看战况' },
];

export function createMediaModule({ root, writeJsonAtomic }) {
    const CARD_IMG_DIR = path.join(root, 'cards');
    const MEDIA_CACHE = path.join(root, 'media-cache.json');
    const PANEL_FILE = path.join(root, 'panels.json');

    let mediaCache = null;

    function cardImage(id) {
        const c = MAJOR_BY_ID.get(id);
        if (!c) return null;
        for (const ext of ['.jpg', '.webp']) {
            const p = path.join(CARD_IMG_DIR, `${c.slug}${ext}`);
            if (fs.existsSync(p)) return p;
        }
        return null;
    }

    function loadMediaCache() {
        if (mediaCache) return mediaCache;
        try { mediaCache = JSON.parse(fs.readFileSync(MEDIA_CACHE, 'utf8')); } catch { mediaCache = {}; }
        return mediaCache;
    }

    function saveMediaCache() {
        try {
            writeJsonAtomic(MEDIA_CACHE, JSON.stringify(mediaCache));
        } catch { /* ignore */ }
    }

    async function qqAccessToken(bot) {
        const creds = typeof bot.getCredentials === 'function' ? bot.getCredentials() : null;
        const appId = creds?.appId ?? bot.appId;
        const secret = creds?.clientSecret ?? creds?.secret;
        if (!appId || !secret) throw new Error('拿不到 appId / clientSecret');
        if (bot.tokenManager?.getAccessToken) return bot.tokenManager.getAccessToken(appId, secret);
        const r = await fetch(`${API_BASE}/app/getAppAccessToken`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ appId, clientSecret: secret }),
        });
        const j = await r.json();
        if (!j.access_token) throw new Error(`取 token 失败: ${JSON.stringify(j).slice(0, 160)}`);
        return j.access_token;
    }

    async function apiRequest(bot, token, method, p, body) {
        if (bot.apiClient?.request) return bot.apiClient.request(token, method, p, body);
        const r = await fetch(`${API_BASE}${p}`, {
            method,
            headers: { Authorization: `QQBot ${token}`, 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined,
        });
        const j = await r.json();
        if (!r.ok) throw new Error(`${p} ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
        return j;
    }

    const apiPost = (bot, token, p, body) => apiRequest(bot, token, 'POST', p, body);

    async function uploadMarkdownImage(bot, localPath) {
        if (process.env.TAROT_FAKE_MEDIA === '1') {
            return { url: `qqbot-media://image/v1/FAKE_${path.basename(localPath)}`, ttl: 7776000 };
        }
        const buf = fs.readFileSync(localPath);
        const md5 = crypto.createHash('md5').update(buf).digest('hex');
        const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
        const low = localPath.toLowerCase();
        const contentType = low.endsWith('.png') ? 'image/png' : low.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
        const token = await qqAccessToken(bot);
        const prep = await apiPost(bot, token, '/v2/media-images/prepare', {
            file_name: path.basename(localPath), file_size: buf.length, content_type: contentType, md5, sha1,
        });
        const put = await fetch(prep.presigned_url, {
            method: 'PUT', headers: { 'Content-Type': contentType }, body: buf,
        });
        if (!put.ok) throw new Error(`预签名 PUT ${put.status}`);
        const done = await apiPost(bot, token, '/v2/media-images/complete', { upload_id: prep.upload_id, md5 });
        if (!done?.url) throw new Error('complete 未返回 url');
        return { url: done.url, ttl: Number(done.ttl ?? 7776000) };
    }

    async function imageRef(bot, id) {
        const c = MAJOR_BY_ID.get(id);
        const local = cardImage(id);
        if (!c || !local) return '';
        const cache = loadMediaCache();
        let e = cache[c.slug];
        if (!e?.url || (e.exp && Date.now() > e.exp)) {
            const up = await uploadMarkdownImage(bot, local);
            e = { url: up.url, exp: Date.now() + Math.max(600, up.ttl - 86400) * 1000 };
            cache[c.slug] = e;
            saveMediaCache();
        }
        return `![${c.name} #220px #398px](${e.url})`;
    }

    function loadPanels() {
        try { return JSON.parse(fs.readFileSync(PANEL_FILE, 'utf8')); } catch { return {}; }
    }

    function savePanels(v) {
        try {
            fs.mkdirSync(root, { recursive: true });
            fs.writeFileSync(PANEL_FILE, JSON.stringify(v, null, 2));
        } catch { /* ignore */ }
    }

    /** 创建或更新 c2c / group 两个场景的指令面板 */
    async function syncPanels(bot) {
        const ids = loadPanels();
        const token = await qqAccessToken(bot);
        const out = [];
        for (const scope of ['c2c', 'group']) {
            const panel = { items: PANEL_ITEMS, remark: 'tarot game commands' };
            if (ids[scope]) {
                const r = await apiRequest(bot, token, 'PUT', `/v2/panels/${ids[scope]}`, { panel });
                out.push(`♻️ ${scope}: 已更新（v${r?.version ?? '?'}）`);
            } else {
                const r = await apiRequest(bot, token, 'POST', '/v2/panels', { scope, target_type: 'all', panel });
                ids[scope] = r.panel_id;
                out.push(`✅ ${scope}: 已创建 ${r.panel_id}`);
            }
        }
        savePanels(ids);
        return out;
    }

    return { cardImage, imageRef, syncPanels };
}
