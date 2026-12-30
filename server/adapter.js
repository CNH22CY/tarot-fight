/**
 * 引擎适配层
 *
 * 设计要点：**一行都不改** qqbot-tarot 的 tarot.js。
 * 那个文件里的规则层（伤害、状态、回合、大牌效果）全是纯函数，
 * 只有最外层的 handle() 和 markdown 渲染跟 QQ 耦合。
 * 所以这里伪造一个 QQ 命令上下文去驱动它，再把内部的 room 对象
 * 序列化成网页用的 JSON —— 规则 / 数值 / 平衡与 QQ 版完全一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    CARDS, STATUS, CHARACTERS, CHAR_BY_ID, SELECTABLE_CHARS,
    MAJORS, MAJOR_BY_ID, HAND_LIMIT, HOLY_FATE,
    PVE_MAPS, PVE_MAP_BY_ID, AWAKENABLE, MAJOR_AWAKEN, majorVariant, blindHintOf,
} from './engine/tarot-data.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(here, '..');
export const DATA_DIR = process.env.TAROT_DATA
    ? path.resolve(process.env.TAROT_DATA)
    : path.join(ROOT, 'data');
const LOCAL_ARCANA_DIR = path.join(ROOT, 'arcana');
const PARENT_ARCANA_DIR = path.join(ROOT, '..', 'arcana');
export const ARCANA_DIR = process.env.TAROT_ARCANA
    ? path.resolve(process.env.TAROT_ARCANA)
    : (fs.existsSync(LOCAL_ARCANA_DIR) ? LOCAL_ARCANA_DIR : PARENT_ARCANA_DIR);

export const MAX_PLAYERS = 4;
/** 房间存档（引擎自己读写） */
const ROOMS_FILE = path.join(DATA_DIR, 'tarot', 'rooms.json');
/** 引擎分隔「战报」与「面板」的那条线 */
const SEP = '\n———\n';

fs.mkdirSync(DATA_DIR, { recursive: true });

// —— 必须在 import 引擎之前设置：引擎在模块顶层读这两个环境变量 ——
process.env.TAROT_HOME = DATA_DIR;
// 让 QQ 版的三步图床上传走假实现（我们不需要，也没有凭据）
process.env.TAROT_FAKE_MEDIA = '1';

const { tarotCommand, kickPlayer, pveRanking, foeIntent, playLimit, foeOf, allyTargetOf } = await import('./engine/tarot.js');
import { buildTutorialView } from './tutorial.js';

export { kickPlayer, pveRanking };

const engine = tarotCommand({
    config: { textChunkLimit: 4000 },
    logger: { warn: (m) => console.warn('[engine]', String(m).split('\n')[0]) },
});

/**
 * 用假 QQ 上下文执行一条引擎命令，返回它「本来要发到群里」的 markdown。
 * scope 用 group + groupOpenid=房间码，这样引擎的每个房间键就是 `group:<code>`，
 * 天然支持多房间并存，也白拿了引擎自带的存档能力。
 */
export async function runEngine({ token, name, code, args }) {
    let captured = '';
    const fakeBot = {
        sendMarkdown: async (_target, text) => { captured = text; },
        sendText: async (_target, text) => { captured = text; },
        sendImage: async () => {},
        uploadMedia: async () => ({ file_info: 'x', file_uuid: 'u', ttl: 86400 }),
    };
    await engine.handler({
        message: { senderId: token, senderName: name || token, kind: 'group', groupOpenid: code },
        command: { args: args.map(String), raw: args.map(String).join(' ') },
        replyTarget: {},
        bot: fakeBot,
    });
    return captured;
}

/**
 * 引擎每次读改写整个 rooms.json，并发调用会互相覆盖（比如人机前瞻模拟 + 真人操作同时发生）。
 * 所有读写改 rooms.json 的复合操作都排队走这一个串行队列，彻底避免丢写与竞态。
 * 注意：在 withRoomLock 回调内部应调用 runEngine（而非 runEngineLocked），避免自锁。
 */
