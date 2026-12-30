/**
 * 塔罗对战 · 网页联机版服务器
 *
 * 零依赖：只用 Node 内置模块。
 * - 静态资源：public/ 与上级目录的 arcana/ 卡面
 * - REST：建房 / 加入 / 行动 / 重开 / 退出
 * - 实时：SSE 推送房间状态（每个玩家收到的状态是各自视角的）
 *   若反向代理把 SSE 缓冲掉（例如 Cloudflare 隧道），客户端会自动降级为
 *   带版本号的轮询，行为等价。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
    ROOT, DATA_DIR, ARCANA_DIR, MAX_PLAYERS, meta, runEngine, splitResult,
    buildState, readRoom, dropRoom, removePlayer, seatOf, kickPlayer, runEngineLocked, withRoomLock,
    patchRoom, touchRoomTime, reapRooms, listRoomCodes,
} from './adapter.js';
import * as reg from './rooms.js';
import {
    BOT_NAME, LEVELS, botTokenOf, isBotToken, initBot, scheduleBot, forgetBot, primeBotChars,
} from './bot.js';
import { setupTutorialRoom, onTutorialAfterAction } from './tutorial.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 8787);
// '::' 在 Windows 上是双栈：同时接受 IPv4 和 IPv6 连接
const HOST = process.env.HOST || '::';
const DEV = process.env.DEV === '1';

/** 房间回收：默认 2 小时没活动就删，同时限制最多留多少个 */
const ROOM_TTL = Math.max(1, Number(process.env.ROOM_TTL_MINUTES || 120)) * 60 * 1000;
const MAX_ROOMS = Math.max(10, Number(process.env.MAX_ROOMS || 200));

/** 允许从网页端触发的引擎子命令（建房/加入走独立 API） */
const ALLOWED = new Set(['a', 'r', 'p', 'done', 'pick', 'skill', 'deal', 'pour', 'char', 'start', 'giveup',
    'awk', 't', 'target', 'ally', 'as', 'sel']);

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webp': 'image/webp',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
};

/* ---------------- 小工具 & 安全 ---------------- */
const log = (...a) => console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), ...a);

const SEC_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
};
const HTML_CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'";
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt']);
const gzipCache = new Map();
const MAX_SSE_PER_IP = 40;
const sseByIp = new Map();
const createHitsByIp = new Map();

function clientIp(req) {
    const xff = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
    return String(req.headers['cf-connecting-ip'] || xff || req.socket?.remoteAddress || 'unknown');
}
function checkCreateRate(req) {
    const ip = clientIp(req);
    const now = Date.now();
    const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    const limit = isLocal ? 120 : 30;
    const arr = (createHitsByIp.get(ip) ?? []).filter((t) => now - t < 60_000);
    if (arr.length >= limit) return false;
    arr.push(now);
    createHitsByIp.set(ip, arr);
    if (createHitsByIp.size > 500) {
        for (const [k, v] of createHitsByIp) {
            if (!v.some((t) => now - t < 60_000)) createHitsByIp.delete(k);
        }
    }
    return true;
}
function isSameOriginPost(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
        const oHost = new URL(origin).host;
        const rHost = String(req.headers.host ?? '');
        return !!rHost && oHost === rHost;
    } catch {
        return false;
    }
}

function json(res, code, body) {
    const buf = Buffer.from(JSON.stringify(body));
    res.writeHead(code, {
        ...SEC_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
    });
    res.end(buf);
}

class BadRequestError extends Error {}

function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (c) => {
            size += c.length;
            if (size > limit) { reject(new BadRequestError('请求体过大')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw) return resolve({});
            try { resolve(JSON.parse(raw)); } catch { reject(new BadRequestError('JSON 解析失败')); }
        });
        req.on('error', reject);
    });
}

function cleanName(raw) {
    const s = String(raw ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 12);
    return s || '无名占卜者';
}

