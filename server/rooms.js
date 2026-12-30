/**
 * 房间登记表：房间码、SSE 在线连接、战报历史。
 * 真正的牌局状态在引擎的 data/tarot/rooms.json 里，这里只放「网页侧」的东西。
 */
import crypto from 'node:crypto';

/** code -> { createdAt, lastActive, seq, history:[{seq,text}], clients:Set<{res,token}> } */
const rooms = new Map();

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混的 I O 0 1

export function newToken() {
    return crypto.randomBytes(16).toString('hex');
}

export function normalizeCode(raw) {
    return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

/** 生成一个没被占用的 5 位房间码 */
export function newCode(isTaken) {
    for (let k = 0; k < 200; k++) {
        let code = '';
        const bytes = crypto.randomBytes(5);
        for (let i = 0; i < 5; i++) code += ALPHABET[bytes[i] % ALPHABET.length];
        if (!rooms.has(code) && !isTaken(code)) return code;
    }
    throw new Error('房间码耗尽');
}

export function entry(code, create = true) {
    let e = rooms.get(code);
    if (!e && create) {
        e = {
            createdAt: Date.now(), lastActive: Date.now(), seq: 0, rev: 0,
            history: [], clients: new Set(),
        };
        rooms.set(code, e);
    }
    return e ?? null;
}

/** 状态版本号：每次有变更就 +1，客户端轮询时用它做「没变就不重新序列化」 */
export function bump(code) {
    const e = entry(code);
    if (!e) return 0;
    e.rev += 1;
    e.lastActive = Date.now();
    return e.rev;
}

export function revOf(code) {
    return rooms.get(code)?.rev ?? 0;
}

export function touch(code) {
    const e = entry(code);
    if (e) e.lastActive = Date.now();
}

export function has(code) {
    return rooms.has(code);
}

/** 追加战报，返回带上序号的条目 */
export function pushLog(code, lines) {
    const e = entry(code);
    const clean = String(lines ?? '')
        .split('\n')
        .map((s) => s.replace(/<qqbot-cmd-input[^>]*?\/>/g, '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim())
        .filter(Boolean);
    if (!clean.length) return [];
    const added = clean.map((text) => ({ seq: ++e.seq, text }));
    e.history.push(...added);
    if (e.history.length > 400) e.history.splice(0, e.history.length - 400);
    e.lastActive = Date.now();
    return added;
}

export function history(code, limit = 200) {
    const e = rooms.get(code);
    return e ? e.history.slice(-limit) : [];
}

export function addClient(code, client) {
    const e = entry(code);
    e.clients.add(client);
    e.lastActive = Date.now();
    return e;
}

export function removeClient(code, client) {
    const e = rooms.get(code);
    e?.clients.delete(client);
}

export function clients(code) {
    return rooms.get(code)?.clients ?? new Set();
}

export function knownCodes() {
    return [...rooms.keys()];
}

/** 丢掉一个房间的全部网页侧记录（回收房间时用） */
export function forget(code) {
    const e = rooms.get(code);
    rooms.delete(code);
    return e ?? null;
}

/** 清掉超过 maxAge 毫秒没人访问、也没人在线的房间记录 */
export function prune(maxAge = 24 * 3600 * 1000) {
    const now = Date.now();
    const dead = [];
    for (const [code, e] of rooms) {
        if (e.clients.size === 0 && now - e.lastActive > maxAge) dead.push(code);
    }
    for (const c of dead) rooms.delete(c);
    return dead;
}