let engineChain = Promise.resolve();
export function withRoomLock(fn) {
    const run = engineChain.then(fn, fn);
    engineChain = run.then(() => {}, () => {});
    return run;
}
export function runEngineLocked(args) {
    return withRoomLock(() => runEngine(args));
}

/** 引擎战报里有两处提到 QQ 命令，改成网页按钮的说法 */
function humanizeLog(text) {
    return text
        .replace(/可用 \/tarot deal 兑换特殊卡牌/g, '可以用下方的「恶魔交易」按钮兑换特殊卡牌')
        .replace(/用 \/tarot pour <数量>/g, '用下方的「炼成化合物」按钮选择数量');
}

/** 把引擎返回的 markdown 拆成 [战报, 面板]、[纯提示] */
export function splitResult(text) {
    const s = String(text ?? '');
    // 战报可能为空（例如没有可打出的日志），此时分隔线在字符串最前面，没有前导换行
    const m = /(^|\n)———\n/.exec(s);
    if (m) {
        const i = m.index + m[1].length;
        const sepLen = m[1].length ? 5 : 4;     // '\n———\n' 或开头的 '———\n'
        return { log: humanizeLog(s.slice(0, i)), board: s.slice(i + sepLen), notice: '' };
    }
    const trimmed = s.trim();
    // 退出恶魔交易属于正常操作（不以 ** 开头也不带分隔线），不当成报错提示
    if (trimmed === '😈 你退出了恶魔交易') {
        return { log: trimmed, board: '', notice: '' };
    }
    // 引擎的所有「面板」都以 ** 开头（角色列表 / 交易 / 词条 / 战况），
    // 不以 ** 开头的才是错误提示，交给前端弹 toast。
    const notice = /^\*\*/.test(trimmed) ? '' : stripMarkup(trimmed);
    if (!/^\*\*/.test(trimmed) && trimmed.includes('———')) {
        try { process.stderr.write(`[split] SEP-less text: ${JSON.stringify(s).slice(0, 400)}\n`); } catch { /* ignore */ }
    }
    return { log: '', board: '', notice };
}