function serveStatic(req, res, filePath, { cache = 'no-cache' } = {}) {
    fs.stat(filePath, (err, st) => {
        if (err || !st.isFile()) {
            res.writeHead(404, { ...SEC_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('404 未找到');
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
        const headers = {
            ...SEC_HEADERS,
            'Content-Type': MIME[ext] ?? 'application/octet-stream',
            'Cache-Control': cache,
            ETag: etag,
        };
        if (ext === '.html') headers['Content-Security-Policy'] = HTML_CSP;
        if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, headers);
            res.end();
            return;
        }
        const acceptGzip = COMPRESSIBLE.has(ext) && /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
        if (acceptGzip && st.size <= 512 * 1024) {
            const cacheKey = `${filePath}|${etag}`;
            let gz = gzipCache.get(cacheKey);
            if (!gz) {
                try {
                    gz = zlib.gzipSync(fs.readFileSync(filePath));
                    if (gzipCache.size > 64) gzipCache.clear();
                    gzipCache.set(cacheKey, gz);
                } catch {
                    res.writeHead(500, { ...SEC_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('500 读取失败');
                    return;
                }
            }
            headers['Content-Encoding'] = 'gzip';
            headers.Vary = 'Accept-Encoding';
            headers['Content-Length'] = gz.length;
            res.writeHead(200, headers);
            res.end(gz);
            return;
        }
        headers['Content-Length'] = st.size;
        res.writeHead(200, headers);
        const stream = fs.createReadStream(filePath);
        stream.on('error', () => {
            if (!res.headersSent) { res.writeHead(500); res.end(); }
            else res.destroy();
        });
        stream.pipe(res);
    });
}

/** 把相对路径限制在某个根目录内，防目录穿越与非法编码 */
function safeJoin(root, rel) {
    let decoded;
    try { decoded = decodeURIComponent(rel); } catch { return null; }
    if (decoded.includes('\0')) return null;
    const p = path.resolve(root, '.' + path.sep + decoded);
    return p === root || p.startsWith(root + path.sep) ? p : null;
}

/* ---------------- SSE ---------------- */
function sseSend(res, event, data) {
    try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch { /* 连接已断 */ }
}

async function broadcast(code) {
    const list = [...reg.clients(code)];
    if (!list.length) return;
    const rev = reg.revOf(code);
    // 同一个玩家可能有多个标签页，按 token 去重，只序列化一次
    const byToken = new Map();
    for (const c of list) {
        const token = c.token && seatOf(code, c.token) ? c.token : null;
        const key = token ?? '';
        if (!byToken.has(key)) byToken.set(key, { token, clients: [] });
        byToken.get(key).clients.push(c);
    }
    for (const { token, clients } of byToken.values()) {
        let state = null;
        try { state = await buildState(code, token); } catch (err) {
            if (DEV) console.warn('[state]', err?.message ?? err);
        }
        for (const c of clients) sseSend(c.res, 'state', { state, rev });
    }
}

function broadcastLog(code, entries) {
    if (!entries?.length) return;
    for (const c of reg.clients(code)) sseSend(c.res, 'log', { entries });
}

/* ---------------- 房间回收 ---------------- */
const lastTouch = new Map();

/** 记一下最后活动时间（写盘节流：同一个房间 1 分钟最多写一次） */
function touchRoom(code) {
    const now = Date.now();
    if (now - (lastTouch.get(code) ?? 0) < 60_000) return;
    lastTouch.set(code, now);
    withRoomLock(() => {
        try { touchRoomTime(code, now); } catch { /* ignore */ }
    }).catch(() => {});
}

/** 回收过期 / 超量的房间，并清掉对应的网页侧记录与残留 SSE 连接 */
function reapIdleRooms(reason) {
    return withRoomLock(() => {
        try {
            const { dropped, remaining } = reapRooms({
                ttl: ROOM_TTL,
                maxRooms: MAX_ROOMS,
                isBusy: (code) => reg.clients(code).size > 0,
            });
            for (const key of dropped) {
                const code = key.slice('group:'.length);
                for (const c of [...reg.clients(code)]) {
                    sseSend(c.res, 'gone', { code });
                    try { c.res.end(); } catch { /* ignore */ }
                }
                reg.forget(code);
                lastTouch.delete(code);
                forgetBot(code);
            }
            if (dropped.length) log(`🧹 回收 ${dropped.length} 个房间（${reason}），剩 ${remaining} 个`);
            return dropped.length;
        } catch (err) {
            if (DEV) console.warn('[reap]', err?.message ?? err);
            return 0;
        }
    });
}

async function ensureRoomCapacity() {
    if (listRoomCodes().length < MAX_ROOMS) return true;
    await reapIdleRooms('容量');
    return listRoomCodes().length < MAX_ROOMS;
}

/* ---------------- 房间操作 ---------------- */
async function apiCreate(req, res) {
    if (!checkCreateRate(req)) return json(res, 429, { error: '创建房间过于频繁，请稍后再试' });
    if (!(await ensureRoomCapacity())) return json(res, 503, { error: '当前房间数量已达上限，请稍后再试' });
    const body = await readBody(req);
    const name = cleanName(body.name);
    const token = reg.newToken();
    const code = reg.newCode((c) => !!readRoom(c));
    reg.entry(code);
    await runEngineLocked({ token, name, code, args: ['create', ...pveArgs(body)] });
    const room = readRoom(code);
    if (!room) return json(res, 500, { error: '建房失败' });
    reg.bump(code);
    touchRoom(code);
    const mapName = room.mode === 'pve'
        ? (meta().maps.find((m) => m.id === room.pve?.mapId)?.name ?? '港口')
        : '';
    broadcastLog(code, reg.pushLog(code, [
        room.mode === 'pve' ? `🗺️ ${name} 创建了 PvE 房间「${mapName}」（房间码 ${code}）` : `🃏 ${name} 创建了房间（房间码 ${code}）`,
    ]));
    log(`建房 ${code} · ${name} · ${room.players.length} 人${room.mode === 'pve' ? ' · PvE' : ''}`);
    json(res, 200, { code, token, name, rev: reg.revOf(code), state: await buildState(code, token) });
}

async function apiJoin(req, res) {
    const body = await readBody(req);
    const code = reg.normalizeCode(body.code);
    if (!code) return json(res, 400, { error: '房间码不能为空' });
    const room = readRoom(code);
    if (!room) return json(res, 404, { error: '没有这个房间，检查一下房间码' });
    const name = cleanName(body.name);
    const reqToken = typeof body.token === 'string' && body.token.length <= 64 ? body.token : '';
    if (reqToken && isBotToken(reqToken)) return json(res, 403, { error: '非法身份凭证' });

    // 已经在座位上的真人玩家 → 直接当重连；
    // 被移出等待室后用原 32 位 hex token 重进仍允许复用，其余新加入者一律由服务端签发高熵 token
    const seated = reqToken ? room.players.find((p) => p.openid === reqToken && !isBotToken(p.openid)) : null;
    if (seated) {
        return json(res, 200, {
            code, token: reqToken, name: seated.name, reconnected: true,
            rev: reg.revOf(code), state: await buildState(code, reqToken),
        });
    }
    if (room.phase !== 'waiting') {
        return json(res, 200, { code, spectator: true, rev: reg.revOf(code), state: await buildState(code, null) });
    }
    if (room.players.length >= MAX_PLAYERS) {
        return json(res, 200, { code, spectator: true, rev: reg.revOf(code), state: await buildState(code, null) });
    }

    const token = /^[a-f0-9]{32}$/.test(reqToken) ? reqToken : reg.newToken();
    const text = await runEngineLocked({ token, name, code, args: ['join'] });
    const joined = readRoom(code)?.players.some((p) => p.openid === token);
    if (!joined) return json(res, 400, { error: splitResult(text).notice || '加入失败' });

    reg.entry(code);
    reg.bump(code);
    touchRoom(code);
    const n = readRoom(code).players.length;
    broadcastLog(code, reg.pushLog(code, [`✅ ${name} 加入了房间（${n}/${MAX_PLAYERS}）`]));
    log(`加入 ${code} · ${name} · ${n} 人`);
    await broadcast(code);
    json(res, 200, { code, token, name, rev: reg.revOf(code), state: await buildState(code, token) });
}

async function apiState(req, res, url) {
    const code = reg.normalizeCode(url.searchParams.get('code'));
    const rawToken = url.searchParams.get('token') || null;
    const token = rawToken && !isBotToken(rawToken) ? rawToken : null;
    if (!readRoom(code)) return json(res, 404, { error: '没有这个房间' });
    const rev = reg.revOf(code);
    const since = Number(url.searchParams.get('since'));
    // 轮询优化：版本没变就不重新序列化（SSE 被代理缓冲时的兜底通道）
    if (Number.isFinite(since) && since === rev) {
        return json(res, 200, { code, rev, unchanged: true });
    }
    const seated = token ? seatOf(code, token) : null;
    const state = await buildState(code, seated ? token : null);
    json(res, 200, { code, rev, state, log: reg.history(code) });
}

/**
 * 执行一条引擎命令（真人和人机共用）：
 * 跑引擎 → 拆战报/提示 → 记日志 → 广播。
 */
async function applyEngineAction(code, token, args) {
    const room = readRoom(code);
    if (!room) return { error: '房间不存在或已消失' };
    const me = room.players.find((p) => p.openid === token);
    if (!me) return { error: '你不是这局的玩家（观战中）' };

    const text = await runEngineLocked({ token, name: me.name, code, args });
    const { log: logText, notice } = splitResult(text);
    let tutNote = null;
    if (readRoom(code)?.tutorial) {
        await withRoomLock(() => {
            patchRoom(code, (r) => {
                tutNote = onTutorialAfterAction(r);
            });
        });
    }

    reg.touch(code);
    reg.bump(code);
    touchRoom(code);
    if (logText) broadcastLog(code, reg.pushLog(code, logText));
    if (tutNote) broadcastLog(code, reg.pushLog(code, [tutNote]));
    // 「开始游戏」的随机先后手是公共信息，也进战报
    if (args[0] === 'start' && notice) broadcastLog(code, reg.pushLog(code, notice.split('\n')[0]));
    if (DEV) log(`行动 ${code} ${args.join(' ')} @${me.name}`);

    await broadcast(code);
    scheduleBot(code);
    return { notice, rev: reg.revOf(code) };
}

async function apiAction(req, res) {
    const body = await readBody(req);
    const code = reg.normalizeCode(body.code);
    const token = String(body.token ?? '');
    const args = Array.isArray(body.args) ? body.args.map((x) => String(x).slice(0, 24)) : [];
    if (!args.length || !ALLOWED.has(args[0])) return json(res, 400, { error: '不支持的操作' });
    if (isBotToken(token)) return json(res, 403, { error: '人机的动作由服务器代劳' });

    const r = await applyEngineAction(code, token, args);
    if (r.error) return json(res, r.error.includes('不存在') ? 404 : 403, { error: r.error });
    json(res, 200, {
        ok: !r.notice,
        notice: r.notice,
        rev: r.rev,
        state: await buildState(code, token),
    });
}

/* ---------------- 人机 ---------------- */

const LEVEL_LABEL = { easy: '简单', normal: '普通', hard: '困难' };
function pickLevel(raw) {
    const l = String(raw ?? '').toLowerCase();
    return LEVELS.includes(l) ? l : 'normal';
}

function pveArgs(body) {
    if (String(body?.mode ?? '').toLowerCase() !== 'pve') return [];
    const map = String(body?.map ?? 'harbor').toLowerCase();
    return ['pve', map];
}

async function apiAddBot(req, res) {
    const body = await readBody(req);
    const code = reg.normalizeCode(body.code);
    const token = String(body.token ?? '');
    if (isBotToken(token)) return json(res, 403, { error: '非法身份凭证' });
    const level = pickLevel(body.difficulty);

    const outcome = await withRoomLock(async () => {
        const room = readRoom(code);
        if (!room) return { status: 404, error: '房间不存在' };
        if (!room.players.length || room.players[0].openid !== token) {
            return { status: 403, error: '只有房主能添加人机' };
        }
        if (room.phase !== 'waiting') return { status: 400, error: '只能在等待开局时添加人机' };
        if (room.players.length >= MAX_PLAYERS) return { status: 400, error: '房间已满' };
        const pve = room.mode === 'pve';
        const bots = room.players.filter((p) => isBotToken(p.openid));
        if (!pve && bots.length >= 1) return { status: 400, error: '已经有人机了' };
        if (bots.length >= MAX_PLAYERS - 1) return { status: 400, error: '人机数量已经满了' };

        let botName = BOT_NAME;
        for (let nth = 1; nth <= MAX_PLAYERS; nth++) {
            const candidate = nth === 1 ? BOT_NAME : `${BOT_NAME}·${nth}`;
            if (!room.players.some((p) => p.name === candidate)) { botName = candidate; break; }
        }
        const botToken = botTokenOf();
        await runEngine({ token: botToken, name: botName, code, args: ['join'] });
        patchRoom(code, (r) => { r.botLevel = level; });
        return { ok: true, botName };
    });
    if (outcome.error) return json(res, outcome.status, { error: outcome.error });

    reg.bump(code);
    touchRoom(code);
    broadcastLog(code, reg.pushLog(code, [`🤖 ${outcome.botName}（${LEVEL_LABEL[level]}）加入了房间`]));
    await broadcast(code);
    scheduleBot(code);
    json(res, 200, { ok: true, rev: reg.revOf(code), state: await buildState(code, token) });
}

/** 单机练习：建房 + 加人机 + 直接开局，一步到位 */
async function apiSolo(req, res) {
    if (!checkCreateRate(req)) return json(res, 429, { error: '创建房间过于频繁，请稍后再试' });
    if (!(await ensureRoomCapacity())) return json(res, 503, { error: '当前房间数量已达上限，请稍后再试' });
    const body = await readBody(req);
    const name = cleanName(body.name);
    if (!name) return json(res, 400, { error: '先起个名字' });
    const level = pickLevel(body.difficulty);
    const pve = String(body.mode ?? '').toLowerCase() === 'pve';
    const wantBots = pve ? Math.max(1, Math.min(3, Number(body.bots) || 1)) : 1;

    const code = reg.newCode((c) => !!readRoom(c));
    const token = reg.newToken();
    reg.entry(code);
    await withRoomLock(async () => {
        await runEngine({ token, name, code, args: ['create', ...pveArgs(body)] });
        for (let i = 1; i <= wantBots; i++) {
            const botName = i === 1 ? BOT_NAME : `${BOT_NAME}·${i}`;
            await runEngine({ token: botTokenOf(), name: botName, code, args: ['join'] });
        }
        patchRoom(code, (r) => { r.botLevel = level; });
        await runEngine({ token, name, code, args: ['start'] });
    });
    broadcastLog(code, reg.pushLog(code, [`🤖 ${BOT_NAME}（${LEVEL_LABEL[level]}）×${wantBots} 加入了房间`]));
    reg.bump(code);
    touchRoom(code);
    await broadcast(code);
    scheduleBot(code);
    log(`单机练习 ${code} · ${name} · ${LEVEL_LABEL[level]}${pve ? ' · PvE' : ''}`);
    json(res, 200, {
        code, token, name,
        rev: reg.revOf(code),
        state: await buildState(code, token),
        log: reg.history(code),
    });
}

/** 互动新手教学局：建房 + 选好角色 + 铺设固定教学局面，直接开打 */
async function apiTutorial(req, res) {
    if (!checkCreateRate(req)) return json(res, 429, { error: '创建房间过于频繁，请稍后再试' });
    if (!(await ensureRoomCapacity())) return json(res, 503, { error: '当前房间数量已达上限，请稍后再试' });
    const body = await readBody(req);
    const name = cleanName(body.name) || '新晋占卜者';
    const mode = String(body.mode ?? 'pvp').toLowerCase() === 'pve' ? 'pve' : 'pvp';

    const code = reg.newCode((c) => !!readRoom(c));
    const token = reg.newToken();
    const botToken = botTokenOf();
    const botName = mode === 'pve' ? '教学队友' : '教学木偶';
    reg.entry(code);

    await withRoomLock(async () => {
        await runEngine({ token, name, code, args: ['create', ...(mode === 'pve' ? ['pve', 'clocktower'] : [])] });
        await runEngine({ token: botToken, name: botName, code, args: ['join'] });
        await runEngine({ token, name, code, args: ['start'] });
        // 跳过手动选人，按后手先选顺序自动选好教学角色，再用剧本铺设局面
        const rStart = readRoom(code);
        const order = [];
        for (let k = 0; k < rStart.players.length; k++) {
            order.push(rStart.players[(rStart.turnIndex + k) % rStart.players.length]);
        }
        order.reverse();
        const charFor = (p) => (mode === 'pve'
            ? (p.openid === token ? 'paladin' : 'clown')
            : (p.openid === token ? 'clown' : 'archaeologist'));
        for (const p of order) {
            await runEngine({ token: p.openid, name: p.name, code, args: ['char', charFor(p)] });
        }
        patchRoom(code, (r) => {
            r.botLevel = 'normal';
            setupTutorialRoom(r, mode);
        });
    });

    const intro = mode === 'pve'
        ? '🎓 欢迎来到 PvE 合作教学！按上方金色引导条一步步操作即可掌握核心玩法。'
        : '🎓 欢迎来到 PvP 对战教学！按上方金色引导条一步步操作即可掌握核心玩法。';
    broadcastLog(code, reg.pushLog(code, [intro]));
    reg.bump(code);
    touchRoom(code);
    await broadcast(code);
    log(`新手教学 ${code} · ${name} · ${mode.toUpperCase()}`);
    json(res, 200, {
        code, token, name,
        rev: reg.revOf(code),
        state: await buildState(code, token),
        log: reg.history(code),
    });
}


async function apiRestart(req, res) {
    const body = await readBody(req);
    const code = reg.normalizeCode(body.code);
    const token = String(body.token ?? '');
    if (isBotToken(token)) return json(res, 403, { error: '非法身份凭证' });

    const outcome = await withRoomLock(async () => {
        const room = readRoom(code);
        if (!room) return { status: 404, error: '房间不存在' };
        if (!room.players.some((p) => p.openid === token)) return { status: 403, error: '只有玩家能重开' };
        if (room.phase !== 'ended') return { status: 400, error: '这一局还没结束' };

        // 保留原班人马与座位顺序：删房 → 原 1 号位 create → 其余依次 join
        const seats = room.players.map((p) => ({ token: p.openid, name: p.name }));
        const keptLevel = room.botLevel;          // 重开要保留人机难度
        const keptMode = room.mode === 'pve' ? ['pve', room.pve?.mapId ?? 'harbor'] : [];
        forgetBot(code);
        dropRoom(code);
        await runEngine({ token: seats[0].token, name: seats[0].name, code, args: ['create', ...keptMode] });
        for (const s of seats.slice(1)) {
            await runEngine({ token: s.token, name: s.name, code, args: ['join'] });
        }
        if (keptLevel && seats.some((s) => isBotToken(s.token))) {
            patchRoom(code, (r) => { r.botLevel = keptLevel; });
        }
        return { ok: true, count: seats.length };
    });
    if (outcome.error) return json(res, outcome.status, { error: outcome.error });

    reg.bump(code);
    touchRoom(code);
    broadcastLog(code, reg.pushLog(code, ['🔄 新的一局开始，房间码不变']));
    await broadcast(code);
    scheduleBot(code);
    log(`重开 ${code} · ${outcome.count} 人`);
    json(res, 200, { ok: true, rev: reg.revOf(code), state: await buildState(code, token) });
}

async function apiLeave(req, res) {
    const body = await readBody(req);
    const code = reg.normalizeCode(body.code);
    const token = String(body.token ?? '');
    if (isBotToken(token)) return json(res, 403, { error: '非法身份凭证' });

    const outcome = await withRoomLock(() => {
        const room = readRoom(code);
        if (!room) return { noop: true };
        const me = room.players.find((p) => p.openid === token);
        if (!me) return { noop: true };
        if (room.tutorial) {
            forgetBot(code);
            dropRoom(code);
            lastTouch.delete(code);
            return { ok: true, name: me.name, gone: true };
        }
        if (room.phase !== 'waiting') {
            return { status: 400, error: '游戏已经开始了，想退出请点「认输」' };
        }
        removePlayer(code, token);
        const gone = !readRoom(code);
        if (gone) {
            forgetBot(code);
            lastTouch.delete(code);
        }
        return { ok: true, name: me.name, gone };
    });
    if (outcome.noop) return json(res, 200, { ok: true });
    if (outcome.error) return json(res, outcome.status, { error: outcome.error });

    reg.bump(code);
    if (!outcome.gone) touchRoom(code);
    broadcastLog(code, reg.pushLog(code, [`🚪 ${outcome.name} 离开了房间`]));
    await broadcast(code);
    json(res, 200, { ok: true });
}

async function apiKick(req, res) {
    const body = await readBody(req);
    const code = reg.normalizeCode(body.code);
    const token = String(body.token ?? '');
    if (isBotToken(token)) return json(res, 403, { error: '非法身份凭证' });
    const seat = Number(body.seat);

    const outcome = await withRoomLock(() => {
        const room = readRoom(code);
        if (!room) return { status: 404, error: '房间不存在' };
        const host = room.players[0];
        if (!host || host.openid !== token) return { status: 403, error: '只有房主可以移出玩家' };
        const target = room.players[seat - 1];
        if (!target) return { status: 400, error: '没有这个座位' };
        if (target.openid === token) return { status: 400, error: '不能移出自己（可以用「退出」或「认输」）' };

        const result = kickPlayer(code, target.openid);
        if (!result.ok) return { status: 400, error: result.message };
        return { ok: true, result, targetName: target.name, phase: room.phase };
    });
    if (outcome.error) return json(res, outcome.status, { error: outcome.error });

    reg.bump(code);
    touchRoom(code);
    broadcastLog(code, reg.pushLog(code, outcome.result.log || []));
    log(`移出 ${code} · ${outcome.targetName}（${outcome.phase}）`);
    await broadcast(code);
    scheduleBot(code);
    json(res, 200, { ok: true, rev: reg.revOf(code), state: await buildState(code, token) });
}

function apiEvents(req, res, url) {
    const code = reg.normalizeCode(url.searchParams.get('code'));
    const rawToken = url.searchParams.get('token') || null;
    const token = rawToken && !isBotToken(rawToken) ? rawToken : null;
    if (!code) { res.writeHead(400, SEC_HEADERS); res.end(); return; }

    // 房间不存在时发完 gone 立即关闭，不在内存登记空房间或保持长连接
    if (!readRoom(code)) {
        res.writeHead(200, {
            ...SEC_HEADERS,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
        });
        sseSend(res, 'hello', { code, rev: 0, state: null, log: [] });
        sseSend(res, 'gone', { code });
        res.end();
        return;
    }

    const ip = clientIp(req);
    const activeCount = sseByIp.get(ip) ?? 0;
    if (activeCount >= MAX_SSE_PER_IP) {
        return json(res, 429, { error: '实时连接数过多' });
    }
    sseByIp.set(ip, activeCount + 1);
    req.setTimeout(0);

    res.writeHead(200, {
        ...SEC_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');

    const client = { res, token };
    reg.entry(code);
    reg.addClient(code, client);

    (async () => {
        const seated = token ? seatOf(code, token) : null;
        const state = await buildState(code, seated ? token : null);
        sseSend(res, 'hello', { code, rev: reg.revOf(code), state, log: reg.history(code) });
        if (!state) {
            sseSend(res, 'gone', { code });
            drop();
        }
    })().catch(() => {});

    let closed = false;
    const drop = () => {
        if (closed) return;
        closed = true;
        reg.removeClient(code, client);
        const left = (sseByIp.get(ip) ?? 1) - 1;
        if (left <= 0) sseByIp.delete(ip);
        else sseByIp.set(ip, left);
        try { res.end(); } catch { /* ignore */ }
    };
    req.on('close', drop);
    req.on('error', drop);
}

/* ---------------- 隧道地址 ---------------- */
/** tunnel.mjs 会把当前公网地址写进 data/public-url.txt，网页端用它生成分享链接 */
function tunnelUrl() {
    try {
        const f = path.join(DATA_DIR, 'public-url.txt');
        const st = fs.statSync(f);
        if (Date.now() - st.mtimeMs > 12 * 3600 * 1000) return null;   // 太旧的不认
        const u = fs.readFileSync(f, 'utf8').trim();
        return /^https?:\/\//.test(u) ? u.replace(/\/+$/, '') : null;
    } catch {
        return null;
    }
}

/* ---------------- 人机初始化 ---------------- */
initBot({ act: applyEngineAction });
primeBotChars(meta().characters);

/* ---------------- 路由 ---------------- */
const server = http.createServer(async (req, res) => {
    try {
        let url;
        try {
            url = new URL(req.url || '/', 'http://localhost');
        } catch {
            return json(res, 400, { error: '无效的请求地址' });
        }
        const p = url.pathname;
        const method = req.method ?? 'GET';

        if (p.startsWith('/api/')) {
            if (method === 'POST' && !isSameOriginPost(req)) {
                return json(res, 403, { error: '禁止跨站提交' });
            }
            if (method === 'GET' && p === '/api/meta') return json(res, 200, { ...meta(), tunnel: tunnelUrl() });
            if (method === 'GET' && p === '/api/state') return await apiState(req, res, url);
            if (method === 'GET' && p === '/api/events') return apiEvents(req, res, url);
            if (method === 'POST' && p === '/api/create') return await apiCreate(req, res);
            if (method === 'POST' && p === '/api/join') return await apiJoin(req, res);
            if (method === 'POST' && p === '/api/action') return await apiAction(req, res);
            if (method === 'POST' && p === '/api/restart') return await apiRestart(req, res);
            if (method === 'POST' && p === '/api/leave') return await apiLeave(req, res);
            if (method === 'POST' && p === '/api/kick') return await apiKick(req, res);
            if (method === 'POST' && p === '/api/bot') return await apiAddBot(req, res);
            if (method === 'POST' && p === '/api/solo') return await apiSolo(req, res);
            if (method === 'POST' && p === '/api/tutorial') return await apiTutorial(req, res);
            return json(res, 404, { error: '未知接口' });
        }

        if (p === '/health') return json(res, 200, { ok: true, rooms: reg.knownCodes().length });

        if (p.startsWith('/arcana/')) {
            const subRel = p.slice('/arcana'.length);
            let file = safeJoin(ARCANA_DIR, subRel);
            if (!file) return json(res, 403, { error: '禁止访问' });
            // 请求 /arcana/thumb/<slug>.webp 或 /arcana/med/<slug>.webp 时，如果缩略图不存在则自动回退原图
            if (/^\/(thumb|med)\/[^/]+$/.test(subRel) && !fs.existsSync(file)) {
                const fallback = safeJoin(ARCANA_DIR, '/' + path.basename(subRel));
                if (fallback) file = fallback;
            } else if (/^\/[^/]+$/.test(subRel) && !fs.existsSync(file)) {
                // 云端包只内置 thumb/ 与 med/ 时，请求原图名也自动回退到 med/
                const fallback = safeJoin(ARCANA_DIR, '/med/' + path.basename(subRel));
                if (fallback && fs.existsSync(fallback)) file = fallback;
            }
            return serveStatic(req, res, file, { cache: 'public, max-age=604800' });
        }

        // 前端静态资源
        const rel = p === '/' ? '/index.html' : p;
        const file = safeJoin(PUBLIC_DIR, rel);
        if (!file) return json(res, 403, { error: '禁止访问' });
        return serveStatic(req, res, file, { cache: 'no-cache' });
    } catch (err) {
        if (DEV) console.error(err);
        if (!res.headersSent) {
            if (err instanceof BadRequestError) json(res, 400, { error: err.message });
            else json(res, 500, { error: DEV ? (err?.message ?? '服务器错误') : '服务器内部错误' });
        } else {
            try { res.end(); } catch { /* ignore */ }
        }
    }
});
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;

/* 心跳，防止代理掐断 SSE */
setInterval(() => {
    for (const code of reg.knownCodes()) {
        for (const c of reg.clients(code)) {
            try { c.res.write(': ping\n\n'); } catch { reg.removeClient(code, c); }
        }
    }
    reg.prune();
}, 25 * 1000).unref();

/* 每 10 分钟回收一次过期 / 超量的房间（启动时也会跑一次） */
setInterval(() => reapIdleRooms('定时'), 10 * 60 * 1000).unref();

function lanAddresses() {
    const v4 = [];
    const v6 = [];
    for (const list of Object.values(os.networkInterfaces())) {
        for (const ni of list ?? []) {
            // Node 18 之前 family 是字符串，之后是数字
            const fam = ni.family === 'IPv4' || ni.family === 4 ? 'v4'
                : ni.family === 'IPv6' || ni.family === 6 ? 'v6' : null;
            if (!fam || ni.internal) continue;
            if (fam === 'v4') v4.push(ni.address);
            else if (!ni.address.startsWith('fe80')) v6.push(ni.address);
        }
    }
    return { v4, v6 };
}

server.listen(PORT, HOST, () => {
    const { v4, v6 } = lanAddresses();
    Promise.resolve(reapIdleRooms('启动')).then(() => {
        for (const code of listRoomCodes()) scheduleBot(code);
    }).catch(() => {});
    console.log('');
    console.log('  🃏  塔罗对战 · 网页联机版');
    console.log('  ────────────────────────────────────────');
    console.log(`  本机      http://127.0.0.1:${PORT}`);
    for (const ip of v4) console.log(`  局域网    http://${ip}:${PORT}`);
    for (const ip of v6) console.log(`  IPv6      http://[${ip}]:${PORT}`);
    console.log(`  房间存档  ${path.join(DATA_DIR, 'tarot', 'rooms.json')}`);
    console.log(`  房间回收  ${ROOM_TTL / 60000} 分钟无活动自动清理 · 最多 ${MAX_ROOMS} 个（ROOM_TTL_MINUTES / MAX_ROOMS）`);
    console.log(`  卡面目录  ${ARCANA_DIR}`);
    if (!fs.existsSync(ARCANA_DIR)) {
        console.log('  ⚠️  卡面目录不存在：牌面图会加载失败，可用 TAROT_ARCANA 环境变量指定');
    }
    console.log('  ────────────────────────────────────────');
    console.log('  同一 WiFi 用局域网地址；外网联机见 README「让外网的朋友进来」');
    console.log('');
});

process.on('SIGINT', () => { console.log('\n再见 👋'); process.exit(0); });
process.on('SIGTERM', () => {
    console.log('\n收到停止信号，正在退出…');
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 2000).unref();
});