const stripMarkup = (s) => s
    .replace(/<qqbot-cmd-input[^>]*?\/>/g, '')
    .replace(/\*\*/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');

/* ---------------- 房间存档读写 ---------------- */
function readAllRooms() {
    try { return JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8')); } catch { return {}; }
}
function writeAllRooms(all) {
    fs.mkdirSync(path.dirname(ROOMS_FILE), { recursive: true });
    const tmp = `${ROOMS_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
        fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
        fs.renameSync(tmp, ROOMS_FILE);
    } catch (err) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
    }
}
export function listRoomCodes() {
    const all = readAllRooms();
    return Object.entries(all)
        .filter(([k, r]) => k.startsWith('group:') && !r?.sim)
        .map(([k]) => k.slice('group:'.length));
}
export function readRoom(code) {
    return readAllRooms()[`group:${code}`] ?? null;
}
export function dropRoom(code) {
    const all = readAllRooms();
    delete all[`group:${code}`];
    writeAllRooms(all);
}

/** 把房间复制一份成临时房间（人机前瞻用），打上 sim 标记，回收时优先清理 */
export function cloneRoom(fromCode, toCode) {
    const all = readAllRooms();
    const src = all[`group:${fromCode}`];
    if (!src) return false;
    all[`group:${toCode}`] = {
        ...JSON.parse(JSON.stringify(src)),
        key: `group:${toCode}`,
        sim: true,
    };
    writeAllRooms(all);
    return true;
}

/** 直接改存档里的房间（比如记人机难度），改完写回 */
export function patchRoom(code, fn) {
    const all = readAllRooms();
    const room = all[`group:${code}`];
    if (!room) return false;
    fn(room);
    writeAllRooms(all);
    return true;
}

/** 只用于「等待开局」阶段释放座位：引擎没有踢人接口，这里直接改存档 */
export function removePlayer(code, token) {
    const all = readAllRooms();
    const room = all[`group:${code}`];
    if (!room) return false;
    const before = room.players.length;
    room.players = room.players.filter((p) => p.openid !== token);
    if (!room.players.length) delete all[`group:${code}`];
    writeAllRooms(all);
    return room.players.length !== before;
}

/** 记一下房间的最后活动时间（持久化，重启后回收逻辑才认得） */
export function touchRoomTime(code, ts = Date.now()) {
    const all = readAllRooms();
    const room = all[`group:${code}`];
    if (!room) return false;
    room.lastActive = ts;
    writeAllRooms(all);
    return true;
}

/**
 * 回收房间存档：过期没人用的、以及超出数量上限的房间。
 *
 * opts:
 *   ttl       多久没活动算过期（毫秒）
 *   maxRooms  房间数上限
 *   isBusy    (code) => 是否还有人在线（有 SSE 连接）
 *   now       当前时间（测试用）
 * 返回 { dropped: ['group:CODE', ...], remaining }
 */
export function reapRooms({ ttl, maxRooms, isBusy, now = Date.now() }) {
    const all = readAllRooms();
    const dropped = [];
    const busy = (key) => isBusy(key.slice('group:'.length));

    // 1) 超过 TTL 且没人看的房间；已经打完的局即使有人开着页面也回收
    for (const key of Object.keys(all)) {
        const room = all[key];
        // 人机前瞻留下的模拟房间：立刻清掉
        if (room.sim) {
            delete all[key];
            dropped.push(key);
            continue;
        }
        const idleFor = now - (room.lastActive ?? room.createdAt ?? 0);
        if (idleFor <= ttl) continue;
        if (busy(key) && room.phase !== 'ended') continue;
        delete all[key];
        dropped.push(key);
    }

    // 2) 数量超上限：按最后活动时间从旧到新清到上限（不碰有人在线且在打牌的）
    if (Object.keys(all).length > maxRooms) {
        const candidates = Object.keys(all)
            .filter((k) => !(busy(k) && all[k].phase !== 'ended'))
            .sort((a, b) => (all[a].lastActive ?? all[a].createdAt ?? 0) - (all[b].lastActive ?? all[b].createdAt ?? 0));
        for (const key of candidates) {
            if (Object.keys(all).length <= maxRooms) break;
            delete all[key];
            dropped.push(key);
        }
    }

    if (dropped.length) writeAllRooms(all);
    return { dropped, remaining: Object.keys(all).length };
}

/* ---------------- 元数据（前端渲染用，不需要再问引擎） ---------------- */
export function meta() {
    return {
        maxPlayers: MAX_PLAYERS,
        handLimit: HAND_LIMIT,
        cards: CARDS,
        statuses: STATUS,
        characters: CHARACTERS,
        selectable: SELECTABLE_CHARS.map((c) => c.id),
        majors: MAJORS.map((m) => ({
            id: m.id, name: m.name, slug: m.slug, upText: m.upText, revText: m.revText,
            blindHint: blindHintOf(m.id),
            pveUpText: majorVariant(m, { pve: true }).upText,
            pveRevText: majorVariant(m, { pve: true }).revText,
            awakenUpText: MAJOR_AWAKEN[m.id]?.upText ?? null,
            awakenRevText: MAJOR_AWAKEN[m.id]?.revText ?? null,
        })),
        awakenable: AWAKENABLE.map((id) => {
            const m = MAJOR_BY_ID.get(id);
            return { id, name: m.name, slug: m.slug, ...MAJOR_AWAKEN[id] };
        }),
        maps: PVE_MAPS.map((m) => ({
            id: m.id, name: m.name, subtitle: m.subtitle, desc: m.desc,
            stages: m.stages.map((s) => ({
                id: s.id, name: s.name, kind: s.kind, boss: !!s.boss, title: s.title, desc: s.desc,
                foes: (Array.isArray(s.foes) && s.foes.length ? s.foes : [s]).map((f) => ({
                    id: f.id, name: f.name, kind: f.kind, boss: !!f.boss,
                })),
                moves: (s.moves ?? []).map((mv) => mv.name),
            })),
        })),
    };
}

/* ---------------- 状态序列化 ---------------- */
const charName = (id) => (id ? CHAR_BY_ID.get(id)?.name ?? id : null);

/** 选角色顺序：与引擎 pickOrder 完全一致（从先手开始排一圈，再反过来 → 后手先选） */
function pickOrderOf(room) {
    const n = room.players.length;
    const order = [];
    for (let k = 0; k < n; k++) order.push(room.players[(room.turnIndex + k) % n]);
    return order.reverse();
}

export async function buildState(code, viewerToken) {
    const room = readRoom(code);
    if (!room) return null;
    return serialize(code, room, viewerToken);
}

function publicPlayer(p, i, room, viewerToken) {
    const acting = room.phase === 'major' || room.phase === 'choice' || room.phase === 'minor';
    const picking = room.phase === 'char'
        ? pickOrderOf(room).find((x) => !x.charId) === p
        : false;
    const statuses = (p.statuses ?? [])
        .filter((s) => STATUS[s.key])
        .map((s) => ({
            key: s.key,
            name: STATUS[s.key].name,
            kind: STATUS[s.key].kind,
            text: STATUS[s.key].text,
            stacks: s.stacks,
            turns: s.turns,
        }));
    const pvpTarget = room.mode !== 'pve' && p.alive
        ? foeOf(room, p)
        : null;
    const targetSeat = pvpTarget && pvpTarget !== p && pvpTarget.alive
        ? room.players.indexOf(pvpTarget) + 1
        : null;
    const allyTgt = room.mode === 'pve' && p.alive ? allyTargetOf(room, p) : null;
    const allySeat = allyTgt && allyTgt.alive ? room.players.indexOf(allyTgt) + 1 : null;
    return {
        seat: i + 1,
        name: p.name,
        charId: p.charId ?? null,
        charName: charName(p.charId),
        hp: Math.max(0, p.hp),
        maxHp: p.maxHp,
        atk: p.atk,
        // 堕落天使：攻击力额外 +已损生命的 15%
        atkEff: p.charId === 'fallen' ? p.atk + Math.floor((p.maxHp - p.hp) * 0.15) : p.atk,
        def: p.def,
        shield: p.shield ?? 0,
        alive: !!p.alive,
        targetSeat,
        allySeat,
        // 原版在群里就把每个人的手牌列出来了，网页版保持同样的信息量
        hand: { ...p.hand },
        handTotal: Object.values(p.hand).reduce((a, b) => a + b, 0),
        statuses,
        passive: p.passive ?? null,
        mimicChar: p.mimicChar ? { id: p.mimicChar, name: charName(p.mimicChar) } : null,
        beast: p.beast ? {
            hp: Math.max(0, p.beast.hp), maxHp: p.beast.maxHp, atk: p.beast.atk,
            def: p.beast.def, alive: !!p.beast.alive, full: !!p.beast.full,
        } : null,
        devilDeals: p.devilDeals ?? 0,
        isCurrent: acting && i === room.turnIndex,
        isPicking: picking,
        isHost: room.players[0] === p,
        isYou: p.openid === viewerToken,
        isBot: typeof p.openid === 'string' && p.openid.startsWith('bot-'),
        turnsPlayed: p.turnsPlayed ?? 0,
        coinsTotal: p.coinsTotal ?? 0,
        stats: {
            dealt: Math.round(p.stats?.dealt ?? 0),
            taken: Math.round(p.stats?.taken ?? 0),
            blocked: Math.round(p.stats?.blocked ?? 0),
            healed: Math.round(p.stats?.healed ?? 0),
        },
    };
}

/** 某张大牌在当前房间里的真实效果文案（PvE 改版 / 觉醒） */
function majorInfo(room, id) {
    const card = MAJOR_BY_ID.get(id);
    if (!card) return null;
    const awakened = (room.pve?.awakened ?? []).includes(id);
    const v = majorVariant(card, { pve: room.mode === 'pve', awakened });
    return {
        id, name: card.name, slug: card.slug, awakened,
        upText: v.upText, revText: v.revText,
    };
}

function serialize(code, room, viewerToken) {
    const viewer = room.players.find((p) => p.openid === viewerToken) ?? null;
    // 对本人（盲人/迷雾）以及未入座的观战者均隐藏大牌与盲人轮盘，防止无 token 观战偷看
    const hiddenMajor = Boolean(room.hiddenFor && (room.hiddenFor === viewerToken || !viewer));
    const cur = room.players[room.turnIndex];
    const turnInfo = room.phase === 'minor' && cur
        ? { played: cur.playedThisTurn ?? 0, limit: playLimit(room, cur) }
        : null;
    const mode = room.mode === 'pve' ? 'pve' : 'pvp';
    const map = mode === 'pve' ? PVE_MAP_BY_ID.get(room.pve?.mapId) ?? PVE_MAPS[0] : null;

    // 选角色顺序：与引擎 pickOrder 完全一致（后手先选，越靠后越先）
    let charStage = null;
    if (room.phase === 'char') {
        const order = pickOrderOf(room);
        const waiting = order.find((p) => !p.charId) ?? null;
        charStage = {
            order: order.map((p, idx) => ({
                seat: room.players.indexOf(p) + 1,
                name: p.name,
                picked: !!p.charId,
                charName: charName(p.charId),
                order: idx + 1,
            })),
            waitingSeat: waiting ? room.players.indexOf(waiting) + 1 : null,
            waitingName: waiting?.name ?? null,
            isMyPick: !!waiting && waiting.openid === viewerToken,
        };
    }

    const isBlindViewer = !!(viewer && (viewer.passive === 'blind' || viewer.mimicPassive === 'blind'));
    const major = room.major
        ? (hiddenMajor
            ? {
                hidden: true,
                side: room.major.side,
                blindHint: isBlindViewer ? blindHintOf(room.major.id) : null,
            }
            : {
                hidden: false,
                ...majorInfo(room, room.major.id),
                side: room.major.side,
            })
        : null;

    const hideWheel = Boolean(room.wheel?.blind && (room.wheel.ownerKey === viewerToken || !viewer));
    const wheel = room.wheel ? {
        side: room.wheel.side,
        isMine: room.wheel.ownerKey === viewerToken,
        // 盲人转命运之轮：对他本人及未入座观战者隐藏翻出的牌，其他同局玩家正常看
        blind: !!room.wheel.blind,
        picks: room.wheel.picks ?? 0,
        times: room.wheel.times ?? 0,
        cards: room.wheel.ids.map((id, k) => (hideWheel
            ? { n: k + 1, hidden: true, hint: room.wheel.ownerKey === viewerToken ? blindHintOf(id) : null }
            : { n: k + 1, ...majorInfo(room, id) })),
    } : null;

    // 敌人（怪物）
    const foes = (room.foes ?? []).map((f, i) => ({
        i,
        id: f.id,
        name: f.name,
        title: f.title ?? '',
        desc: f.desc ?? '',
        isBoss: !!f.isBoss,
        kind: f.kind,
        hp: Math.max(0, Math.round(f.hp)),
        maxHp: f.maxHp,
        atk: f.atk,
        def: f.def,
        dmgReduce: f.dmgReduce ?? 0,
        shield: f.shield ?? 0,
        alive: !!f.alive,
        phase: f.phase ?? 0,
        // 下回合意图（只预判，不推进状态）
        intent: foeIntent(room, f),
        statuses: (f.statuses ?? []).filter((s) => STATUS[s.key]).map((s) => ({
            key: s.key,
            name: STATUS[s.key].name,
            kind: STATUS[s.key].kind,
            text: STATUS[s.key].text,
            stacks: s.stacks,
            turns: s.turns,
        })),
    }));
    const aliveFoes = foes.filter((f) => f.alive);
    const targetFoe = aliveFoes[clampNum(room.pve?.target ?? 0, 0, Math.max(0, aliveFoes.length - 1))];

    // 觉醒投票
    let awaken = null;
    if (room.phase === 'awaken') {
        const options = (room.pve?.options ?? []).map((id) => {
            const m = MAJOR_BY_ID.get(id);
            const a = MAJOR_AWAKEN[id] ?? {};
            return {
                id, name: m?.name ?? String(id), slug: m?.slug ?? '',
                upText: a.upText ?? '', revText: a.revText ?? '',
            };
        });
        const alive = room.players.filter((p) => p.alive);
        const picked = alive.filter((p) => room.pve?.picks?.[p.openid] != null);
        awaken = {
            options,
            picked: picked.map((p) => ({
                seat: room.players.indexOf(p) + 1,
                name: p.name,
                cardId: room.pve.picks[p.openid],
                cardName: MAJOR_BY_ID.get(room.pve.picks[p.openid])?.name ?? '',
            })),
            waiting: alive.filter((p) => room.pve?.picks?.[p.openid] == null)
                .map((p) => ({ seat: room.players.indexOf(p) + 1, name: p.name })),
            isMine: !!viewer && viewer.alive && room.pve?.picks?.[viewerToken] == null,
            myPick: viewer && room.pve?.picks?.[viewerToken] != null
                ? { cardId: room.pve.picks[viewerToken], cardName: MAJOR_BY_ID.get(room.pve.picks[viewerToken])?.name ?? '' }
                : null,
        };
    }

    // 交互选择（选目标 / 视为某牌 / 弃牌 / 太阳净化 / 星星转化）
    let pick = null;
    if (room.pick && ['target', 'suit', 'discard'].includes(room.phase)) {
        const isMine = room.pick.ownerKey === viewerToken;
        const kind = room.pick.kind;
        let options = null;
        if (kind === 'target' || (kind === 'purge' && room.pick.side === 'ally')) {
            options = room.players.filter((p) => p.alive).map((p) => ({
                seat: room.players.indexOf(p) + 1, name: p.name, hp: p.hp, maxHp: p.maxHp,
            }));
        } else if (kind === 'purge' && room.pick.side === 'enemy') {
            options = (room.foes ?? []).filter((f) => f.alive).map((f, i) => ({
                seat: i + 1,
                name: f.name,
                hp: Math.max(0, Math.round(f.hp)),
                maxHp: f.maxHp,
                foe: true,
                statuses: (f.statuses ?? []).filter((s) => STATUS[s.key] && STATUS[s.key].kind === 'buff').map((s) => s.key),
            }));
        }
        pick = {
            kind,
            side: room.pick.side ?? null,
            purgeKind: room.pick.purgeKind ?? null,
            isMine,
            cardId: room.pick.cardId ?? null,
            cardName: room.pick.cardId ? CARDS[room.pick.cardId]?.name ?? '' : null,
            as: room.pick.as ?? null,
            asName: room.pick.as ? CARDS[room.pick.as]?.name ?? '' : null,
            count: room.pick.count ?? 1,
            feelCount: room.pick.feelCount ?? 1,
            options,
            selected: isMine && (kind === 'discard' || kind === 'convert')
                ? { ...(room.pick.sel ?? {}) } : null,
            cfg: isMine && (kind === 'discard' || kind === 'convert') ? { ...(room.pick.cfg ?? {}) } : null,
        };
    }

    const pve = mode === 'pve' ? {
        mapId: map?.id ?? 'harbor',
        mapName: map?.name ?? '港口',
        stageIndex: room.pve?.stageIndex ?? 0,
        stageTotal: map?.stages.length ?? 3,
        stageName: room.pve?.stageName ?? '',
        stageKind: room.pve?.stageKind ?? '',
        cleared: room.pve?.cleared ?? 0,
        won: !!room.pve?.won,
        lost: room.pve?.won === false,
        active: !!room.pve?.active,
        awakened: (room.pve?.awakened ?? []).map((id) => majorInfo(room, id)).filter(Boolean),
        teamPeek: room.teamPeek?.rows ?? null,
        ranking: room.phase === 'ended' ? pveRanking(room) : null,
        target: targetFoe?.i ?? 0,
        targetName: targetFoe?.name ?? null,
    } : null;

    let priv = null;
    if (viewer) {
        priv = {
            skillCd: viewer.skillCd ?? 0,
            usedOnce: !!viewer.usedOnce,
            // 圣胎：宿命收集进度（天使 / 堕落天使两条路线分开算）
            holy: viewer.passive === 'holyFate' ? {
                angel: HOLY_FATE.cards.map((id) => ({
                    id,
                    name: MAJOR_BY_ID.get(id)?.name ?? String(id),
                    need: HOLY_FATE.up[id],
                    done: !!viewer.holyUses?.[`${id}:${HOLY_FATE.up[id]}`],
                })),
                fallen: HOLY_FATE.cards.map((id) => ({
                    id,
                    name: MAJOR_BY_ID.get(id)?.name ?? String(id),
                    need: HOLY_FATE.down[id],
                    done: !!viewer.holyUses?.[`${id}:${HOLY_FATE.down[id]}`],
                })),
            } : null,
            peekId: typeof viewer.peekId === 'number' ? viewer.peekId : null,
            peekName: typeof viewer.peekId === 'number'
                ? MAJOR_BY_ID.get(viewer.peekId)?.name ?? null : null,
            cupConvert: viewer.cupConvert
                ? { max: Math.min(viewer.cupConvert.max, viewer.hand.cup ?? 0) } : null,
            trade: viewer.trade ? { value: viewer.trade.value, picked: [...viewer.trade.picked] } : null,
            market: viewer.market ? {
                slots: viewer.market.slots.map((s, i) => ({
                    n: i + 1,
                    card: s.card,
                    name: CARDS[s.card]?.name ?? s.card,
                    cost: s.cost,
                    sold: !!s.sold,
                })),
            } : null,
            divine: viewer.divine ?? null,
            usedMajors: [...(viewer.usedMajors ?? [])],
            beastSkillCd: viewer.beast?.skillCd ?? 0,
            devilDeals: viewer.devilDeals ?? 0,
            gamblerCurse: !!viewer.gamblerCurse,
            coinsTotal: viewer.coinsTotal ?? 0,
            coinBonus: viewer.coinBonus ?? 0,
            coinIdleTurns: viewer.coinIdleTurns ?? 0,
        };
    }

    const acting = ['major', 'choice', 'minor', 'target', 'suit', 'discard'].includes(room.phase);
    return {
        code,
        mode,
        phase: room.phase,
        round: room.round,
        winner: room.winner ?? null,
        botLevel: room.players.some((p) => String(p.openid).startsWith('bot-')) ? (room.botLevel ?? 'normal') : null,
        currentSeat: acting ? room.turnIndex + 1 : null,
        currentName: acting ? cur?.name ?? null : null,
        players: room.players.map((p, i) => publicPlayer(p, i, room, viewerToken)),
        foes,
        map: map ? {
            id: map.id, name: map.name, subtitle: map.subtitle, desc: map.desc,
            stages: map.stages.map((s) => ({ id: s.id, name: s.name, kind: s.kind, boss: !!s.boss })),
        } : null,
        pve,
        tutorial: buildTutorialView(room, viewerToken),
        awaken,
        pick,
        major,
        wheel,
        charStage,
        turnInfo,
        you: viewer ? {
            seat: room.players.indexOf(viewer) + 1,
            name: viewer.name,
            isHost: room.players[0]?.openid === viewerToken,
            isPlayer: true,
            alive: !!viewer.alive,
        } : { isPlayer: false },
        priv,
        isSpectator: !viewer,
    };
}

const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** 某个 token 是不是这个房间的玩家 */
export function seatOf(code, token) {
    const room = readRoom(code);
    return room?.players.find((p) => p.openid === token) ?? null;
}
