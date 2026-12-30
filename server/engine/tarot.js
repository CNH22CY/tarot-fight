/**
 * 塔罗对战 — 零 token 游戏模块
 *
 * - 命令在 slash 中间件层被吃掉，不产生任何 LLM 调用
 * - 所有数值由代码计算
 * - 每个 (scope, peerId) 一个房间，2~4 人，落在 ~/.dsh-qqbot/tarot/rooms.json
 *
 * 伤害分类：
 *  - physical 出完小牌后的自动攻击（受格挡、防御、逃避、虚弱影响）
 *  - miracle  其余即时伤害（受格挡影响，不受防御/逃避/虚弱影响）
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { sendMarkdownChunked } from '../shared/index.js';
import {
    CARDS, MAJORS, MAJOR_BY_ID, STATUS, CHAR_BY_ID, POTION_POOL, PVE_ONLY_STATUS,
    DEAL_POOL, DEAL_COST, dealOdds, BEAST, HOLY_FATE,
    START_HAND, HAND_LIMIT, OVERFLOW_HP_COST, DRAW_PER_TURN, DRAW_WEIGHTS,
    BASIC_SUITS, INTUITION_MAP, SELECTABLE_CHARS, CHAR_PAGE_SIZE,
    PVE_MAPS, PVE_MAP_BY_ID, AWAKENABLE, majorVariant, monsterStats,
    blindHintOf, foeScaledDamage, foeScaledSupport, formatFoeMoveDesc,
} from './tarot-data.js';

const ROOT = process.env.TAROT_HOME
    ? path.join(process.env.TAROT_HOME, 'tarot')
    : path.join(os.homedir(), '.dsh-qqbot', 'tarot');
const STATE_FILE = path.join(ROOT, 'rooms.json');
const CARD_IMG_DIR = path.join(ROOT, 'cards');
const MEDIA_CACHE = path.join(ROOT, 'media-cache.json');
const API_BASE = 'https://api.bot.qq.com';
const MAX_PLAYERS = 4;
const MAPALIAS = {
    剑: 'sword', 宝剑: 'sword', 杯: 'cup', 圣杯: 'cup',
    币: 'coin', 星币: 'coin', 杖: 'wand', 权杖: 'wand',
    枪: 'pistol', 手枪: 'pistol', 希: 'hope', 希望: 'hope', 绝: 'despair', 绝望: 'despair',
};

const rnd = (n) => Math.floor(Math.random() * n);
const pick = (arr) => arr[rnd(arr.length)];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const cardName = (id) => CARDS[id]?.name ?? id;

/**
 * 大牌抽取模式：
 *  'bag'    牌堆模式：22 张洗好后依次抽，抽完才重置，一轮之内不会重复
 *  'random' 独立随机：每张都是 1/22，会出现连续两回合抽到同一张
 */
const MAJOR_DRAW_MODE = 'bag';
function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
        const j = rnd(i + 1);
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}
/** 抽一张大牌并从牌堆移除 */
function drawMajorId(room) {
    if (MAJOR_DRAW_MODE !== 'bag') return rnd(MAJORS.length);
    if (!Array.isArray(room.majorBag) || room.majorBag.length === 0) {
        room.majorBag = shuffle(MAJORS.map((c) => c.id));
    }
    return room.majorBag.pop();
}
/** 命运之轮翻出的 3 张（不含命运之轮自己，PvE 也不会翻出已觉醒的牌） */
function rollWheelIds(room, count = 3) {
    const banned = new Set(room?.pve?.awakened ?? []);
    const ids = [];
    let guard = 0;
    while (ids.length < count && guard++ < 200) {
        const id = rnd(MAJORS.length);
        if (id === 10 || ids.includes(id) || banned.has(id)) continue;
        ids.push(id);
    }
    return ids;
}
/** 小写 → 真实卡牌 / 状态 id（iSword / noShieldHeal 这类驼峰不能直接小写查） */
const CARD_KEY = new Map(Object.keys(CARDS).map((k) => [k.toLowerCase(), k]));
const STATUS_KEY = new Map(Object.keys(STATUS).map((k) => [k.toLowerCase(), k]));
const resolveCard = (raw) => {
    const s = String(raw ?? '').toLowerCase();
    return MAPALIAS[s] ?? CARD_KEY.get(s) ?? null;
};
/** 按中文名 / slug 找大牌 id（觉醒投票用） */
const resolveMajorIdByName = (raw) => {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    const hit = MAJORS.find((c) => c.name === s || c.slug === s.toLowerCase());
    return hit ? hit.id : null;
};

/* ---------------- 存档 ---------------- */
function loadRooms() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function writeJsonAtomic(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
        fs.writeFileSync(tmp, data);
        fs.renameSync(tmp, filePath);
    } catch (err) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
    }
}
function saveRooms(rooms) {
    writeJsonAtomic(STATE_FILE, JSON.stringify(rooms, null, 2));
}

/* ---------------- 卡面素材（素材管理三步上传） ---------------- */
let pendingImage = null;
function cardImage(id) {
    const c = MAJOR_BY_ID.get(id);
    if (!c) return null;
    for (const ext of ['.jpg', '.webp']) {
        const p = path.join(CARD_IMG_DIR, `${c.slug}${ext}`);
        if (fs.existsSync(p)) return p;
    }
    return null;
}
let mediaCache = null;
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

/* ---------------- 手牌 ---------------- */
const handTotal = (p) => Object.values(p.hand).reduce((a, b) => a + b, 0);
function handList(p) {
    const out = [];
    for (const [id, n] of Object.entries(p.hand)) for (let i = 0; i < n; i++) out.push(id);
    return out;
}
const playable = (id) => !!CARDS[id] && !CARDS[id].unplayable;
const playableHand = (p) => handList(p).filter(playable);

function addCard(room, p, id, n = 1, log) {
    if (!CARDS[id] || !p.alive) return 0;
    let real = id;
    // 莽夫：任何方式获得的普通小牌都变成宝剑（大牌产物不转换）。
    // 注意：只作用于「此刻获得的这张牌」，手牌里原有的牌不会被追溯转换——
    // 模仿者模仿莽夫期间也一样，模仿结束手牌保持原样。
    if (has(p, 'brute') && CARDS[id].kind === 'minor' && id !== 'pistol') real = 'sword';
    const space = HAND_LIMIT - handTotal(p);
    const add = Math.min(n, Math.max(0, space));
    if (add > 0) p.hand[real] = (p.hand[real] ?? 0) + add;
    const overflow = n - add;
    if (overflow > 0) {
        if (has(p, 'alchemy')) {
            // 炼金术士：不爆牌，溢出转为伤害与格挡（每 1 张 2 点伤害、PvE 3 点，每 2 张 1 点格挡）
            const per = room.mode === 'pve' ? 3 : 2;
            log?.push(`⚗️ ${p.name} 的炼金体质：多出的 ${overflow} 张直接转化（每张 ${per} 点）`);
            for (let i = 0; i < overflow; i++) {
                if (room.mode === 'pve' ? !hasFoes(room) : alivePlayers(room).length <= 1) break;
                const tgt = foeOf(room, p);
                if (!tgt || tgt === p || !tgt.alive) break;
                dealDamage(room, p, tgt, per, 'miracle', log);
            }
            const guard = Math.floor(overflow / 2);
            if (guard > 0) addShield(room, p, guard, log);
        } else {
            p.hp -= overflow * OVERFLOW_HP_COST;
            log?.push(`⚠️ ${p.name} 手牌超上限，丢弃 ${overflow} 张，生命 -${overflow * OVERFLOW_HP_COST}`);
            if (p.hp <= 0) { fall(room, p, log); return add; }
        }
    }
    if (real === 'contract' && (p.hand.contract ?? 0) > 0) autoContract(room, p, log);
    return add;
}
function takeCard(p, id, n = 1) {
    const have = p.hand[id] ?? 0;
    const take = Math.min(have, n);
    if (take <= 0) return 0;
    p.hand[id] = have - take;
    if (p.hand[id] <= 0) delete p.hand[id];
    return take;
}
function autoContract(room, p, log) {
    takeCard(p, 'contract', 1);
    const devil = CHAR_BY_ID.get('devil');
    p.charId = 'devil';
    p.atk = devil.atk; p.def = devil.def;
    p.passive = devil.passive;
    p.skillCd = 0;
    p.devilTurns = 0;
    p.miracleVuln = (p.miracleVuln ?? 0) + 1;
    log?.push(`😈 ${p.name} 签下契约，变成「恶魔」：${devil.desc}`);
    log?.push('　（攻击力 +' + devil.atk + '，血量保留，受到的奇迹伤害 +1，6 个自己的回合后死亡）');
}

/* ---------------- 状态 ---------------- */
const getStatus = (p, key) => (p.statuses ?? []).find((s) => s.key === key);
function cleanupStatuses(p) {
    p.statuses = (p.statuses ?? []).filter((s) => s.stacks > 0 || s.turns > 0);
}
/** 净化一个目标身上的增益 / 负面（永久状态不受影响），返回清掉的数量。
 *  opts.skipAwaken：跳过觉醒专属增益；opts.oneLayer：多层状态只清一层 */
function purgeStatuses(target, kind, log, { skipAwaken = false, oneLayer = false } = {}) {
    if (!target?.statuses) return 0;
    let cleared = 0;
    const next = [];
    for (const s of target.statuses) {
        const meta = STATUS[s.key];
        const match = meta?.kind === kind && !meta?.permanent && !(skipAwaken && meta?.awaken);
        if (!match) {
            next.push(s);
            continue;
        }
        cleared += 1;
        if (oneLayer && (s.stacks ?? 1) > 1) {
            next.push({ ...s, stacks: s.stacks - 1 });
        }
    }
    target.statuses = next;
    log?.push(cleared
        ? `🧹 ${target.name} 被净化了 ${cleared} ${oneLayer ? '层' : '个'}${kind === 'buff' ? '增益' : '负面'}效果`
        : `${target.name} 没有可净化的${kind === 'buff' ? '增益' : '负面'}效果`);
    return cleared;
}
function addStatus(room, p, key, { stacks = 1, turns = 0 } = {}, log) {
    const meta = STATUS[key];
    if (!meta) return;
    if (meta.kind === 'debuff') {
        const sh = getStatus(p, 'debuffShield');
        if (sh) {
            sh.stacks -= 1;
            cleanupStatuses(p);
            log?.push(`🛡 ${p.name} 的「庇护」抵消了「${meta.name}」`);
            return;
        }
    }
    let s = getStatus(p, key);
    const existed = !!s;
    const wasPerm = existed && (s.turns ?? 0) === 0;
    if (!s) { s = { key, stacks: 0, turns: 0 }; p.statuses.push(s); }
    // 叠加规则：见 tarot-data.js 里 STATUS 的 stack 说明
    // 注意：永久状态（turns === 0）叠加限时同名状态时保持永久，避免整条永久层数到期被清空
    switch (meta.stack ?? 'stack') {
        case 'duration':
            // 层数没有意义的限时状态：第二次触发把时间补上，而不是变成 ×2
            s.stacks = 1;
            if (turns > 0) s.turns = wasPerm ? 0 : (s.turns + turns);
            break;
        case 'flag':
            s.stacks = 1;
            if (!existed) s.turns = turns > 0 ? turns : 0;
            else if (wasPerm || turns === 0) s.turns = 0;
            else s.turns = Math.max(s.turns, turns);
            break;
        case 'counter':
            s.stacks += stacks;
            // 化合物之类给过来的「可消耗层数」也要能到期（例如药水给的护壁）
            if (!existed) s.turns = turns > 0 ? turns : 0;
            else if (wasPerm || turns === 0) s.turns = 0;
            else s.turns = Math.max(s.turns, turns);
            break;
        default:
            s.stacks += stacks;
            if (!existed) s.turns = turns > 0 ? turns : 0;
            else if (wasPerm || turns === 0) s.turns = 0;
            else s.turns = Math.max(s.turns, turns);
            break;
    }
    log?.push(`${p.name} 获得「${meta.name}」${s.stacks > 1 ? `×${s.stacks}` : ''}${s.turns ? `（${s.turns} 回合）` : ''}`);
}
function tickStatuses(p, log) {
    p.statuses = (p.statuses ?? []).filter((s) => {
        // 未知/已删除的状态键直接丢掉，避免渲染或计时时报错
        if (!STATUS[s.key]) return false;
        if (s.turns > 0) {
            s.turns -= 1;
            if (s.turns <= 0) {
                log?.push(`${p.name} 的「${STATUS[s.key].name}」结束`);
                return false;   // 限时状态到期即移除（修复此前永续的问题）
            }
        }
        return true;
    });
}

/* ---------------- 阵营 / 玩家关系 ---------------- */
const isFoe = (x) => !!x && x.side === 'foe';
const alivePlayers = (room) => room.players.filter((p) => p.alive);
const foesOf = (room) => (room.foes ?? []).filter((f) => f.alive);
const hasFoes = (room) => foesOf(room).length > 0;
const current = (room) => room.players[room.turnIndex];
function nextAlive(room, from) {
    const n = room.players.length;
    const i = room.players.indexOf(from);
    for (let k = 1; k <= n; k++) {
        const p = room.players[(i + k) % n];
        if (p.alive) return p;
    }
    return from;
}
function randomAlive(room) {
    const a = alivePlayers(room);
    return a[rnd(a.length)] ?? current(room);
}
/** PvE 的集火目标：优先 room.pve.target，目标死了就顺位到第一个活着的敌人 */
function focusFoe(room) {
    const list = room.foes ?? [];
    if (!list.length) return null;
    const alive = list.filter((f) => f.alive);
    if (!alive.length) return list[0];      // 全死了也返回一个（dealDamage 会因为 !alive 直接返回）
    const idx = clamp(room.pve?.target ?? 0, 0, alive.length - 1);
    return alive[idx];
}
export const foeOf = (room, p) => {
    if (room.mode === 'pve') {
        if (isFoe(p)) return randomAlive(room) ?? p;
        return focusFoe(room) ?? p;
    }
    if (p?.pvpTarget) {
        const chosen = room.players.find((x) => x.openid === p.pvpTarget && x !== p && x.alive);
        if (chosen) return chosen;
    }
    return nextAlive(room, p);
};
/** actor 的敌人集合（PvP：其他存活玩家；PvE 玩家：所有怪物；怪物：所有玩家） */
function enemiesOf(room, actor) {
    if (isFoe(actor)) return alivePlayers(room);
    if (room.mode === 'pve') {
        const f = foesOf(room);
        return f.length ? f : (room.foes ?? []);
    }
    return alivePlayers(room).filter((x) => x !== actor);
}
/** actor 的队友集合（含自己） */
function alliesOf(room, actor) {
    if (isFoe(actor)) return (room.foes ?? []).filter((f) => f.alive);
    return alivePlayers(room);
}
/** 随机一名敌人（战车逆位、怪物随机点名等） */
function randomEnemy(room, actor) {
    if (room.mode !== 'pve') return randomAlive(room) ?? actor;
    const list = enemiesOf(room, actor).filter((x) => x.alive);
    return list[rnd(list.length)] ?? actor;
}
const firstAliveIndex = (room) => room.players.findIndex((p) => p.alive);
/** 驯兽师的猛兽（存活时才会替本体承伤/出手） */
const beastOf = (p) => (p.passive === 'beast' && p.beast?.alive ? p.beast : null);

/**
 * 有效被动：模仿者会临时复制别人的被动，所以行为判定统一走这里。
 * 注意 p.passive 本身仍是 'mimic'（用来触发每 2 回合重摇）。
 */
function effPassive(p) {
    if (p.passive !== 'mimic') return p.passive;
    return p.mimicPassive ?? null;
}
const has = (p, key) => effPassive(p) === key;

/**
 * 活尸的重生是本体专属能力，模仿者复制不到（只复制到「回合结束回 1 血」）。
 */
const canRevive = (p) => has(p, 'revive') && p.passive !== 'mimic';

/**
 * 统一的「倒下」处理：活尸会以一半生命重生一次（攻击力 +1），其余直接出局。
 * 所有致死路径（伤害、爆牌…）都必须走这里，否则活尸会在某些死法下不复活。
 */
function fall(room, p, log) {
    if (p.hp > 0) return false;
    // 活尸 PvE：每次死亡都会自爆，对敌人造成最大生命值一半的奇迹伤害
    if (room.mode === 'pve' && canRevive(p)) {
        const boom = Math.floor(p.maxHp / 2);
        log?.push(`🧟💥 ${p.name} 的尸体炸开：对敌人造成 ${boom} 点奇迹伤害`);
        dealDamage(room, p, foeOf(room, p), boom, 'miracle', log);
    }
    if (canRevive(p) && !p.revived) {
        p.revived = true;
        p.hp = Math.floor(p.maxHp / 2);
        p.atk += 1;
        log?.push(`🧟 ${p.name} 以 ${p.hp} 点生命重生，攻击力 +1（现 ${p.atk}）`);
    } else {
        p.hp = 0;
        p.alive = false;
        log?.push(`💀 ${p.name} 倒下`);
    }
    return true;
}

/** 堕落天使：攻击力 + 已损生命的 15%（向下取整） */
const fallenAtk = (p) => (p.charId === 'fallen' ? p.atk + Math.floor((p.maxHp - p.hp) * 0.15) : p.atk);

/**
 * 圣胎的宿命：两条路线分开计数（同名的正位/逆位互不影响），哪条先凑齐就转哪边。
 * holyUses 形如 { '11:up': 1, '11:rev': 1 }。
 */
function holyDone(p, set) {
    return HOLY_FATE.cards.every((id) => p.holyUses?.[`${id}:${set[id]}`]);
}

function tryHolyTransform(room, p, log) {
    if (p.passive !== 'holyFate' || p.charId !== 'holy') return;
    const up = holyDone(p, HOLY_FATE.up);
    const down = holyDone(p, HOLY_FATE.down);
    if (!up && !down) return;
    const id = up ? 'angel' : 'fallen';
    const ch = CHAR_BY_ID.get(id);
    // 血量上限变高时补回差值（80 → 90 就多回 10 点，不会凭空掉血）
    const oldMax = p.maxHp;
    p.charId = id;
    p.atk = ch.atk;
    p.def = ch.def;
    p.maxHp = ch.hp;
    if (p.maxHp > oldMax) p.hp += p.maxHp - oldMax;
    p.hp = Math.min(p.hp, p.maxHp);
    p.passive = ch.passive ?? null;
    p.skillCd = 0;
    addStatus(room, p, 'flight', {}, log);
    log.push(id === 'angel'
        ? `😇 ${p.name} 的宿命达成：化身「天使」！（生命上限 ${oldMax} → ${p.maxHp}，当前 ${p.hp}）`
        : `😈 ${p.name} 的宿命反转：堕化为「堕落天使」！（生命上限 ${oldMax} → ${p.maxHp}，当前 ${p.hp}）`);
}

/* ---------------- 伤害 / 治疗 ---------------- */
function heal(room, p, n, log) {
    if (getStatus(p, 'noShieldHeal')) { log?.push(`${p.name} 被封印，回复无效`); return 0; }
    if (p.hp <= 0) return 0;
    let amt = n;
    // 罪孽深重：格挡与回复效果 -25%
    if (getStatus(p, 'deepSin')) {
        amt = Math.floor(amt * 0.75);
        log?.push(`⛓ ${p.name} 处于「罪孽深重」，回复降为 ${amt}`);
    }
    // 流血：回复效果减半（向下取整）
    if (getStatus(p, 'bleed')) {
        amt = Math.floor(amt / 2);
        log?.push(`🩸 ${p.name} 处于流血状态，回复减半为 ${amt}`);
    }
    // 驯兽师：猛兽活着时优先回猛兽；猛兽满血后的溢出治疗回给本体
    const beast = beastOf(p);
    let real = 0;
    if (beast) {
        const bBefore = beast.hp;
        beast.hp = Math.min(beast.maxHp, beast.hp + amt);
        const bReal = beast.hp - bBefore;
        if (bReal > 0) {
            real += bReal;
            log?.push(`🐺 ${p.name} 的猛兽回复 ${bReal}（${beast.hp}/${beast.maxHp}）`);
        }
        const overflow = amt - bReal;
        if (overflow > 0 && p.hp < p.maxHp) {
            const pBefore = p.hp;
            p.hp = Math.min(p.maxHp, p.hp + overflow);
            const pReal = p.hp - pBefore;
            if (pReal > 0) {
                real += pReal;
                log?.push(`💚 溢出治疗回复 ${p.name} 本体 ${pReal}（${p.hp}/${p.maxHp}）`);
            }
        }
        if (real > 0 && p.stats) p.stats.healed += real;
        return real;
    }
    const before = p.hp;
    p.hp = Math.min(p.maxHp, p.hp + amt);
    real = p.hp - before;
    if (real > 0) {
        if (p.stats) p.stats.healed += real;
        log?.push(`${p.name} 回复 ${real}`);
        // 苦行僧：回复生命时苦修层数减半（向下取整：5→2→1→0）
        if (has(p, 'ascetic')) {
            const asc = getStatus(p, 'ascetic');
            if (asc) {
                const before2 = asc.stacks;
                asc.stacks = Math.floor(asc.stacks / 2);
                cleanupStatuses(p);
                log?.push(`🧘 苦行僧回复了生命，「苦修」${before2} → ${asc.stacks}`);
            }
        }
    }
    return real;
}
function addShield(room, p, n, log) {
    if (getStatus(p, 'noShieldHeal')) { log?.push(`${p.name} 被封印，格挡无效`); return 0; }
    let amt = n;
    // 「翻倍」是玩家自己的回合状态，别让怪物蹭到
    if (room.turn?.shieldDouble && !isFoe(p)) amt *= 2;
    // 罪孽深重：格挡效果 -25%
    if (getStatus(p, 'deepSin')) amt = Math.floor(amt * 0.75);
    p.shield += amt;
    log?.push(`${p.name} 格挡 +${amt}（现 ${p.shield}）`);
    return amt;
}
/** 月亮逆位：本回合手牌数值 +层数（「月华」状态） */
const handBuffOf = (p) => getStatus(p, 'handUp')?.stacks ?? 0;
const num = (p, v) => Math.max(0, v + handBuffOf(p));
/** PvE 结算面板用：记录造成 / 承受的有效伤害 */
function recordDamage(from, to, amt) {
    if (!amt || amt <= 0) return;
    if (isFoe(to) && from?.stats) from.stats.dealt += amt;
    if (to?.stats && from !== to) to.stats.taken += amt;
}
function dealDamage(room, from, to, amount, kind, log, opts = {}) {
    if (!to.alive || amount <= 0) return 0;
    // PvE：圣骑士的「嘲讽」把敌人对队友的伤害全部接到自己身上
    if (room.mode === 'pve' && isFoe(from) && !isFoe(to)) {
        const taunter = alivePlayers(room).find((x) => getStatus(x, 'taunt'));
        if (taunter && taunter !== to && taunter.alive) {
            log?.push(`🛡 ${taunter.name} 的「嘲讽」接下了打向 ${to.name} 的伤害`);
            to = taunter;
        }
    }
    let amt = amount;
    const str = getStatus(from, 'strength');
    if (str) amt += str.stacks;
    const strAwk = getStatus(from, 'strAwaken');
    if (strAwk) amt += strAwk.stacks;
    if (getStatus(to, 'guilty')) amt += 1;
    // 罪孽深重：受到的伤害 +3
    if (getStatus(to, 'deepSin')) amt += 3;
    // 恶魔：受到的奇迹伤害 +1（契约化身与「恶魔精血」都算）
    if (kind === 'miracle') amt += (to.miracleVuln ?? 0);
    // 圣骑士：受到的奇迹伤害 -1
    if (kind === 'miracle' && has(to, 'miracleResist')) amt = Math.max(0, amt - 1);
    // 圣胎 / 怪物：受到的所有伤害 -N；苦行僧苦修 > 3 层时受伤 -1
    const ascRed = has(to, 'ascetic') && (getStatus(to, 'ascetic')?.stacks ?? 0) > 3 ? 1 : 0;
    const flatRed = (CHAR_BY_ID.get(to.charId)?.dmgReduce ?? 0) + (to.dmgReduce ?? 0) + ascRed;
    if (flatRed > 0) amt = Math.max(0, amt - flatRed);
    // 赌徒反面：受到的伤害 +50%
    if (to.gamblerCurse) amt = Math.ceil(amt * 1.5);
    // 孤高：受到的伤害 -层数
    const sol = getStatus(to, 'solitude');
    if (sol) amt = Math.max(0, amt - sol.stacks);

    // 变异（化合物专属）：造成的任意伤害 +50%
    if (getStatus(from, 'mutation')) amt = Math.ceil(amt * 1.5);
    // 赌徒硬币正面：本回合对敌人造成的所有伤害翻倍
    if (from !== to && from?.doubleAttack && !opts.holyRider && !opts.reflected && !opts.noDouble) amt *= 2;
    // 天使 / 堕落天使：对带负面 / 正面状态的敌人 +25%（自己打自己不算）
    if (from !== to) {
        if (from.charId === 'angel' && (to.statuses ?? []).some((s) => STATUS[s.key]?.kind === 'debuff')) {
            amt = Math.ceil(amt * 1.25);
        }
        if (from.charId === 'fallen' && (to.statuses ?? []).some((s) => STATUS[s.key]?.kind === 'buff')) {
            amt = Math.ceil(amt * 1.25);
        }
    }
    // 脆弱（PvE）：受到的伤害 +25%
    if (getStatus(to, 'vuln')) amt = Math.ceil(amt * 1.25);
    // 圣骑士嘲讽减伤（PvE）：每有 1 名存活队友，受到的敌人伤害 -10%（最高 -30%）
    if (room.mode === 'pve' && isFoe(from) && !isFoe(to) && getStatus(to, 'taunt')) {
        const allies = alivePlayers(room).filter((x) => x !== to).length;
        if (allies > 0) amt = Math.max(0, Math.floor(amt * (1 - Math.min(0.3, 0.1 * allies))));
    }
    // 幻觉·失手（PvE 月亮正位）：攻击有 25% 概率直接失败
    if (kind === 'physical' && getStatus(from, 'delusionAtk') && Math.random() < 0.25) {
        log?.push(`🌀 ${from.name} 被幻觉干扰，攻击落空了`);
        return 0;
    }

    // 物理闪避：逃避（50%，仅成功时消耗一层）与刺客闪避（25%）合并，总上限 50%
    const sl = getStatus(to, 'softleg');
    const hasDodge25 = has(to, 'dodge25');
    if (kind === 'physical' && (sl || hasDodge25)) {
        const roll = Math.random();
        if (hasDodge25 && roll < 0.25) {
            log?.push(`💨 ${to.name} 闪避了这次物理攻击`);
            return 0;
        }
        if (sl && roll < 0.5) {
            sl.stacks -= 1;
            cleanupStatuses(to);
            log?.push(`🌀 ${to.name} 逃避闪避了这次攻击`);
            return 0;
        }
    }
    // 塔逆位：护壁（免疫下一次受到的攻击，消耗一层）
    if (kind === 'physical') {
        const im = getStatus(to, 'immune');
        if (im) {
            im.stacks -= 1;
            cleanupStatuses(to);
            log?.push(`🛡 ${to.name} 的「护壁」挡下了这次攻击`);
            return 0;
        }
    }
    if (kind === 'physical' && getStatus(from, 'weak')) amt = Math.floor(amt * 0.75);
    // 飞行（天使）：受到的物理伤害降低 25%
    if (kind === 'physical' && getStatus(to, 'flight')) amt = Math.floor(amt * 0.75);

    // 死亡·逆位：本回合所有伤害为真实伤害，无视格挡与防御（「终结」状态）
    const trueDmg = getStatus(from, 'trueDmg');
    let blocked = 0;
    if (!trueDmg && !opts.ignoreShield && to.shield > 0) {
        blocked = Math.min(to.shield, amt);
        to.shield -= blocked;
        amt -= blocked;
        if (blocked > 0 && to?.stats && from !== to) {
            to.stats.blocked = (to.stats.blocked ?? 0) + blocked;
        }
    }
    if (kind === 'physical' && !trueDmg && !opts.ignoreDef) {
        const guardDef = beastOf(to)?.def ?? to.def ?? 0;
        amt = Math.max(0, amt - guardDef);
    }

    // 金属化（化合物专属）：把受到的物理伤害原样反弹给攻击者
    if (kind === 'physical' && amt > 0 && !opts.reflected && from !== to && getStatus(to, 'metal')) {
        log?.push(`🔩 ${to.name} 的「金属化」反弹 ${amt} 点物理伤害`);
        dealDamage(room, to, from, amt, 'physical', log, { reflected: true });
    }
    if (amt > 0 && !beastOf(to) && to.hp - amt <= 0 && (to.hand.guard ?? 0) > 0) {
        takeCard(to, 'guard', 1);
        to.hp = Math.min(to.maxHp, 5);
        log?.push(`🛡 ${to.name} 消耗「恶魔护体」，抵消致命伤害，回到 5 点生命`);
        return 0;
    }

    // 驯兽师：伤害由猛兽承担
    const beast = beastOf(to);
    if (beast) {
        beast.hp -= amt;
        recordDamage(from, to, amt);
        log?.push(`${from.name} → 🐺 猛兽 ${amt} 点${kind === 'physical' ? '物理' : '奇迹'}伤害${blocked ? `（格挡吸收 ${blocked}）` : ''}（${Math.max(0, beast.hp)}/${beast.maxHp}）`);
        if (beast.hp <= 0) {
            beast.hp = 0;
            beast.alive = false;
            log?.push('💀 猛兽倒下了，驯兽师本体暴露');
        }
        return amt;
    }

    to.hp -= amt;
    recordDamage(from, to, amt);
    log?.push(`${from.name} → ${to.name} ${amt} 点${kind === 'physical' ? '物理' : '奇迹'}伤害${blocked ? `（格挡吸收 ${blocked}）` : ''}`);

    // 天使：自己造成的物理伤害附带 20% 的奇迹伤害
    if (kind === 'physical' && from !== to && from.charId === 'angel' && amt > 0 && to.hp > 0 && !opts.holyRider) {
        const extra = Math.max(1, Math.ceil(amt * 0.2));
        log?.push(`😇 ${from.name} 的神圣余晖：附带 ${extra} 点奇迹伤害`);
        dealDamage(room, from, to, extra, 'miracle', log, { holyRider: true });
    }

    // 苦行僧：每失去一次生命获得 1 层苦修（上限 5）
    if (amt > 0 && has(to, 'ascetic')) {
        const cur = getStatus(to, 'ascetic');
        if ((cur?.stacks ?? 0) < 5) {
            const s = cur ?? { key: 'ascetic', stacks: 0, turns: 0 };
            if (!cur) to.statuses.push(s);
            s.stacks += 1;
            log?.push(`🧘 ${to.name} 获得「苦修」（${s.stacks} 层，攻击力 +${s.stacks}）`);
        }
    }

    if (to.hp <= 0) fall(room, to, log);
    return amt;
}

/* ---------------- 抽牌 / 出牌 ---------------- */
function drawCard(room, p, log, n = 1) {
    for (let i = 0; i < n; i++) {
        let suit;
        if (has(p, 'uniform')) suit = pick(BASIC_SUITS);
        else {
            let r = Math.random();
            suit = 'cup';
            for (const s of BASIC_SUITS) {
                if (r < DRAW_WEIGHTS[s]) { suit = s; break; }
                r -= DRAW_WEIGHTS[s];
            }
        }
        addCard(room, p, suit, 1, log);
    }
}
/** 星币：只作用于自己（PvE 不再给别人）；每用 2 张单张 +2，连续每 2 个自己回合未出 -1（不低于 1） */
function useCoin(room, owner, log) {
    owner.coinsTotal = (owner.coinsTotal ?? 0) + 1;
    owner.coinPlayedThisTurn = true;
    owner.coinIdleTurns = 0;
    const curBonus = owner.coinBonus ?? (2 * Math.floor((owner.coinsTotal - 1) / 2));
    const awakenBonus = getStatus(owner, 'coinUp')?.stacks ?? 0;
    const n = num(owner, 1 + curBonus) + awakenBonus;
    log.push(`星币：${owner.name} 的第 ${owner.coinsTotal} 张，造成 ${n} 点奇迹伤害${awakenBonus ? `（含强化 +${awakenBonus}）` : ''}`);
    const step = (owner.coinStep ?? ((owner.coinsTotal - 1) % 2)) + 1;
    if (step >= 2) {
        owner.coinBonus = curBonus + 2;
        owner.coinStep = 0;
    } else {
        owner.coinBonus = curBonus;
        owner.coinStep = step;
    }
    dealDamage(room, owner, foeOf(room, owner), n, 'miracle', log, { ignoreDef: true });
}
/** 权杖：统一 3 点格挡，PvE 可给队友（格挡吸收在 dealDamage 中记入结算，避免重复计分） */
function useWand(room, target, log, actor = null) {
    addShield(room, target, num(actor ?? target, 3), log);
}
/** 直觉之系列按基础牌结算 */
function playBase(room, p, base, log, opts = {}) {
    const ally = opts.target && !isFoe(opts.target) && opts.target.alive ? opts.target : null;
    if (base === 'sword') {
        const v = num(p, 3 + (getStatus(p, 'swordUp')?.stacks ?? 0));
        room.turn.addDmg += v; log.push(`宝剑：本次攻击 +${v}`);
    }
    else if (base === 'cup') heal(room, ally ?? p, num(p, 2), log);
    else if (base === 'coin') useCoin(room, p, log);
    else if (base === 'wand') useWand(room, ally ?? p, log, p);
}
/** 打出一张牌；返回是否消耗出牌数。opts.as：魔术师逆位的「视为某小牌」，opts.target：PvE 指定队友 */
function playCard(room, p, id, log, opts = {}) {
    let real = id;
    const as = ['sword', 'cup', 'coin', 'wand'].includes(opts.as) ? opts.as : null;
    if (!as && getStatus(p, 'delusion') && Math.random() < 0.25) {
        const others = playableHand(p).filter((x) => x !== id);
        if (others.length) {
            const alt = pick(others);
            log?.push(`🌀 ${p.name} 的「幻觉」发作，${cardName(id)} 变成 ${cardName(alt)}`);
            real = alt;
        }
    }
    const meta = CARDS[real];
    if (!meta || meta.unplayable) return false;
    takeCard(p, real, 1);
    log?.push(`${p.name} 打出 ${cardName(real)}${as ? `（视为${cardName(as)}）` : ''}`);

    if (as) { playBase(room, p, as, log, opts); return true; }
    if (meta.base) { playBase(room, p, meta.base, log, opts); return !meta.noPlayCost; }
    switch (real) {
        case 'sword': {
            const v = num(p, 3 + (getStatus(p, 'swordUp')?.stacks ?? 0));
            room.turn.addDmg += v; log.push(`宝剑：本次攻击 +${v}`);
            break;
        }
        case 'cup': heal(room, (opts.target && !isFoe(opts.target) && opts.target.alive) ? opts.target : p, num(p, 2), log); break;
        case 'coin': useCoin(room, p, log); break;
        case 'wand': useWand(room, (opts.target && !isFoe(opts.target) && opts.target.alive) ? opts.target : p, log, p); break;
        case 'pistol': {
            const n = room.mode === 'pve' ? 12 : 10;
            log.push(`手枪开火（${n} 点）`);
            dealDamage(room, p, foeOf(room, p), num(p, n), 'miracle', log, { ignoreShield: true, ignoreDef: true });
            break;
        }
        case 'hope':
            // 希望：不消耗出牌数（元数据里 noPlayCost），原本的「出牌数 +1」已移除
            room.turn.addDmg += num(p, 2);
            addShield(room, p, num(p, 1), log);
            heal(room, p, num(p, 1), log);
            break;
        case 'justice':
            room.turn.extraMiracle += num(p, 5);
            log.push(`正义圣剑：本次攻击额外 +${num(p, 5)} 奇迹伤害`);
            // 觉醒·正义：每回合第一张正义圣剑使出牌数 +1
            if (room.mode === 'pve' && room.pve?.justiceFirst && !p.justiceFirstUsed) {
                p.justiceFirstUsed = true;
                room.turn.playBonus += 1;
                log.push('⚖️ 觉醒·正义：本回合第一张正义圣剑使出牌数 +1');
            }
            break;
        case 'potion': {
            const pool = room.mode === 'pve'
                ? POTION_POOL
                : POTION_POOL.filter((k) => !PVE_ONLY_STATUS.has(k));
            const st = pick(pool.length ? pool : POTION_POOL);
            addStatus(room, p, st, { stacks: 1, turns: 2 }, log);
            addStatus(room, p, 'compound', { stacks: 1, turns: 2 }, log);
            log.push(`🧪 ${p.name} 喝下化合物：攻击力 +1，持续 2 回合`);
            break;
        }
        case 'blood':
            p.atk += 2;
            p.miracleVuln = (p.miracleVuln ?? 0) + 1;
            log.push(`🩸 ${p.name} 炼化恶魔精血：攻击力永久 +2（现 ${p.atk}），受到奇迹伤害 +1`);
            break;
        case 'gaze': {
            if (p.hp <= 1) {
                p.hand.gaze = (p.hand.gaze ?? 0) + 1;
                log.push('生命不足，恶魔凝视没有生效（牌回到手中）');
                return false;
            }
            p.hp -= 1;
            log.push(`${p.name} 消耗 1 点生命`);
            dealDamage(room, p, foeOf(room, p), num(p, 5), 'miracle', log);
            p.hand.gaze = (p.hand.gaze ?? 0) + 1;
            log.push('恶魔凝视回到手中');
            break;
        }
        case 'despairFeel': {
            // 星星·逆位（PvE）：失去 5 点生命，给所有敌人施加 6 种对怪生效的负面效果 1 回合
            if (p.hp <= 5) {
                p.hand.despairFeel = (p.hand.despairFeel ?? 0) + 1;
                log.push('生命不足 5 点，感受绝望没有生效（牌回到手中）');
                return false;
            }
            p.hp -= 5;
            log.push(`${p.name} 失去 5 点生命，把绝望倾泻出去`);
            const foeDebuffs = ['weak', 'vuln', 'noShieldHeal', 'bleed', 'guilty', 'delusionAtk'];
            for (const foe of enemiesOf(room, p)) {
                if (!foe.alive) continue;
                for (const key of foeDebuffs) {
                    addStatus(room, foe, key, { stacks: 1, turns: 1 }, log);
                }
            }
            log.push('💀 所有敌人被施加了 6 种负面效果（1 回合）');
            break;
        }
        default: break;
    }
    return !meta.noPlayCost;
}

/* ---------------- 出牌数 / 回合 ---------------- */
export function playLimit(room, p) {
    let n = 2 + room.turn.playBonus;
    const ep = getStatus(p, 'extraPlay');
    if (ep) n += ep.stacks;
    if (has(p, 'brute') && p.hp < p.maxHp * 0.5) n += 1;   // 莽夫：只有半血以下才 +1
    if (has(p, 'uniform') && p.turnsPlayed % 2 === 0) n += 1;
    if (room.turn.playDouble) n *= 2;   // 倒吊人正位：下回合出牌数翻倍
    return n;
}
/* ---------------- 回合 / 胜负 ---------------- */
/**
 * 胜负判定。
 * PvP：只剩 1 人（或 0 人）存活 → 结束。
 * PvE：全员倒下 → 失败；当前阶段怪物全灭 → 打小怪进觉醒、打 Boss 直接通关。
 */
function checkEnd(room, log) {
    if (room.phase === 'ended') return true;
    if (room.mode === 'pve') {
        if (!alivePlayers(room).length) {
            room.phase = 'ended';
            room.winner = null;
            room.pve = { ...room.pve, won: false };
            log?.push('💀 全员倒下，港口把你们留了下来……');
            return true;
        }
        if (!room.pve?.active) return false;
        if (!hasFoes(room)) {
            const map = PVE_MAP_BY_ID.get(room.pve.mapId) ?? PVE_MAPS[0];
            const last = room.pve.stageIndex >= (map?.stages.length ?? 1) - 1;
            if (last) {
                room.phase = 'ended';
                room.pve = { ...room.pve, won: true, cleared: map.stages.length };
                room.winner = '团队';
                log?.push('🏆 **通关！** 港口的潮水退了下去，你们活着走了出来。');
                return true;
            }
            startAwaken(room, log);
            return false;
        }
        return false;
    }
    const alive = alivePlayers(room);
    if (alive.length <= 1) {
        room.phase = 'ended';
        room.winner = alive[0]?.name ?? null;
        return true;
    }
    return false;
}
/** 轮转到下一位存活玩家；返回 true 表示这一圈已经转完（该怪物行动了） */
function advanceTurn(room) {
    const n = room.players.length;
    const acted = new Set(room.actedThisRound ?? []);
    acted.add(room.turnIndex);
    room.actedThisRound = [...acted];
    for (let k = 1; k <= n; k++) {
        const idx = (room.turnIndex + k) % n;
        if (!room.players[idx].alive) continue;
        if (acted.has(idx)) continue;
        room.turnIndex = idx;
        return false;
    }
    // 这一圈已经没人没行动过了：清空记录，下一圈从最前面的存活玩家开始
    room.actedThisRound = [];
    for (let idx = 0; idx < n; idx++) {
        if (room.players[idx].alive) { room.turnIndex = idx; break; }
    }
    return true;
}

/* ---------------- PvE：怪物 / 阶段 / 觉醒 / 结算 ---------------- */
const freshTurn = () => ({
    addDmg: 0, playBonus: 0, extraTurnAfter: false, extraMiracle: 0,
    skipPhase: false, playDouble: false, shieldDouble: false,
});

/** 按玩家人数缩放后生成一只怪物 */
function makeFoe(room, stage) {
    const st = monsterStats(stage, room.players.length);
    return {
        side: 'foe', kind: stage.kind ?? 'minion', id: stage.id, name: stage.name,
        title: stage.title ?? '', desc: stage.desc ?? '',
        hp: st.hp, maxHp: st.hp, atk: st.atk, baseAtk: stage.atk ?? st.atk, def: st.def, dmgReduce: st.dmgReduce,
        playerCount: room.players.length,
        shield: 0, statuses: [], alive: true, hand: {}, charId: null, passive: null,
        moveIndex: 0, phase: 0, isBoss: !!stage.boss, stage,
        turnsPlayed: 0, stats: null,
    };
}
/** PvE 开战洗牌堆时，把已觉醒的塔罗牌保底洗入前半段（前 10 张内，pop() 从尾部出牌） */
function seedAwakenedBag(room) {
    if (MAJOR_DRAW_MODE !== 'bag') return;
    const awakened = room.pve?.awakened ?? [];
    if (!awakened.length) return;
    const awkSet = new Set(awakened);
    const others = shuffle(MAJORS.map((c) => c.id).filter((id) => !awkSet.has(id)));
    const frontCount = Math.min(10, MAJORS.length);
    const frontOthers = Math.max(0, frontCount - awakened.length);
    const topSlice = shuffle([...awakened, ...others.slice(0, frontOthers)]);
    const bottomSlice = others.slice(frontOthers);
    room.majorBag = [...bottomSlice, ...topSlice];
}
function spawnStage(room, log) {
    const map = PVE_MAP_BY_ID.get(room.pve.mapId) ?? PVE_MAPS[0];
    const stage = map.stages[room.pve.stageIndex] ?? map.stages[map.stages.length - 1];
    room.foes = [makeFoe(room, stage)];
    room.pve.target = 0;
    room.pve.stageName = stage.name;
    room.pve.stageKind = stage.kind;
    seedAwakenedBag(room);
    const foe = room.foes[0];
    log?.push(`⚔️ **${map.name} · 第 ${room.pve.stageIndex + 1}/${map.stages.length} 战：${foe.name}**（${foe.hp} 点生命）`);
    if (foe.isBoss) {
        log?.push(`👑 最终战：${stage.title}。击败它就能离开港口。`);
        // 圣女加强：迎击 Boss 时，神启如果没有可用次数，补一次
        for (const p of room.players) {
            if (p.charId === 'saint' && p.usedOnce) {
                p.usedOnce = false;
                log?.push(`✨ ${p.name} 面对港口主宰，重新获得了「神启」`);
            }
        }
    }
}
/** 小怪被清光：进入全员觉醒投票 */
function startAwaken(room, log) {
    const options = AWAKENABLE.filter((id) => !(room.pve.awakened ?? []).includes(id));
    if (!options.length) {
        log?.push('✨ 所有可觉醒的塔罗牌都已经觉醒了');
        beginNextStage(room, log);
        return;
    }
    room.phase = 'awaken';
    room.pve.picks = {};
    room.pve.options = options;
    room.major = null;
    room.wheel = null;
    room.pick = null;
    room.hiddenFor = null;
    log?.push('🏅 **战斗胜利！** 从下面选一张塔罗牌觉醒：所有人选完后按票数决定，票数相同则随机。');
}
/** 觉醒结束，进入下一阶段（只保留血量与角色进度） */
function beginNextStage(room, log) {
    room.pve.stageIndex += 1;
    room.pve.cleared = room.pve.stageIndex;
    room.pve.picks = {};
    room.pve.options = null;
    room.pve.active = true;
    room.pve.justiceFirst = false;
    room.phase = 'major';
    room.major = null;
    room.wheel = null;
    room.pick = null;
    room.hiddenFor = null;
    room.teamPeek = null;
    for (const p of room.players) {
        // 新的一场战斗：只保留血量与角色进度（圣胎宿命、猛兽成长、技能计数…）。
        // 增益/负面状态、星币累计、格挡、技能 CD 全部清零。
        p.shield = 0;
        p.coinsTotal = 0;
        p.coinBonus = 0;
        p.coinStep = 0;
        p.coinIdleTurns = 0;
        p.coinPlayedThisTurn = false;
        p.atkBonusThisTurn = 0;
        p.playedThisTurn = 0;
        p.doubleAttack = false;
        p.gamblerCurse = false;
        p.cupConvert = null;
        p.trade = null;
        p.market = null;
        p.divine = null;
        p.usedMajors = [];
        p.skillCd = 0;
        if (p.beast) p.beast.skillCd = 0;
        // 永久状态（如天使的「飞行」）属于角色形态，保留
        p.statuses = (p.statuses ?? []).filter((s) => STATUS[s.key]?.permanent);
        // 每场战斗重置手牌，但恶魔交易给的牌（凝视 / 护体 / 精血）保留
        const keep = {};
        for (const id of ['gaze', 'guard', 'blood']) if ((p.hand?.[id] ?? 0) > 0) keep[id] = p.hand[id];
        const start = p.passive === 'brute' ? { sword: 8 } : { ...START_HAND };
        p.hand = { ...start, ...keep };
    }
    log?.push('🃏 新的一场战斗：手牌已重置（恶魔交易获得的牌保留）');
    spawnStage(room, log);
    room.turnIndex = Math.max(0, firstAliveIndex(room));
    room.actedThisRound = [];
    room.round += 1;
    beginTurn(room, log);
}
/** 计算怪物下一招的候选列表（不改状态；供 foeMove / foeIntent 共用） */
function foeMovePlan(foe) {
    const stage = foe.stage;
    const moves = stage?.moves ?? [];
    if (!moves.length) return { list: [], phase: foe.phase ?? 0, moves };
    let phase = Math.max(0, foe.phase ?? 0);
    let list;
    if (stage.phases?.length) {
        const ratio = foe.hp / Math.max(1, foe.maxHp);
        let reached = 0;
        for (let i = 0; i < stage.phases.length; i++) if (ratio < stage.phases[i].below) reached = i + 1;
        phase = Math.max(phase, reached);
        list = moves.map((_, i) => i).filter((i) => (moves[i].phase ?? 0) <= phase);
        if (!list.length) list = moves.map((_, i) => i);
    } else if (stage.rotation?.length) {
        list = stage.rotation;
    } else {
        list = moves.map((_, i) => i);
    }
    return { list, phase, moves };
}
/** 怪物选招：小怪按 rotation 轮转；Boss 按血量阶段解锁招式 */
function foeMove(foe, log) {
    const stage = foe.stage;
    const moves = stage?.moves ?? [];
    if (!moves.length) return null;
    if (stage.phases?.length) {
        const plan = foeMovePlan(foe);
        while (foe.phase < plan.phase) {
            foe.phase += 1;
            const ph = stage.phases[foe.phase - 1];
            if (ph?.log) log?.push(ph.log);
        }
    }
    const plan = foeMovePlan(foe);
    const list = plan.list.length ? plan.list : moves.map((_, i) => i);
    const idx = ((foe.moveIndex ?? 0) % list.length + list.length) % list.length;
    const at = list[idx];
    foe.moveIndex = (idx + 1) % list.length;
    return moves[at] ?? moves[0];
}
/**
 * 敌人意图：给界面用，按当前血量预判下一招，但**不推进任何状态**。
 * 返回 { name, desc, phase, stunned, extra }
 */
export function foeIntent(room, foe) {
    if (!foe || !foe.alive) return null;
    const stage = foe.stage;
    const moves = stage?.moves ?? [];
    if (!moves.length) return null;
    if (getStatus(foe, 'stun')) {
        return { name: '晕眩', desc: '跳过下个回合', phase: foe.phase ?? 0, stunned: true, extra: false };
    }
    const plan = foeMovePlan(foe);
    const list = plan.list.length ? plan.list : moves.map((_, i) => i);
    const move = moves[list[foe.moveIndex % list.length]];
    if (!move) return null;
    const extra = stage.extraActionPhase != null && plan.phase >= stage.extraActionPhase;
    return {
        name: move.name,
        desc: formatFoeMoveDesc(foe, move),
        phase: plan.phase,
        stunned: false,
        extra,
    };
}
function foeTurn(room, foe, log) {
    if (!foe.alive || room.phase === 'ended' || room.phase === 'awaken') return;
    if (getStatus(foe, 'stun')) {
        foe.statuses = foe.statuses.filter((s) => s.key !== 'stun');
        log?.push(`💫 ${foe.name} 被晕眩，跳过了这个回合`);
        tickStatuses(foe, log);
        cleanupStatuses(foe);
        return;
    }
    if (foe.shield > 0) {
        const before = foe.shield;
        foe.shield = Math.floor(foe.shield / 2);
        if (before !== foe.shield) log?.push(`🛡 ${foe.name} 的格挡减半（${before} → ${foe.shield}）`);
    }
    const move = foeMove(foe, log);
    if (move) {
        const desc = formatFoeMoveDesc(foe, move);
        log?.push(`👹 **${foe.name}** 使用「${move.name}」${desc ? `：${desc}` : ''}`);
        resolveOps(room, foe, move.ops, log);
    }
    // 残血 Boss 每回合追加一次行动
    const stage = foe.stage;
    if (foe.alive && stage.extraActionPhase != null && foe.phase >= stage.extraActionPhase
        && room.phase !== 'ended' && room.phase !== 'awaken') {
        const extra = foeMove(foe, log);
        if (extra) {
            const extraDesc = formatFoeMoveDesc(foe, extra);
            log?.push(`⚡ **${foe.name} 崩坏追击**：追加「${extra.name}」${extraDesc ? `：${extraDesc}` : ''}`);
            resolveOps(room, foe, extra.ops, log);
        }
    }
    tickStatuses(foe, log);
    cleanupStatuses(foe);
}
/** 所有玩家行动完 → 怪物依次行动 */
function runFoeTurns(room, log) {
    for (const foe of foesOf(room)) {
        if (room.phase === 'ended' || room.phase === 'awaken') break;
        foeTurn(room, foe, log);
        if (checkEnd(room, log)) break;
    }
    let taunted = false;
    for (const p of room.players) {
        if (getStatus(p, 'taunt')) {
            p.statuses = p.statuses.filter((s) => s.key !== 'taunt');
            taunted = true;
        }
    }
    if (taunted) log?.push('🛡 嘲讽效果结束');
}
/**
 * 一位玩家的回合结束后的公共流程：判胜负 → 额外回合 → 轮转 → （PvE）怪物行动。
 * 返回 false 表示不该再 beginTurn（战斗已经结束 / 进入觉醒）。
 */
function afterTurn(room, log) {
    if (checkEnd(room, log)) return false;
    if (room.phase === 'awaken') return false;
    if (room.turn.extraTurnAfter) {
        room.turn.extraTurnAfter = false;
        log?.push(`🔁 ${current(room).name} 获得额外回合`);
        return true;
    }
    const wrapped = advanceTurn(room);
    if (room.mode === 'pve') {
        if (wrapped) {
            runFoeTurns(room, log);
            if (checkEnd(room, log)) return false;
            if (room.phase === 'awaken') return false;
            room.turnIndex = Math.max(0, firstAliveIndex(room));
            room.actedThisRound = [];
            room.round += 1;
        }
    } else {
        room.round += 1;
    }
    return true;
}
/** 某张大牌在当前房间里的真实效果与文案（PvE 改版 / 觉醒） */
function majorView(room, id) {
    const card = MAJOR_BY_ID.get(id);
    if (!card) return null;
    const awakened = (room.pve?.awakened ?? []).includes(id);
    const v = majorVariant(card, { pve: room.mode === 'pve', awakened });
    return {
        id, name: card.name, slug: card.slug, awakened,
        up: v.up, rev: v.rev, upText: v.upText, revText: v.revText,
    };
}
function beginTurn(room, log) {
    const p = current(room);
    // 团队预视只保留到下一轮结束
    if (room.teamPeek && room.round > (room.teamPeek.untilRound ?? room.round)) room.teamPeek = null;
    // 晕眩（PvE）：跳过整个回合
    if (room.mode === 'pve' && getStatus(p, 'stun')) {
        p.statuses = p.statuses.filter((s) => s.key !== 'stun');
        log?.push(`💫 ${p.name} 被晕眩，跳过了这个回合`);
        room.turn = freshTurn();
        room.pve.skipGuard = (room.pve.skipGuard ?? 0) + 1;
        if (room.pve.skipGuard <= 12 && afterTurn(room, log)) beginTurn(room, log);
        room.pve.skipGuard = 0;
        return;
    }
    room.turn = freshTurn();
    p.playedThisTurn = 0;
    p.atkBonusThisTurn = 0;
    p.turnsPlayed = (p.turnsPlayed ?? 0) + 1;
    p.gamblerCurse = false;   // 赌徒反面的惩罚只持续到下次自己的回合
    p.justiceFirstUsed = false;   // 觉醒·正义：每回合第一张正义圣剑
    // PvP 里如果使用了嘲讽，下次自己回合开始时清除，避免永久残留
    if (room.mode !== 'pve' && getStatus(p, 'taunt')) {
        p.statuses = p.statuses.filter((s) => s.key !== 'taunt');
    }

    // 倒吊人正位留下的「翻倍」：本回合出牌数与格挡翻倍（用掉即移除）
    if (getStatus(p, 'doubleUp')) {
        p.statuses = p.statuses.filter((s) => s.key !== 'doubleUp');
        room.turn.playDouble = true;
        room.turn.shieldDouble = true;
        log.push('🌀 「翻倍」生效：本回合出牌数与格挡翻倍');
    }

    // 驯兽师：PvP 每 3 回合 / PvE 每 4 回合猛兽成长一次
    if (p.passive === 'beast' && p.beast?.alive) {
        const b = p.beast;
        const every = room.mode === 'pve' ? (BEAST.growthEveryPve ?? 4) : BEAST.growthEvery;
        b.growths += 1;
        if (b.growths % every === 0) {
            const hpBefore = b.hp;
            b.atk = Math.min(BEAST.capAtk, b.atk + BEAST.growAtk);
            b.def = Math.min(BEAST.capDef, b.def + BEAST.growDef);
            b.maxHp = Math.min(BEAST.capHp, b.maxHp + BEAST.growHp);
            b.hp = Math.min(b.maxHp, b.hp + BEAST.growHp);
            log.push(`🐺 猛兽成长：${b.atk}/${b.def}/${b.maxHp}，生命 ${hpBefore} → ${b.hp}/${b.maxHp}`);
            if (!b.full && b.atk >= BEAST.capAtk && b.def >= BEAST.capDef && b.maxHp >= BEAST.capHp) {
                b.full = true;
                log.push('🐺 猛兽成长为完全体，习得「撕咬」');
            }
        }
    }
    // 模仿者：每 2 回合更换一次模仿对象
    if (p.passive === 'mimic') {
        p.mimicCounter = (p.mimicCounter ?? 0) + 1;
        if (!p.mimicChar || p.mimicCounter % 2 === 1) rollMimic(p, log);
        else if (log && p.mimicChar) {
            log.push(`🎭 模仿者延续上一次的模仿：「${CHAR_BY_ID.get(p.mimicChar).name}」`);
        }
    }
    room.wheel = null;
    room.hiddenFor = null;

    // 格挡：自己回合开始时减半（向下取整）
    if (p.shield > 0) {
        const before = p.shield;
        p.shield = Math.floor(p.shield / 2);
        log.push(`🛡 ${p.name} 的格挡在回合开始时减半（${before} → ${p.shield}）`);
    }

    if (getStatus(p, 'noDraw')) {
        log.push(`🚫 ${p.name} 处于「闭关」，本回合无法抽牌`);
    } else {
        let n = DRAW_PER_TURN;
        if (has(p, 'uniform') && p.turnsPlayed % 2 === 0) n += 1;
        if (getStatus(p, 'fog')) {
            n = Math.max(0, n - 1);
            log.push(`🌫 迷雾干扰：${p.name} 本回合抽牌数 -1（抽 ${n} 张）`);
        }
        drawCard(room, p, log, n);
        if (has(p, 'uniform') && p.turnsPlayed % 2 === 0) {
            log.push(`⛏ ${p.name} 的考古直觉：额外抽 1 张，出牌数 +1`);
        }
        // 回合初抽牌可能触发爆牌致死或炼金爆牌击杀最后一名敌人，立即结算，避免死人幽灵回合
        if (checkEnd(room, log) || room.phase === 'awaken') return;
        if (!p.alive) {
            if (afterTurn(room, log)) beginTurn(room, log);
            return;
        }
    }

    // 大牌：优先级 世界逆位 > 小丑预知 > 月亮逆位预知 > 正常抽牌
    let id = null;
    if (p.forceNextMajor != null) {
        id = p.forceNextMajor;
        p.forceNextMajor = null;
        p.peekId = null;
        log.push('🎴 世界逆位生效：这张大牌被固定为「愚者」');
    }
    if (id == null && typeof p.peekId === 'number') {
        id = p.peekId;
        p.peekId = null;
    }
    if (id == null && room.peekQueue?.length) {
        id = room.peekQueue.shift();
        if (room.peekQueue.length === 0) room.peekQueue = null;
    }
    const holyPity = room.mode === 'pve' ? 4 : 3;
    if (id == null && p.passive === 'holyFate' && p.turnsPlayed % holyPity === 0) {
        // 圣胎：PvP 每 3 个 / PvE 每 4 个自己的回合，必现一张还没出现过的宿命牌（正逆位都算出现过）
        const used = p.holyUses ?? {};
        const pool = HOLY_FATE.cards.filter((x) => !used[`${x}:up`] && !used[`${x}:rev`]);
        if (pool.length) {
            id = pick(pool);
            if (Array.isArray(room.majorBag)) {
                const at = room.majorBag.indexOf(id);
                if (at >= 0) room.majorBag.splice(at, 1);
            }
            log.push(`😇 圣胎的宿命：本回合必现「${MAJOR_BY_ID.get(id).name}」`);
        }
    }
    if (id == null) id = drawMajorId(room);
    room.major = { id, side: null, awakened: majorView(room, id)?.awakened ?? false };
    // 小丑：预先把下一张抽出来（牌堆模式下即从牌堆拿走，下一回合必定抽到）
    if (has(p, 'peek')) p.peekId = drawMajorId(room);
    if (has(p, 'blind')) room.hiddenFor = p.openid;
    // 魔术师逆位留下的「迷雾」：这一回合同样看不清牌面
    if (getStatus(p, 'fog')) {
        room.hiddenFor = p.openid;
        log.push('🌫 迷雾笼罩：这回合的大牌你看不清');
    }
    room.phase = 'major';
    pendingImage = room.hiddenFor === p.openid ? null : room.major.id;
}
function endTurn(room, log) {
    const p = current(room);
    // 已经倒下的玩家（自杀类卡牌）不再结算回合末效果，直接推进
    if (!p.alive) {
        if (!afterTurn(room, log)) return;
        beginTurn(room, log);
        return;
    }
    // 活尸：回合结束回复 1 点
    if (has(p, 'revive') && p.alive) heal(room, p, 1, log);
    // 天使：回合结束回复 10% 已损生命
    if (p.charId === 'angel' && p.alive) {
        const lost = p.maxHp - p.hp;
        if (lost > 0) {
            log.push(`😇 ${p.name} 的圣光：回复已损生命的 10%`);
            heal(room, p, Math.floor(lost * 0.1), log);
        }
    }
    // 堕落天使的「堕落之力」已改成 CD2 主动技能（见 skill 分支），回合结束不再自动触发
    // 赌徒：未使用的翻倍效果作废
    p.doubleAttack = false;
    // 星币衰减：每连续 2 个自己的回合未打出星币，加成伤害 -1（不低于初始值 1 点）
    if (p.coinPlayedThisTurn) {
        p.coinPlayedThisTurn = false;
        p.coinIdleTurns = 0;
    } else if ((p.coinBonus ?? 0) > 0) {
        p.coinIdleTurns = (p.coinIdleTurns ?? 0) + 1;
        if (p.coinIdleTurns % 2 === 0) {
            p.coinBonus = Math.max(0, p.coinBonus - 1);
            log.push(`🪙 ${p.name} 连续 ${p.coinIdleTurns} 回合未打出星币，星币加成 -1（当前单张基础 ${1 + p.coinBonus} 点）`);
        }
    }
    // 猛兽技能冷却
    if (p.beast?.skillCd > 0) p.beast.skillCd -= 1;
    const despair = p.hand.despair ?? 0;
    if (despair > 0 && p.shield > 0) {
        const cut = Math.min(despair, p.shield);
        p.shield -= cut;
        log.push(`🖤 ${p.name} 手中的 ${despair} 张「绝望」使格挡 -${cut}`);
    }
    if ((p.hand.guard ?? 0) > 0 && p.hp > 1) {
        p.hp -= 1;
        log.push(`😈 ${p.name} 的「恶魔护体」消耗 1 点生命`);
    }
    if (p.passive === 'doom6') {
        p.devilTurns = (p.devilTurns ?? 0) + 1;
        if (p.devilTurns >= 6) { p.hp = 0; p.alive = false; log.push(`⏳ ${p.name} 的契约到期，魂飞魄散`); }
    }
    tickStatuses(p, log);
    cleanupStatuses(p);
    // 孤高：回合结束失去一层
    const sol = getStatus(p, 'solitude');
    if (sol) {
        sol.stacks -= 1;
        if (sol.stacks <= 0) cleanupStatuses(p);
        else log.push(`🏔 ${p.name} 的「孤高」降为 ${sol.stacks} 层`);
    }
    if (p.skillCd > 0) p.skillCd -= 1;
    if (!afterTurn(room, log)) return;
    beginTurn(room, log);
}
function doAttack(room, log) {
    const a = current(room);
    if (!a.alive) {
        room.turn.addDmg = 0;
        room.turn.extraMiracle = 0;
        return;
    }
    const d = foeOf(room, a);
    const beast = beastOf(a);
    // PvE：这一阶段已经没有敌人了（最后一击来自别的效果），不再挥空
    if (!d || !d.alive) {
        log.push('（没有可攻击的目标）');
        room.turn.addDmg = 0;
        room.turn.extraMiracle = 0;
        a.atkBonusThisTurn = 0;
        return;
    }
    const sol = getStatus(a, 'solitude');
    const comp = getStatus(a, 'compound');
    const asc = getStatus(a, 'ascetic');
    const bonus = (sol?.stacks ?? 0) + (comp?.stacks ?? 0) + (asc?.stacks ?? 0);
    const atkBase = beast ? beast.atk : fallenAtk(a);
    let base = atkBase + room.turn.addDmg + (a.atkBonusThisTurn ?? 0) + bonus;
    // 赌徒硬币正面：本回合造成的所有伤害翻倍（由 dealDamage 统一结算，回合末失效）
    if (a.doubleAttack) {
        log.push('🪙 硬币正面：本回合造成的所有伤害翻倍');
    }
    log.push(`⚔️ ${a.name}${beast ? '（猛兽）' : ''} 自动攻击（攻击力 ${atkBase} + 加伤 ${room.turn.addDmg + (a.atkBonusThisTurn ?? 0)}${bonus ? ` + 状态 ${bonus}` : ''} − ${d.name} 格挡 ${d.shield} 防御 ${beastOf(d)?.def ?? d.def}）`);
    dealDamage(room, a, d, base, 'physical', log);
    // 恋人（PvE / 觉醒）：下一次攻击附带真实伤害
    const lv = getStatus(a, 'loversNext');
    if (lv) {
        a.statuses = a.statuses.filter((s) => s.key !== 'loversNext');
        const lost = lv.mode === 'max' ? d.maxHp : Math.max(0, d.maxHp - d.hp);
        let extra = Math.max(1, Math.floor(lost * (lv.ratio ?? 0.1)));
        if (lv.cap > 0) extra = Math.min(lv.cap, extra);
        log.push(`💞 恋人的誓约：追加 ${extra} 点真实伤害（按${lv.mode === 'max' ? '最大生命' : '已损生命'}计算${lv.cap ? `，上限 ${lv.cap}` : ''}）`);
        dealDamage(room, a, d, extra, 'miracle', log, { ignoreShield: true, ignoreDef: true, noDouble: !!lv.cap });
    }
    if (room.turn.extraMiracle > 0) {
        log.push(`✦ 正义圣剑追加 ${room.turn.extraMiracle} 点奇迹伤害`);
        dealDamage(room, a, d, room.turn.extraMiracle, 'miracle', log);
    }
    room.turn.addDmg = 0;
    room.turn.extraMiracle = 0;
    a.atkBonusThisTurn = 0;
}

/* ---------------- 效果执行 ---------------- */
function resolveOps(room, actor, ops, log, depth = 0) {
    const foe = foeOf(room, actor);
    /**
     * 智能点名：最低血 / 最低防 / 手牌最多（怪物用来点杀或拆关键角色）。
     * 只在敌人集合里选，没人活着时回落到默认目标。
     */
    const enemyBy = (key) => {
        const list = enemiesOf(room, actor).filter((x) => x.alive);
        if (!list.length) return [foe ?? actor];
        // 驯兽师猛兽存活时，血量与防御按猛兽计算（避免本体 10 血 / 0 防无限吸走怪物点名）
        const val = (x) => (key === 'lowestHp' ? (beastOf(x)?.hp ?? x.hp)
            : key === 'lowestDef' ? (beastOf(x)?.def ?? x.def ?? 0)
                : -handTotal(x));
        return [list.slice().sort((a, b) => val(a) - val(b))[0]];
    };
    /** 目标集合：self / allies / enemy（单体）/ all（所有敌人）/ random / 智能点名 */
    const targetsOf = (op) => {
        switch (op.target) {
            case 'self': return [actor];
            case 'allies': return alliesOf(room, actor);
            case 'all': return enemiesOf(room, actor);
            case 'random': return [randomEnemy(room, actor)];
            case 'lowestHp':
            case 'lowestDef':
            case 'mostHand': return enemyBy(op.target);
            default: return [foe ?? actor];
        }
    };
    /** 增益/治疗类：没写 target 时默认作用于自己 */
    const ownTargetsOf = (op) => {
        switch (op.target) {
            case 'enemy': return [foe ?? actor];
            case 'all': return enemiesOf(room, actor);
            case 'allies': return alliesOf(room, actor);
            case 'random': return [randomEnemy(room, actor)];
            case 'lowestHp':
            case 'lowestDef':
            case 'mostHand': return enemyBy(op.target);
            default: return [actor];
        }
    };
    // 状态类：PvE 玩家打「敌人」时自动覆盖全部敌人（虚弱/脆弱/晕眩一次给所有怪）
    const statusTargetsOf = (op) => (op.target === 'enemy' && room.mode === 'pve' && !isFoe(actor)
        ? enemiesOf(room, actor) : ownTargetsOf(op));
    for (const op of ops ?? []) {
        switch (op.t) {
            case 'loseHp': {
                // 直接生命流失：无视格挡、防御、减伤与自身增伤，但仍可触发恶魔护体与苦修
                const n = op.n ?? 0;
                if (n <= 0 || !actor.alive) break;
                if (actor.hp - n <= 0 && !beastOf(actor) && (actor.hand.guard ?? 0) > 0) {
                    takeCard(actor, 'guard', 1);
                    actor.hp = Math.min(actor.maxHp, 5);
                    log.push(`🛡 ${actor.name} 消耗「恶魔护体」，抵消致命流失，回到 5 点生命`);
                    break;
                }
                actor.hp -= n;
                log.push(`🩸 ${actor.name} 直接流失 ${n} 点生命（${Math.max(0, actor.hp)}/${actor.maxHp}）`);
                if (actor.hp > 0 && has(actor, 'ascetic')) {
                    const asc = getStatus(actor, 'ascetic');
                    if (!asc || asc.stacks < 5) addStatus(room, actor, 'ascetic', { stacks: 1 }, log);
                }
                if (actor.hp <= 0) fall(room, actor, log);
                break;
            }
            case 'damage': {
                const dmgAmt = isFoe(actor) ? foeScaledDamage(actor, op) : op.n;
                for (const t of targetsOf(op)) {
                    if (!t || !t.alive) continue;
                    dealDamage(room, actor, t, dmgAmt, op.kind === 'physical' ? 'physical' : 'miracle', log, op);
                }
                break;
            }
            case 'powerStrike': {
                // 战车正位 / 力量 的联动：身上有「力量」才额外打 5 点物理伤害
                if (getStatus(actor, 'strength') || getStatus(actor, 'strAwaken')) {
                    log.push(`⚔️ 「力量」共鸣：额外对 ${foe.name} 造成 ${op.n} 点物理伤害`);
                    dealDamage(room, actor, foe, op.n, 'physical', log);
                }
                break;
            }
            case 'removeShield': {
                for (const t of targetsOf(op)) {
                    if (!t || !t.alive) continue;
                    if (t.shield > 0) log.push(`✦ ${t.name} 的 ${t.shield} 点格挡被移除`);
                    t.shield = 0;
                }
                break;
            }
            case 'heal': {
                const healAmt = isFoe(actor) ? foeScaledSupport(actor, op.n, room.players.length) : op.n;
                for (const t of ownTargetsOf(op)) if (t?.alive) heal(room, t, healAmt, log);
                break;
            }
            case 'shield': {
                const shieldAmt = isFoe(actor) ? foeScaledSupport(actor, op.n, room.players.length) : op.n;
                for (const t of ownTargetsOf(op)) if (t?.alive) addShield(room, t, shieldAmt, log);
                break;
            }
            case 'gain': {
                for (const t of ownTargetsOf(op)) {
                    if (!t?.alive) continue;
                    const got = addCard(room, t, op.card, op.n, log);
                    log.push(`${t.name} 获得 ${got} 张${cardName(op.card)}`);
                }
                break;
            }
            case 'gainRandom': {
                for (const t of ownTargetsOf(op)) {
                    if (!t?.alive) continue;
                    for (let i = 0; i < op.n; i++) {
                        const c = pick(BASIC_SUITS);
                        addCard(room, t, c, 1, log);
                        log.push(`${t.name} 获得 1 张${cardName(c)}`);
                    }
                }
                break;
            }
            case 'gainIntuition': {
                for (let i = 0; i < op.n; i++) {
                    const c = INTUITION_MAP[pick(BASIC_SUITS)];
                    addCard(room, actor, c, 1, log);
                    log.push(`${actor.name} 获得 1 张${cardName(c)}`);
                }
                break;
            }
            case 'draw': {
                for (const t of ownTargetsOf(op)) if (t?.alive) drawCard(room, t, log, op.n);
                break;
            }
            case 'randomPlay': {
                for (let i = 0; i < op.n; i++) {
                    const pool = playableHand(actor);
                    if (!pool.length) break;
                    playCard(room, actor, pick(pool), log);
                }
                break;
            }
            case 'discardAll': {
                const total = handTotal(actor);
                actor.hand = {};
                if (total > 0) {
                    actor.atkBonusThisTurn = (actor.atkBonusThisTurn ?? 0) + total * op.atkPerCard;
                    log.push(`${actor.name} 丢弃 ${total} 张手牌，本回合攻击力 +${total * op.atkPerCard}`);
                }
                break;
            }
            case 'steal': {
                let got = 0;
                for (let i = 0; i < op.n; i++) {
                    const list = handList(foe);
                    if (!list.length) break;
                    const c = pick(list);
                    if (takeCard(foe, c, 1)) { addCard(room, actor, c, 1, log); got++; }
                }
                if (got) log.push(`${actor.name} 夺取了 ${foe.name} ${got} 张手牌`);
                break;
            }
            case 'destroy': {
                for (const t of targetsOf(op)) {
                    if (!t?.alive) continue;
                    let n = 0;
                    for (let i = 0; i < op.n; i++) {
                        // 「浸水的货单」这类废牌只占位置，不会被破坏手牌拆掉
                        const list = handList(t).filter((id) => !CARDS[id]?.junk);
                        if (!list.length) break;
                        takeCard(t, pick(list), 1);
                        n++;
                    }
                    const junk = handList(t).filter((id) => CARDS[id]?.junk).length;
                    log.push(n
                        ? `💥 ${actor.name} 破坏了 ${t.name} ${n} 张手牌${junk ? `（${junk} 张废牌拆不掉）` : ''}`
                        : `${t.name} 没有可破坏的手牌${junk ? `（只剩 ${junk} 张废牌）` : ''}`);
                }
                break;
            }
            case 'convertAll': {
                const t = op.target === 'enemy' ? foe : actor;
                const total = handTotal(t);
                t.hand = {};
                if (total > 0) addCard(room, t, op.to, total, log);
                log.push(`${t.name} 的 ${total} 张手牌全部变成「${cardName(op.to)}」`);
                break;
            }
            case 'convertChoose': {
                const max = op.max ?? 6;
                if (handTotal(actor) <= 0) {
                    log.push(`${actor.name} 手上没有可以转化的牌`);
                    break;
                }
                if (room.pick?.kind === 'convert' && room.pick.ownerKey === actor.openid && room.pick.cfg?.to === op.to) {
                    room.pick.cfg.max = (room.pick.cfg.max ?? max) + max;
                } else {
                    room.pick = { kind: 'convert', ownerKey: actor.openid, sel: {}, cfg: { to: op.to, max } };
                }
                room.phase = 'discard';
                log.push(`✨ 请选择至多 ${room.pick.cfg.max} 张手牌转化为「${cardName(op.to)}」`);
                break;
            }
            case 'convertRandom': {
                const t = op.target === 'enemy' ? foe : actor;
                let n = 0;
                for (let i = 0; i < op.n; i++) {
                    const list = handList(t);
                    if (!list.length) break;
                    takeCard(t, pick(list), 1);
                    addCard(room, t, op.to, 1, log);
                    n++;
                }
                log.push(`${t.name} 的 ${n} 张手牌变成「${cardName(op.to)}」`);
                break;
            }
            case 'convertSwords': {
                const n = actor.hand.sword ?? 0;
                if (n > 0) { delete actor.hand.sword; addCard(room, actor, op.to, n, log); }
                log.push(`${actor.name} 的 ${n} 张宝剑转化为「${cardName(op.to)}」`);
                break;
            }
            case 'status': {
                for (const t of statusTargetsOf(op)) {
                    if (!t?.alive) continue;
                    addStatus(room, t, op.s, { stacks: op.stacks ?? 1, turns: op.turns ?? 0 }, log);
                }
                break;
            }
            case 'playBonus': room.turn.playBonus += op.n; log.push(`本回合出牌数 +${op.n}`); break;
            case 'immuneNext': addStatus(room, actor, 'immune', {}, log); log.push(`${actor.name} 获得「护壁」：免疫下一次受到的攻击`); break;
            case 'extraTurn': room.turn.extraTurnAfter = true; log.push(`${actor.name} 本回合结束后获得额外回合`); break;
            case 'wheel': {
                if (depth > 0) { log.push('（命运之轮不会连锁触发）'); break; }
                // 盲人的双触发会把这个 op 跑两次：只翻一次，第二次靠 picks 计数补选
                if (room.phase === 'choice' && room.wheel) break;
                const ids = rollWheelIds(room);
                const blind = has(actor, 'blind');
                room.wheel = { side: op.side, ids, ownerKey: actor.openid, blind, picks: 0 };
                room.phase = 'choice';
                if (blind) {
                    log.push(`🎡 ${actor.name} 在迷雾中转动命运之轮（看不清翻出的牌，且要选两次）`);
                } else {
                    log.push(`🎡 命运之轮翻开：${ids.map((i, k) => `${k + 1}.${MAJOR_BY_ID.get(i).name}`).join('  ')}`);
                }
                break;
            }
            case 'execute': {
                const th = getStatus(foe, 'guilty') ? op.guilty : op.base;
                const beast = beastOf(foe);
                if (beast) {
                    // 驯兽师：审判优先作用在猛兽身上
                    if (beast.hp < th) {
                        beast.hp = 0;
                        beast.alive = false;
                        log.push(`⚖️ 审判降临，猛兽替 ${foe.name} 挡下了死亡（血量低于 ${th}）`);
                    } else {
                        log.push(`审判无效，猛兽血量未低于 ${th}`);
                    }
                } else if (has(foe, 'revive')) {
                    // 活尸：免疫审判
                    log.push(`⚖️ 审判降临，但${foe.name}早已是尸体，审判对它无效`);
                } else if (foe.hp < th) {
                    foe.hp = 0;
                    foe.alive = false;
                    log.push(`⚖️ 审判降临，${foe.name} 直接死亡（血量低于 ${th}）`);
                } else {
                    log.push(`审判无效，${foe.name} 血量未低于 ${th}`);
                }
                break;
            }
            case 'purge': {
                for (const t of targetsOf(op)) if (t?.alive) purgeStatuses(t, op.kind, log, op);
                break;
            }
            case 'playAll': {
                if (handTotal(actor) >= HAND_LIMIT) {
                    const list = playableHand(actor);
                    for (const c of list) playCard(room, actor, c, log);
                    log.push(`${actor.name} 手牌已满，全部打出 ${list.length} 张`);
                }
                break;
            }
            case 'hideEnemy': {
                addStatus(room, foe, 'fog', { turns: 1 }, log);
                if (getStatus(foe, 'fog')) log.push(`🌫 ${foe.name} 的视野被魔术师遮蔽：下回合看不到大牌且抽牌数 -1`);
                break;
            }
            case 'devilDeal': {
                actor.devilDeals = (actor.devilDeals ?? 0) + 1;
                log.push(`😈 ${actor.name} 进入「恶魔交易」，可用 /tarot deal 兑换特殊卡牌`);
                break;
            }
            case 'debuffShield': addStatus(room, actor, 'debuffShield', { stacks: 1 }, log); break;
            case 'peekTwo': {
                // 预抽两张并"预留"，之后两次抽牌会真的抽到它们
                room.peekQueue = [drawMajorId(room), drawMajorId(room)];
                log.push(`🔮 接下来两张牌是：${room.peekQueue.map((i) => MAJOR_BY_ID.get(i).name).join('、')}`);
                break;
            }
            case 'handBuff': addStatus(room, actor, 'handUp', { stacks: op.n, turns: 1 }, log); log.push(`✨ 本回合所有手牌数值 +${op.n}`); break;
            case 'trueDamage': addStatus(room, actor, 'trueDmg', { turns: 1 }, log); log.push('☠️ 本回合所有伤害变为真实伤害（无视格挡与防御）'); break;
            case 'skipPhase': {
                room.turn.skipPhase = true;
                addStatus(room, actor, 'stall', { turns: 1 }, log);
                addStatus(room, actor, 'doubleUp', {}, log);
                log.push('🙃 倒吊人：跳过出牌与攻击阶段，下回合出牌数与格挡翻倍');
                break;
            }
            case 'handDiff': {
                const diff = handTotal(foe) - handTotal(actor);
                if (diff > 0) {
                    log.push(`👑 ${foe.name} 手牌比 ${actor.name} 多 ${diff} 张`);
                    dealDamage(room, actor, foe, diff * op.per, 'miracle', log);
                } else log.push(`👑 ${foe.name} 的手牌不比 ${actor.name} 多，皇后逆位无效`);
                break;
            }
            case 'loseHpDamage': {
                const lost = Math.max(0, actor.maxHp - actor.hp);
                const dmg = Math.floor(lost * op.ratio);
                log.push(`⚖️ ${actor.name} 已损失 ${lost} 点生命，造成 ${dmg} 点奇迹伤害`);
                if (dmg > 0) dealDamage(room, actor, foe, dmg, 'miracle', log);
                break;
            }
            case 'coinShield': {
                // 审判逆位：把手里的星币全部换成格挡
                const coins = actor.hand.coin ?? 0;
                if (coins <= 0) { log.push(`🪙 ${actor.name} 手上没有星币`); break; }
                takeCard(actor, 'coin', coins);
                log.push(`🪙 ${actor.name} 消耗了 ${coins} 张星币`);
                addShield(room, actor, coins * op.per, log);
                break;
            }
            case 'discardHalf': {
                for (const t of alivePlayers(room)) {
                    const list = handList(t);
                    const n = Math.floor(list.length / 2);
                    let dropped = 0;
                    for (let i = 0; i < n; i++) {
                        const pool = handList(t);
                        if (!pool.length) break;
                        if (takeCard(t, pick(pool), 1)) dropped++;
                    }
                    log.push(`🗑 ${t.name} 丢弃了 ${dropped} 张手牌`);
                    if (dropped > 0) dealDamage(room, actor, t, dropped * op.dmgPer, 'miracle', log);
                }
                break;
            }
            case 'forceFool': {
                const total = handTotal(actor);
                actor.hand = {};
                log.push(`🃏 ${actor.name} 丢弃全部 ${total} 张手牌`);
                if (op.drawDiscarded && total > 0) drawCard(room, actor, log, total);
                actor.forceNextMajor = 0;
                log.push('🎴 你的下一张大牌将变为「愚者」');
                break;
            }
            case 'convertCups': {
                const cups = actor.hand.cup ?? 0;
                if (cups <= 0) { log.push(`${actor.name} 手上没有圣杯`); break; }
                const cap = Math.min(cups, op.max ?? 99);
                actor.cupConvert = { max: cap };
                log.push(`🧪 ${actor.name} 可以把最多 ${cap} 张圣杯炼成「化合物」，用 /tarot pour <数量>`);
                break;
            }

            /* ===== PvE / 觉醒 专用 ===== */
            case 'anyMinor': {
                addStatus(room, actor, 'anyMinor', { turns: 1 }, log);
                log.push('🎩 本回合所有小牌都可以当成任意小牌使用（出牌时选一种）');
                break;
            }
            case 'emptyHandDamage': {
                const slots = Math.max(0, HAND_LIMIT - handTotal(actor));
                const dmg = Math.floor(slots / (op.perSlots ?? 1)) * op.per;
                log.push(`👑 ${actor.name} 有 ${slots} 个手牌空位，造成 ${dmg} 点奇迹伤害`);
                if (dmg > 0) for (const t of enemiesOf(room, actor)) if (t.alive) dealDamage(room, actor, t, dmg, 'miracle', log);
                break;
            }
            case 'loversNext': {
                addStatus(room, actor, 'loversNext', { turns: 1 }, log);
                const s = getStatus(actor, 'loversNext');
                if (s) { s.ratio = op.ratio ?? 0.1; s.mode = op.mode ?? 'lost'; s.cap = op.cap ?? 0; }
                log.push(`💞 下一次攻击附带${op.mode === 'max' ? '敌人最大' : '敌人已损失'}生命值 ${Math.round((op.ratio ?? 0.1) * 100)}% 的真实伤害${op.cap ? `（上限 ${op.cap} 点）` : ''}`);
                break;
            }
            case 'gambleSides': {
                let foeHits = 0;
                let allyHits = 0;
                for (let i = 0; i < (op.times ?? 4); i++) {
                    if (Math.random() < 0.5) {
                        foeHits++;
                        log.push(`🎲 第 ${i + 1} 次判定：敌方 → 对敌人造成 ${op.foeN} 点奇迹伤害`);
                        for (const t of enemiesOf(room, actor)) if (t.alive) dealDamage(room, actor, t, op.foeN, 'miracle', log);
                    } else {
                        allyHits++;
                        log.push(`🎲 第 ${i + 1} 次判定：我方 → 对我方全体造成 ${op.allyN} 点奇迹伤害`);
                        for (const t of alliesOf(room, actor)) if (t.alive) dealDamage(room, actor, t, op.allyN, 'miracle', log);
                    }
                }
                log.push(`🎲 判定结束：敌方 ${foeHits} 次 / 我方 ${allyHits} 次`);
                break;
            }
            case 'discardHalfSelf': {
                const list = handList(actor);
                const n = Math.floor(list.length / 2);
                let dropped = 0;
                for (let i = 0; i < n; i++) {
                    const pool = handList(actor);
                    if (!pool.length) break;
                    if (takeCard(actor, pick(pool), 1)) dropped++;
                }
                log.push(`🗑 ${actor.name} 丢弃了 ${dropped} 张手牌`);
                if (dropped > 0) dealDamage(room, actor, foe, dropped * op.dmgPer, 'miracle', log);
                break;
            }
            case 'feelDespair': {
                const total = handTotal(actor);
                actor.hand = {};
                log.push(`🃏 ${actor.name} 丢弃全部 ${total} 张手牌`);
                addCard(room, actor, 'despairFeel', 1, log);
                log.push('🖤 获得 1 张「感受绝望」');
                break;
            }
            case 'corruptOne': {
                room.pick = { kind: 'corrupt', ownerKey: actor.openid };
                room.phase = 'discard';
                log.push(`🖤 ${actor.name} 要选择一张手牌变成「绝望」`);
                break;
            }
            case 'choosePurge': {
                const side = op.side === 'enemy' ? 'enemy' : 'ally';
                const list = side === 'enemy' ? foesOf(room).filter((f) => f.alive) : alliesOf(room, actor).filter((x) => x.alive);
                if (!list.length) { log.push('没有可以净化的目标'); break; }
                // 只有一名敌人时自动选中
                if (side === 'enemy' && list.length === 1) {
                    purgeStatuses(list[0], op.kind, log);
                    if (op.dmg > 0 && list[0].alive) dealDamage(room, actor, list[0], op.dmg, 'miracle', log);
                    break;
                }
                room.pick = {
                    kind: 'purge', ownerKey: actor.openid, side, purgeKind: op.kind,
                    heal: op.heal ?? 0, dmg: op.dmg ?? 0, cardId: 19,
                };
                room.phase = 'target';
                log.push(`🎯 ${actor.name} 选择要净化的${side === 'enemy' ? '敌人' : '玩家'}`);
                break;
            }
            case 'swordBuff': {
                for (const t of alliesOf(room, actor)) {
                    if (t.alive) addStatus(room, t, 'swordUp', { stacks: op.n ?? 1, turns: 1 }, log);
                }
                log.push(`⚔️ 所有玩家本回合宝剑数值 +${op.n ?? 1}`);
                break;
            }
            case 'justiceFirst': {
                room.pve = room.pve ?? {};
                room.pve.justiceFirst = true;
                for (const t of alliesOf(room, actor)) t.justiceFirstUsed = false;
                log.push('⚖️ 本场战斗：所有玩家每回合第一张「正义圣剑」使出牌数 +1');
                break;
            }
            case 'convertSwordsAll': {
                for (const t of alliesOf(room, actor)) {
                    if (!t.alive) continue;
                    const n = t.hand.sword ?? 0;
                    if (n > 0) { delete t.hand.sword; addCard(room, t, 'justice', n, log); }
                    log.push(`${t.name} 的 ${n} 张宝剑转化为「正义圣剑」`);
                }
                break;
            }
            case 'judgeDebuffs': {
                for (const t of enemiesOf(room, actor)) {
                    if (!t.alive) continue;
                    const n = (t.statuses ?? []).filter((s) => STATUS[s.key]?.kind === 'debuff').length;
                    if (n > 0) {
                        log.push(`⚖️ ${t.name} 身上有 ${n} 个负面状态，造成 ${n * op.per} 点奇迹伤害`);
                        dealDamage(room, actor, t, n * op.per, 'miracle', log);
                    } else log.push(`⚖️ ${t.name} 身上没有负面状态`);
                }
                break;
            }
            case 'teamPeek': {
                const team = alliesOf(room, actor);
                if (!Array.isArray(room.majorBag) || !room.majorBag.length) {
                    room.majorBag = shuffle(MAJORS.map((c) => c.id));
                }
                while (room.majorBag.length < team.length) {
                    room.majorBag = [...shuffle(MAJORS.map((c) => c.id)).slice(0, team.length), ...room.majorBag];
                }
                const rows = team.map((p, i) => `${p.name} → ${MAJOR_BY_ID.get(room.majorBag[room.majorBag.length - 1 - i]).name}`);
                // 预视只保留到下一轮结束（untilRound 之后在 beginTurn 里清掉）
                room.teamPeek = { rows, untilRound: room.round + 1 };
                log.push(`🔮 团队下一轮的抽牌：${rows.join('　')}`);
                break;
            }
            case 'discardChoose': {
                room.pick = {
                    kind: 'discard',
                    ownerKey: actor.openid,
                    cfg: { atkPer: op.atkPer ?? 0, shieldPer: op.shieldPer ?? 0, emptySlotDmg: op.emptySlotDmg ?? 0 },
                    sel: {},
                };
                room.phase = 'discard';
                log.push(`🗂 ${actor.name} 选择任意张手牌丢弃（选好后点「确认丢弃」）`);
                break;
            }
            case 'randomPlayAll': {
                for (const t of alliesOf(room, actor)) {
                    if (!t.alive) continue;
                    if (room.mode === 'pve' && !hasFoes(room)) break;
                    let played = 0;
                    for (let i = 0; i < op.n; i++) {
                        if (!t.alive || (room.mode === 'pve' && !hasFoes(room))) break;
                        const pool = playableHand(t);
                        if (!pool.length) break;
                        const prevAdd = room.turn.addDmg;
                        const prevMir = room.turn.extraMiracle;
                        playCard(room, t, pick(pool), log);
                        // 队友随机打出的宝剑/希望/正义不叠到当前行动者一人头上，改为由该队友直接打出对应伤害
                        if (t !== actor) {
                            const dAdd = room.turn.addDmg - prevAdd;
                            const dMir = room.turn.extraMiracle - prevMir;
                            room.turn.addDmg = prevAdd;
                            room.turn.extraMiracle = prevMir;
                            const targetFoe = foeOf(room, t);
                            if (dAdd > 0 && targetFoe?.alive) dealDamage(room, t, targetFoe, dAdd, 'physical', log);
                            if (dMir > 0 && targetFoe?.alive) dealDamage(room, t, targetFoe, dMir, 'miracle', log);
                        }
                        played++;
                    }
                    if (played) log.push(`🃏 ${t.name} 随机打出了 ${played} 张手牌`);
                }
                break;
            }
            case 'awakenWheel': {
                if (depth > 0) { log.push('（觉醒·命运之轮不会连锁触发）'); break; }
                if (room.phase === 'choice' && room.wheel) break;
                const ids = rollWheelIds(room, op.count ?? 6);
                const blind = has(actor, 'blind');
                room.wheel = { side: op.side, ids, ownerKey: actor.openid, blind, picks: 0, times: 2 };
                room.phase = 'choice';
                if (blind) {
                    log.push(`🎡✨ ${actor.name} 在迷雾中转动觉醒·命运之轮（看不清翻出的 ${ids.length} 张牌，选中者触发两次）`);
                } else {
                    log.push(`🎡✨ 觉醒·命运之轮翻开 ${ids.length} 张：${ids.map((i, k) => `${k + 1}.${MAJOR_BY_ID.get(i).name}`).join('  ')}（选中者效果触发两次）`);
                }
                break;
            }
            default: break;
        }
    }
}

/* ---------------- 渲染 ---------------- */
const btn = (text, show) => `<qqbot-cmd-input text="${text}" show="${show}"/>`;
const row = (arr) => arr.join('');
function stripTags(s) {
    return s
        .replace(/<qqbot-cmd-input[^>]*?show="([^"]*)"[^>]*?\/>/g, '[$1]')
        .replace(/<qqbot-cmd-input[^>]*?\/>/g, '')
        .replace(/\*\*/g, '');
}
const handText = (p) => {
    const parts = Object.entries(p.hand).filter(([, n]) => n > 0)
        .map(([id, n]) => `${CARDS[id]?.short ?? id}${n}`);
    return parts.length ? parts.join(' ') : '无牌';
};
const statusText = (p) => (p.statuses ?? []).filter((s) => STATUS[s.key]).length
    ? p.statuses.filter((s) => STATUS[s.key]).map((s) => `${STATUS[s.key].name}${s.stacks > 1 ? `×${s.stacks}` : ''}${s.turns > 0 ? `(${s.turns})` : ''}`).join(' ')
    : '';

/** 综合分：伤害 + 承伤×0.8 + 格挡×0.8 + 治疗×1.2（PvE 结算排行） */
const rankScore = (s) => Math.round(
    (s?.dealt ?? 0) * 1.0 + (s?.taken ?? 0) * 0.8 + (s?.blocked ?? 0) * 0.8 + (s?.healed ?? 0) * 1.2,
);
export function pveRanking(room) {
    return room.players.map((p) => {
        const s = p.stats ?? { dealt: 0, taken: 0, healed: 0, blocked: 0 };
        return {
            name: p.name,
            alive: !!p.alive,
            dealt: Math.round(s.dealt ?? 0),
            taken: Math.round(s.taken ?? 0),
            blocked: Math.round(s.blocked ?? 0),
            healed: Math.round(s.healed ?? 0),
            score: rankScore(s),
        };
    }).sort((a, b) => b.score - a.score || b.dealt - a.dealt);
}

function renderBoard(room, viewer) {
    const L = [];
    const cur = current(room);
    const pve = room.mode === 'pve';
    const map = pve ? PVE_MAP_BY_ID.get(room.pve?.mapId) ?? PVE_MAPS[0] : null;
    if (room.phase === 'ended') {
        if (pve) {
            L.push(room.pve?.won ? '🏆 **通关！** 港口的潮水退了下去' : '💀 **全员倒下** 港口把你们留了下来');
            const total = map?.stages.length ?? 3;
            L.push(`地图：${map?.name ?? '港口'} · 打到第 ${Math.min((room.pve?.stageIndex ?? 0) + 1, total)}/${total} 战`);
            L.push('**📊 结算排行**（综合 = 伤害 + 承伤×0.8 + 格挡×0.8 + 治疗×1.2）');
            pveRanking(room).forEach((r, i) => {
                L.push(`${i + 1}. **${r.name}**　伤害 ${r.dealt} · 承伤 ${r.taken} · 格挡 ${r.blocked} · 治疗 ${r.healed}　**综合 ${r.score}**`);
            });
            L.push(row([btn('/tarot create', '🃏 再来一局'), btn('/tarot pve', '🗺️ 再来一局 PvE')]));
            return L.join('\n');
        }
        L.push(room.winner ? `🏆 **${room.winner} 获胜**` : '🤝 无人存活');
        L.push(row([btn('/tarot create', '🃏 再来一局')]));
        return L.join('\n');
    }
    L.push(`**第 ${room.round} 回合${room.phase === 'waiting' ? ' · 等待开局' : ` · 轮到 ${cur.name}`}**`);
    if (pve) {
        const total = map?.stages.length ?? 3;
        const stage = Math.min((room.pve?.stageIndex ?? 0) + 1, total);
        const awakened = room.pve?.awakened ?? [];
        L.push(`🗺️ **${map?.name ?? '港口'} · 第 ${stage}/${total} 战**${awakened.length ? `　✨觉醒：${awakened.map((id) => MAJOR_BY_ID.get(id)?.name).join('、')}` : ''}`);
    }
    for (const p of room.players) {
        const mark = !p.alive ? '✖' : (cur === p && room.phase !== 'waiting' ? '▶' : '·');
        const ch = p.charId ? CHAR_BY_ID.get(p.charId).name : '';
        L.push(`${mark} **${p.name}**${ch ? ` ${ch}` : ''} ${p.hp}/${p.maxHp} 🛡${p.shield}`);
        L.push(`　${handText(p)}（${handTotal(p)}/${HAND_LIMIT}）${statusText(p) ? ` ｜ ${statusText(p)}` : ''}`);
        if (p.beast) {
            const b = p.beast;
            L.push(`　🐺 猛兽 ${b.alive ? `${b.hp}/${b.maxHp}` : '已倒下'}（${b.atk}/${b.def}）${b.full ? ' · 完全体' : ''}`);
        }
        if (p.passive === 'mimic' && p.mimicChar) {
            const mc = CHAR_BY_ID.get(p.mimicChar);
            const kinds = [mc?.passive ? '被动' : null, mc?.skill ? '技能' : null].filter(Boolean).join('+');
            L.push(`　🎭 模仿中：${mc?.name ?? p.mimicChar}${kinds ? `（${kinds}）` : ''}`);
        }
    }
    // 敌人
    const aliveFoes = (room.foes ?? []).filter((f) => f.alive);
    for (const f of room.foes ?? []) {
        const isTarget = f.alive && aliveFoes.indexOf(f) === clamp(room.pve?.target ?? 0, 0, Math.max(0, aliveFoes.length - 1));
        L.push(`${f.alive ? (isTarget ? '🎯' : '·') : '✖'} 👹 **${f.name}** ${f.alive ? `${f.hp}/${f.maxHp}` : '已倒下'} 🛡${f.shield} ⚔${f.atk}/防${f.def}${f.dmgReduce ? ` 减伤${f.dmgReduce}` : ''}${f.isBoss ? ' · Boss' : ''}`);
        if (f.alive) {
            const it = foeIntent(room, f);
            if (it) {
                L.push(`　👁 下一招：${it.stunned ? '被晕眩，跳过下回合' : `${it.name}${it.desc ? `（${it.desc}）` : ''}${it.extra ? '　＋ 追加行动' : ''}`}`);
            }
            L.push(`　${statusText(f) || '无状态'}`);
        }
    }
    if (pve && aliveFoes.length > 1) {
        L.push('🎯 集火目标：' + row(aliveFoes.map((f, i) => btn(`/tarot target ${i + 1}`, `${i + 1}.${f.name}`))));
    }
    if (!pve && ['major', 'minor', 'choice', 'discard', 'suit'].includes(room.phase) && alivePlayers(room).length > 2 && viewer?.alive) {
        const curTarget = foeOf(room, viewer);
        const others = room.players.map((p, i) => ({ p, seat: i + 1 })).filter(({ p }) => p.alive && p !== viewer);
        if (others.length > 1) {
            L.push(`🎯 你的目标（当前：${curTarget?.name ?? '顺时针'}）：` + row(others.map(({ p, seat }) => btn(`/tarot target ${seat}`, `${seat}.${p.name}`))));
        }
    }
    if (room.phase === 'waiting') {
        const need = pve ? 1 : 2;
        L.push(room.players.length < need ? `等其他人加入（${room.players.length}/${MAX_PLAYERS}）` : `${room.players.length} 人到齐，可以开始`);
        if (room.players.length < MAX_PLAYERS) L.push(row([btn('/tarot join', '➕ 加入')]));
        if (room.players.length >= need) L.push(row([btn('/tarot start', '🚀 开始')]));
    }
    if (room.phase === 'char') {
        const waiting = pickOrder(room).find((p) => !p.charId);
        L.push(waiting ? `轮到 **${waiting.name}** 选角色（后手优先）` : '等待选角色');
        L.push(row([btn('/tarot char', '📋 选择角色')]));
    }
    if (room.phase === 'awaken') {
        const options = room.pve?.options ?? [];
        L.push('🏅 **觉醒：选一张塔罗牌**（所有人选完按票数决定，平票随机）');
        for (let i = 0; i < options.length; i += 3) {
            L.push(row(options.slice(i, i + 3).map((id) => btn(`/tarot awk ${id}`, MAJOR_BY_ID.get(id).name))));
        }
        const alive = alivePlayers(room);
        const picked = alive.filter((p) => room.pve?.picks?.[p.openid] != null);
        L.push(`已选择 ${picked.length}/${alive.length} 人`);
        const waiting = alive.filter((p) => room.pve?.picks?.[p.openid] == null).map((p) => p.name);
        if (waiting.length) L.push(`等待：${waiting.join('、')}`);
    }
    if (room.phase === 'major' && room.major) {
        const c = majorView(room, room.major.id);
        const hidden = room.hiddenFor === cur.openid;
        if (hidden) {
            L.push('🃏 **？？？**');
            L.push('诡谲的命运遮蔽了你的视线，让你无法看清这张牌。');
            if (has(cur, 'blind')) {
                L.push(`👁 盲人的直觉：【${blindHintOf(room.major.id)}】`);
            }
        } else {
            L.push(`🃏 **${c.name}**${c.awakened ? ' ✨觉醒' : ''}`);
            L.push(`正位：${c.upText}`);
            L.push(`逆位：${c.revText}`);
        }
        const bs = [btn('/tarot a', '▶ 正位'), btn('/tarot r', '◀ 逆位')];
        if (CHAR_BY_ID.get(cur.charId)?.skill) bs.push(btn('/tarot skill', '✨ 技能'));
        L.push(row(bs));
        // 牌面里提到的特殊卡牌 / 状态 → 给可点击的词条按钮
        if (!hidden) {
            const text = `${c.upText}${c.revText}`;
            const refs = [
                ...Object.keys(CARDS).filter((k) => CARDS[k].kind === 'token' && text.includes(CARDS[k].name)),
                ...Object.keys(STATUS).filter((k) => text.includes(STATUS[k].name)),
            ];
            if (refs.length) L.push(row(refs.map((k) => btn(`/tarot card ${k}`, (CARDS[k] ?? STATUS[k]).name))));
        }
        if (!hidden && has(cur, 'peek') && typeof cur.peekId === 'number') {
            L.push(`🔮 你下一张会抽上来的塔罗牌是：**${MAJOR_BY_ID.get(cur.peekId).name}**`);
        }
        if (!hidden && room.teamPeek?.rows) L.push(`🔮 团队预视：${room.teamPeek.rows.join('　')}`);
    }
    if (room.phase === 'choice' && room.wheel) {
        const times = room.wheel.times ?? 2;
        const remain = times - (room.wheel.picks ?? 0);
        const iAmBlindOwner = room.wheel.blind && room.wheel.ownerKey === viewer?.openid;
        L.push(room.wheel.times ? '🎡✨ **觉醒·命运之轮**' : '🎡 **命运之轮**');
        if (iAmBlindOwner) {
            // 只有盲人自己看不到翻出的牌，其他人正常看；但盲人能感知每张牌的大致类型标签
            L.push('🌫 迷雾遮蔽：你看不清翻出的是哪几张，只能凭直觉选');
            L.push(`👁 直觉感知：${room.wheel.ids.map((id, k) => `${k + 1}.${blindHintOf(id)}`).join('　')}`);
            L.push(`还要再选 ${remain} 次`);
        } else {
            L.push(room.wheel.ids.map((i, k) => `${k + 1}. ${MAJOR_BY_ID.get(i).name}`).join('　'));
            if (room.wheel.blind) L.push(`🕶 盲人看不到这三张，他还要再选 ${remain} 次`);
            if (room.wheel.times) L.push(`选中者效果触发 ${room.wheel.times} 次`);
        }
        L.push(`触发${room.wheel.side === 'up' ? '正位' : '逆位'}效果，选一张`);
        L.push(row(room.wheel.ids.map((i, k) => btn(`/tarot pick ${k + 1}`, `选 ${k + 1}`))));
    }
    if (room.phase === 'target' && room.pick) {
        const isMine = room.pick.ownerKey === viewer?.openid;
        const purge = room.pick.kind === 'purge';
        const give = room.pick.as ?? room.pick.cardId;
        const effect = purge
            ? (room.pick.purgeKind === 'buff' ? '清除这名敌人的所有增益' : '清除这名玩家的所有负面')
            : give === 'wand' ? '给目标 3 点格挡' : give === 'cup' ? '给目标回复 2 点生命' : '指定这张牌的使用对象';
        L.push(`🎯 **${purge ? (room.pick.side === 'enemy' ? '选择要净化的敌人' : '选择要净化的玩家') : '给谁用？'}**（${purge ? '太阳' : `${CARDS[room.pick.cardId]?.name ?? ''}${room.pick.as ? ` · 视为${CARDS[room.pick.as].name}` : ''}`} · ${effect}）`);
        if (isMine) {
            if (purge && room.pick.side === 'enemy') {
                L.push(row(foesOf(room).map((f, i) => btn(`/tarot t ${i + 1}`, f.name))));
            } else {
                L.push(row(alivePlayers(room).map((p) => btn(`/tarot t ${room.players.indexOf(p) + 1}`, p.name))));
            }
            L.push(row([btn('/tarot t cancel', '✖ 取消')]));
        } else L.push('等待对方选择目标…');
    }
    if (room.phase === 'suit' && room.pick) {
        const isMine = room.pick.ownerKey === viewer?.openid;
        L.push(`🎩 **魔术师·逆位：这张「${CARDS[room.pick.cardId]?.name ?? ''}」当什么用？**`);
        if (isMine) {
            L.push(row(BASIC_SUITS.map((s) => btn(`/tarot as ${s}`, CARDS[s].name))));
            L.push(row([btn('/tarot as cancel', '✖ 取消')]));
        } else L.push('等待对方选择…');
    }
    if (room.phase === 'discard' && room.pick) {
        const isMine = room.pick.ownerKey === viewer?.openid;
        const corrupt = room.pick.kind === 'corrupt';
        const convert = room.pick.kind === 'convert';
        const convMax = room.pick.cfg?.max ?? 6;
        const convName = cardName(room.pick.cfg?.to ?? 'hope');
        L.push(corrupt
            ? '🖤 **选择一张手牌变成「绝望」**'
            : convert
                ? `✨ **选择至多 ${convMax} 张手牌转化为「${convName}」**（再次点击可继续加）`
                : '🗂 **选择任意张手牌丢弃**（再次点击可继续加；也可以一张都不丢）');
        if (isMine) {
            const sel = room.pick.sel ?? {};
            const selTotal = Object.values(sel).reduce((a, b) => a + b, 0);
            const ids = Object.keys(cur.hand).filter((id) => (cur.hand[id] ?? 0) > 0);
            if (!convert || selTotal < convMax) {
                L.push(row(ids.map((id) => btn(`/tarot sel ${id}`, `${CARDS[id].name}×${cur.hand[id]}`))));
            }
            if (corrupt) {
                L.push(row([btn('/tarot sel cancel', '✖ 取消')]));
            } else {
                const selText = Object.entries(sel).map(([id, n]) => `${CARDS[id].name}×${n}`).join('、') || '还没选';
                L.push(`已选：${selText}${convert ? `（${selTotal}/${convMax}）` : ''}`);
                L.push(row([btn('/tarot sel undo', '↩ 重置'), btn('/tarot sel done', convert ? '✅ 确认转化' : '✅ 确认丢弃')]));
            }
        } else L.push('等待对方选择…');
    }
    if (room.phase === 'minor') {
        L.push(`**出牌阶段** ${cur.playedThisTurn}/${playLimit(room, cur)}`);
        const ids = Object.keys(cur.hand).filter((id) => (cur.hand[id] ?? 0) > 0 && playable(id));
        for (let i = 0; i < ids.length; i += 3) {
            L.push(row(ids.slice(i, i + 3).map((id) => btn(`/tarot p ${id}`, `${CARDS[id].name}×${cur.hand[id]}`))));
        }
        const r2 = [];
        const ch = CHAR_BY_ID.get(cur.charId);
        // 模仿者按本回合模仿到的技能出按钮
        const effSkill = cur.passive === 'mimic'
            ? (cur.mimicChar ? CHAR_BY_ID.get(cur.mimicChar)?.skill : null)
            : ch?.skill;
        if (effSkill?.type === 'buy' && cur.skillCd === 0) {
            r2.push(btn('/tarot skill', cur.trade ? `💰 交易 ${cur.trade.value}/3` : '💰 交易'));
        }
        if (effSkill?.type === 'breath' && cur.skillCd === 0) r2.push(btn('/tarot skill', '✨ 恶魔吐息'));
        if (effSkill?.type === 'coin' && cur.skillCd === 0) r2.push(btn('/tarot skill', '🪙 抛硬币'));
        if (effSkill?.type === 'transmute' && cur.skillCd === 0) r2.push(btn('/tarot skill', '⚗️ 炼成'));
        if (effSkill?.type === 'taunt' && cur.skillCd === 0) r2.push(btn('/tarot skill', '🛡 嘲讽'));
        if (effSkill?.type === 'mark' && cur.skillCd === 0) r2.push(btn('/tarot skill', '🎯 猎物标记'));
        if (effSkill?.type === 'reroll' && cur.skillCd === 0) r2.push(btn('/tarot skill', '🎭 戏谑'));
        if (effSkill?.type === 'bite' && cur.beast?.alive && cur.beast.full && cur.beast.skillCd === 0) {
            r2.push(btn('/tarot skill', '🐺 撕咬'));
        }
        if (cur.devilDeals > 0 || cur.market) r2.push(btn('/tarot deal', `😈 交易×${cur.devilDeals}`));
        r2.push(btn('/tarot done', '✅ 结束出牌'));
        L.push(row(r2));
        if (cur.cupConvert) {
            const max = Math.min(cur.cupConvert.max, cur.hand.cup ?? 0);
            const bs = [];
            for (let i = 1; i <= Math.min(max, 4); i++) bs.push(btn(`/tarot pour ${i}`, `炼 ${i} 瓶`));
            if (bs.length) { L.push('🧪 圣杯 → 化合物：'); L.push(row(bs)); }
        }
        if (cur.trade) L.push(`💰 交易进度 ${cur.trade.value}/3（星币算 2 点）`);
    }
    L.push(row([btn('/tarot status', '📊 面板'), btn('/tarot help', '❓ 玩法'), btn('/tarot card', '📖 词条'), btn('/tarot giveup', '🏳 认输')]));
    return L.join('\n');
}

/** 选角色：只显示名字，点一下直接选 */
function renderCharPick() {
    const L = ['**选择角色**（点名字直接选）'];
    const names = SELECTABLE_CHARS.map((c) => btn(`/tarot char ${c.id}`, c.name));
    for (let i = 0; i < names.length; i += 4) L.push(row(names.slice(i, i + 4)));
    L.push(row([btn('/tarot info', '📖 角色信息')]));
    return L.join('\n');
}

/** 角色信息：分页看技能说明。天使 / 堕落天使 / 恶魔先占位，场上出现后才公开能力 */
const EXTRA_CHARS = ['angel', 'fallen', 'devil'];
function charInfoList(room) {
    const extra = EXTRA_CHARS
        .map((id) => CHAR_BY_ID.get(id))
        .filter(Boolean)
        .map((c) => ({ ...c, revealed: !!room && room.players.some((p) => p.charId === c.id) }));
    return [...SELECTABLE_CHARS.map((c) => ({ ...c, revealed: true })), ...extra];
}
function renderCharInfo(room, page) {
    const all = charInfoList(room);
    const total = Math.ceil(all.length / CHAR_PAGE_SIZE);
    const p = clamp(page, 1, total);
    const list = all.slice((p - 1) * CHAR_PAGE_SIZE, p * CHAR_PAGE_SIZE);
    const L = [`**📖 角色信息 ${p}/${total}**`];
    for (const c of list) {
        L.push(`**${c.name}** ${c.atk}/${c.def}/${c.hp}`);
        L.push(c.revealed ? `　${c.desc}` : '　？？？（有玩家变身为该形态后才会公开能力）');
    }
    const nav = [];
    if (p > 1) nav.push(btn(`/tarot info p${p - 1}`, '⬅️ 上一页'));
    if (p < total) nav.push(btn(`/tarot info p${p + 1}`, '➡️ 下一页'));
    if (nav.length) L.push(row(nav));
    L.push(row([btn('/tarot char', '⬅️ 返回选角色')]));
    return L.join('\n');
}

function renderCodex(rawId) {
    if (rawId) {
        const sKey = STATUS_KEY.get(String(rawId).toLowerCase());
        const id = resolveCard(rawId) ?? sKey ?? rawId;
        const meta = CARDS[id] ?? STATUS[id] ?? CARDS[rawId] ?? STATUS[rawId];
        if (meta) return [`**${meta.name}**`, meta.text, row([btn('/tarot card', '⬅️ 返回词条')])].join('\n');
        const mid = /^\d+$/.test(String(rawId).trim()) ? Number(rawId) : resolveMajorIdByName(rawId);
        const major = mid != null ? MAJOR_BY_ID.get(mid) : null;
        if (major) {
            return [
                `🃏 **${String(major.id).padStart(2, '0')} · ${major.name}**（${blindHintOf(major.id)}）`,
                `正位：${major.upText}`,
                `逆位：${major.revText}`,
                row([btn('/tarot card', '⬅️ 返回词条')]),
            ].join('\n');
        }
        return '没有这个词条或大阿卡纳';
    }
    const tokenIds = Object.keys(CARDS).filter((k) => CARDS[k].kind === 'token');
    const L = ['**📖 词条**（点一下看说明）', '**特殊卡牌**'];
    for (let i = 0; i < tokenIds.length; i += 4) {
        L.push(row(tokenIds.slice(i, i + 4).map((k) => btn(`/tarot card ${k}`, CARDS[k].name))));
    }
    const groups = [
        ['正面状态', Object.keys(STATUS).filter((k) => STATUS[k].kind === 'buff')],
        ['负面状态', Object.keys(STATUS).filter((k) => STATUS[k].kind === 'debuff')],
    ];
    for (const [title, ids] of groups) {
        L.push(`**${title}**`);
        for (let i = 0; i < ids.length; i += 4) {
            L.push(row(ids.slice(i, i + 4).map((k) => btn(`/tarot card ${k}`, STATUS[k].name))));
        }
    }
    return L.join('\n');
}

/* ---- 面板：行商交易 / 恶魔交易 / 圣女 ---- */
function renderTrade(me) {
    const v = me.trade?.value ?? 0;
    const L = ['**💰 行商交易**', `已凑 **${v}/3** 点价值（星币算 2 点），凑够就换一把手枪`];
    const bs = ['sword', 'cup', 'coin', 'wand']
        .filter((id) => (me.hand[id] ?? 0) > 0)
        .map((id) => btn(`/tarot skill ${id}`, `${CARDS[id].name}×${me.hand[id]}`));
    if (bs.length) L.push(row(bs));
    else L.push('你手上没有可用于交易的基础卡牌');
    return L.join('\n');
}
function renderMarket(me) {
    const slots = me.market?.slots ?? [];
    const L = ['**😈 恶魔交易**', '选一张兑换，兑换完或主动离开'];
    slots.forEach((x, i) => {
        L.push(`${i + 1}. ${cardName(x.card)} — **${x.cost}** 点生命${x.sold ? '（已兑换）' : ''}`);
    });
    const bs = slots.map((x, i) => (x.sold ? null : btn(`/tarot deal ${i + 1}`, `买 ${i + 1}`))).filter(Boolean);
    if (bs.length) L.push(row(bs));
    L.push(row([btn('/tarot deal exit', '🚪 离开交易')]));
    return L.join('\n');
}
function renderDivineCard(me) {
    const used = (me?.usedMajors ?? []).map((id) => MAJOR_BY_ID.get(id)).filter(Boolean);
    if (!used.length) return '本场战斗中你还没有使用过塔罗牌，无法发动神启';
    const L = ['**✨ 圣女：从本场战斗你用过的塔罗牌中选一张**'];
    for (let i = 0; i < used.length; i += 5) {
        L.push(row(used.slice(i, i + 5).map((c) => btn(`/tarot skill ${c.id}`, c.name))));
    }
    return L.join('\n');
}
function renderDivineSide(room, id) {
    const c = majorView(room, id) ?? MAJOR_BY_ID.get(id);
    return [
        `**✨ ${c.name}${c.awakened ? '·觉醒' : ''}**`,
        `正位：${c.upText}`,
        `逆位：${c.revText}`,
        row([btn('/tarot skill u', '▶ 正位'), btn('/tarot skill r', '◀ 逆位')]),
        row([btn('/tarot skill reset', '⬅️ 重选牌')]),
    ].join('\n');
}

/* ---- 指令面板（QQ 官方 /v2/panels） ---- */
const PANEL_FILE = path.join(ROOT, 'panels.json');
/** 面板元素：name ≤14 字符，desc ≤30 字符，最多 20 项。
 *  只挂一个总入口——开局后所有操作都是游戏内按钮。 */
export const PANEL_ITEMS = [
    { type: 'command', name: '/tarot', desc: '塔罗对战：开局 / 查看战况' },
];
function loadPanels() {
    try { return JSON.parse(fs.readFileSync(PANEL_FILE, 'utf8')); } catch { return {}; }
}
function savePanels(v) {
    try {
        fs.mkdirSync(ROOT, { recursive: true });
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

/* ---------------- 主处理 ---------------- */
function newPlayer(openid, name) {
    return {
        openid, name, charId: null, hp: 100, maxHp: 100, atk: 0, def: 0, shield: 0,
        hand: { ...START_HAND }, coinsTotal: 0, coinBonus: 0, coinStep: 0, coinIdleTurns: 0, coinPlayedThisTurn: false, statuses: [],
        skillCd: 0, usedOnce: false, devilDeals: 0, devilTurns: 0,
        playedThisTurn: 0, turnsPlayed: 0, peekId: null, passive: null,
        atkBonusThisTurn: 0, alive: true, side: 'ally',
        miracleVuln: 0, forceNextMajor: null,
        cupConvert: null, trade: null, divine: null, market: null,
        beast: null, mimicChar: null, mimicPassive: null, mimicCounter: 0,
        doubleAttack: false, gamblerCurse: false, revived: false,
        holyUses: {},
        usedMajors: [],
        // PvE 结算面板：造成的伤害 / 承受的伤害 / 格挡吸收与护盾 / 治疗量
        stats: { dealt: 0, taken: 0, blocked: 0, healed: 0 },
    };
}
function recordUsedMajor(p, id) {
    if (typeof id !== 'number') return;
    p.usedMajors = p.usedMajors ?? [];
    if (!p.usedMajors.includes(id)) p.usedMajors.push(id);
}
function applyChar(p, ch) {
    p.charId = ch.id;
    p.atk = ch.atk; p.def = ch.def;
    p.maxHp = ch.hp; p.hp = ch.hp;
    p.passive = ch.passive ?? null;
    p.skillCd = 0;
    if (ch.id === 'devil') p.miracleVuln = (p.miracleVuln ?? 0) + 1;
    if (p.passive === 'brute') {
        const total = handTotal(p);
        p.hand = total > 0 ? { sword: total } : {};
    }
    // 驯兽师：召唤初始猛兽
    if (p.passive === 'beast') {
        p.beast = {
            atk: BEAST.atk, def: BEAST.def, hp: BEAST.hp, maxHp: BEAST.hp,
            alive: true, growths: 0, full: false, skillCd: 0,
        };
    }
    if (p.passive === 'mimic') rollMimic(p, null);
}
/** 模仿者：随机挑一个可用技能（排除圣女 / 驯兽师 / 自己） */
/** 模仿者：随机挑一个可选角色（除圣女 / 驯兽师 / 自己），连被动一起复制 */
function rollMimic(p, log) {
    const pool = SELECTABLE_CHARS.filter((c) => c.id !== 'saint' && c.id !== 'tamer'
        && c.id !== 'mimic' && c.id !== 'devil' && c.id !== 'holy');
    const target = pool.length ? pick(pool) : null;
    p.mimicChar = target?.id ?? null;
    p.mimicPassive = target?.passive ?? null;
    p.skillCd = 0;
    if (target && log) {
        const kinds = [target.passive ? '被动' : null, target.skill ? '技能' : null].filter(Boolean).join('+');
        log.push(`🎭 模仿者本回合模仿「${target.name}」${kinds ? `（获得其${kinds}）` : ''}`);
        if (target.id === 'zombie') log.push('　（回血可模仿，重生不可模仿）');
        if (target.id === 'brute') log.push('　（只有模仿期间获得的普通小牌会变成宝剑）');
    }
}

const compose = (log, room, viewer) => {
    const board = renderBoard(room, viewer);
    if (!board) {
        // 不应该发生：没有面板会让网页端把 '———' 当成错误提示
        try {
            process.stderr.write(`[tarot] EMPTY BOARD phase=${room.phase} mode=${room.mode} log=${JSON.stringify(log).slice(0, 300)}\n`);
        } catch { /* ignore */ }
    }
    return [...log, '———', board ?? ''].join('\n');
};

/** 自己把自己弄死了（自伤牌）→ 立刻结束这个回合，别留一个死人的回合 */
function finishIfDead(room, me, log) {
    if (!me || me.alive) return false;
    log?.push(`☠️ ${me.name} 已经倒下，本回合结束`);
    endTurn(room, log);
    return true;
}

/** 选角色顺序：后手先选，越靠后越先 */
function pickOrder(room) {
    const n = room.players.length;
    const order = [];
    for (let k = 0; k < n; k++) order.push(room.players[(room.turnIndex + k) % n]);
    return order.reverse();
}

/** /tarot help 规则说明 */
function renderHelp(room) {
    const pve = room?.mode === 'pve';
    if (pve) {
        return [
            '**📖 塔罗对战 · PvE（港口）**',
            '',
            '**目标**：1~4 人合作，先打两个小怪，再打 Boss；全员倒下就算失败',
            '· 跨战斗只保留血量与角色进度（状态、星币累计、格挡与技能 CD 每战重置；恶魔交易获得的牌保留）；每打完一个小怪，所有人投票觉醒一张塔罗牌（票数最多者生效，平票随机）',
            '· 觉醒后，之后抽到那张塔罗牌就是「觉醒牌」，正逆位都用觉醒效果，且开战会保底洗入牌堆前半段',
            '· 怪物血量、攻击与 Boss 回复/格挡均随人数缩放',
            '',
            '**和 PvP 不同的地方**',
            '· 自动攻击默认打敌人；怪物行动在所有人行动完之后',
            '· 🏺 圣杯 / 🪄 权杖打出后可以选队友',
            '· 部分大牌改了效果：魔术师逆（小牌当任意小牌）、女祭司逆（脆弱）、皇后逆（空手牌位伤害）、恋人逆（真实伤害）、战车正（晕眩）、战车逆（四次判定）、塔正（弃一半手牌打伤害）、星星逆（感受绝望）、月亮正（攻击 25% 失手）、月亮逆（团队预视）、审判正（负面状态数伤害）',
            '· 圣骑士「嘲讽」（PvE CD2 / 10 盾，按存活队友数每名 -10% 减伤，最高 -30%）、刺客「猎物标记」（PvE CD2）',
            '',
            '**结算**：通关/失败后按「伤害 + 承伤×0.8 + 格挡×0.8 + 治疗×1.2」综合排名',
            '',
            '牌面/状态细节：`/tarot card`；角色：`/tarot info`',
            row([btn('/tarot card', '📖 词条'), btn('/tarot info', '📖 角色'), btn('/tarot status', '📊 战况')]),
        ].join('\n');
    }
    return [
        '**📖 塔罗对战 · 玩法说明**',
        '',
        '**目标**：2~4 人混战，最后活着的人获胜',
        '',
        '**每回合流程**',
        '1. 回合开始：格挡减半 → 抽 2 张小牌 → 抽 1 张大牌并公开',
        '2. 选这张大牌的「正位」或「逆位」效果触发',
        '3. 出牌阶段：打出手牌（基础 2 张）',
        '4. 自动攻击：默认对**下一顺位的玩家**（3~4 人可用 `/tarot target <座位>` 切换目标）造成 攻击力+加伤−格挡−防御 的物理伤害',
        '5. 轮到下一位（出牌数用尽会自动攻击，不用手动确认）',
        '',
        '**抽牌概率**：宝剑 1/3、权杖 1/3、圣杯 1/6、星币 1/6',
        '',
        '**小牌效果**',
        '🗡 宝剑：本次攻击伤害 +3（可叠加）',
        '🏺 圣杯：回复 2 点生命',
        '🪙 星币：即时奇迹伤害，每使用两张单张伤害 +2；连续每 2 个自己回合未打出则加成 -1（不低于 1 点）',
        '🪄 权杖：获得 3 点格挡',
        '　一次打多张：`/tarot p sword 3`',
        '',
        '**伤害分两类**',
        '· 物理＝自动攻击：吃格挡、吃防御、可能被闪避',
        '· 奇迹＝星币/大牌直伤等：只吃格挡，**无视防御**',
        '',
        '**格挡**：先吸收伤害再扣减，剩余保留；自己回合开始时减半',
        '**手牌上限 16**：获得时超出部分丢弃，每丢一张扣 1 点生命',
        '**选角色**：后手先选，越靠后越先选',
        '',
        '**PvE 冒险**：`/tarot pve` 开一局「港口」合作战（2~4 人，可加人机）',
        '',
        '更多：`/tarot card` 查特殊卡牌与状态，`/tarot info` 查角色技能',
        row([btn('/tarot card', '📖 词条'), btn('/tarot info', '📖 角色'), btn('/tarot create', '🃏 开局'), btn('/tarot pve', '🗺️ PvE')]),
    ].join('\n');
}

/** 没有对局时的 /tarot 入口面板 */
function renderWelcome() {
    return [
        '**🃏 塔罗对战**（2~4 人）',
        '开局后所有操作都会出按钮，点着玩就行',
        row([btn('/tarot create', '🃏 创建房间'), btn('/tarot join', '➕ 加入房间')]),
        row([btn('/tarot pve', '🗺️ PvE 冒险（港口）')]),
        row([btn('/tarot help', '❓ 玩法说明'), btn('/tarot card', '📖 词条'), btn('/tarot info', '📖 角色')]),
    ].join('\n');
}

async function handle(cmdCtx, config, logger) {
    const senderId = cmdCtx.message.senderId ?? 'unknown';
    const senderName = cmdCtx.message.senderName ?? senderId;
    const scope = cmdCtx.message.kind === 'group' ? 'group' : 'c2c';
    const peerId = scope === 'group' ? (cmdCtx.message.groupOpenid ?? senderId) : senderId;
    const key = `${scope}:${peerId}`;
    const rooms = loadRooms();
    const args = cmdCtx.command?.args ?? [];
    const sub = (args[0] ?? '').toLowerCase();
    const log = [];
    pendingImage = null;

    if (sub === 'card' || sub === '词条') return renderCodex(args[1]?.toLowerCase());
    if (sub === 'info' || sub === '角色信息') {
        const m = /^p(\d+)$/.exec((args[1] ?? '').toLowerCase());
        return renderCharInfo(rooms[key], m ? Number(m[1]) : 1);
    }
    if (sub === 'help' || sub === '帮助' || sub === '玩法') return renderHelp(rooms[key]);
    if (sub === 'status' && ((args[1] ?? '').toLowerCase() === 'st' || args[1] === '状态')) {
        const L = ['**📖 状态说明**'];
        for (const [title, kind] of [['正面效果', 'buff'], ['负面效果', 'debuff']]) {
            L.push(`**${title}**`);
            for (const v of Object.values(STATUS)) {
                if (v.kind === kind) L.push(`**${v.name}**　${v.text}`);
            }
        }
        L.push(row([btn('/tarot card', '⬅️ 返回词条')]));
        return L.join('\n');
    }
    if (sub === 'create' || sub === '开房' || sub === 'pve' || sub === '冒险') {
        const old = rooms[key];
        if (old && old.phase !== 'ended') return '这个会话里已经有一局了，先 /tarot giveup 结束它';
        let mode = 'pvp';
        let mapId = null;
        if (sub === 'pve' || sub === '冒险' || (args[1] ?? '').toLowerCase() === 'pve') {
            mode = 'pve';
            mapId = (sub === 'pve' || sub === '冒险' ? args[1] : args[2]) ?? 'harbor';
            mapId = String(mapId).toLowerCase();
            if (!PVE_MAP_BY_ID.has(mapId)) mapId = 'harbor';
        }
        rooms[key] = {
            key, createdAt: Date.now(), phase: 'waiting', round: 1, turnIndex: 0, roundStart: 0, mode,
            players: [newPlayer(senderId, senderName)], major: null, wheel: null,
            hiddenFor: null, peekQueue: null, foes: [], pick: null,
            turn: freshTurn(),
            pve: mode === 'pve'
                ? { mapId, stageIndex: 0, cleared: 0, awakened: [], picks: {}, target: 0, active: false }
                : null,
        };
        saveRooms(rooms);
        if (mode === 'pve') {
            const map = PVE_MAP_BY_ID.get(mapId);
            return `🗺️ **PvE 房间已创建：${map.name}**，${senderName} 是 1 号位\n`
                + `${map.desc}\n2~4 人合作 · 可以先打两个小怪（每次打完投票觉醒一张塔罗牌），再打 Boss\n`
                + `${row([btn('/tarot join', '➕ 加入'), btn('/tarot start', '🚀 开始')])}`;
        }
        return `🃏 房间已创建，${senderName} 是 1 号位\n其他人点加入（最多 ${MAX_PLAYERS} 人）\n${row([btn('/tarot join', '➕ 加入'), btn('/tarot start', '🚀 开始')])}`;
    }
    if (sub === 'join' || sub === '加入') {
        const room = rooms[key];
        if (!room || room.phase === 'ended') return '这个会话里还没有房间，先 /tarot create';
        if (room.players.some((p) => p.openid === senderId)) return '你已经在这个房间里了';
        if (room.players.length >= MAX_PLAYERS) return `房间已满（最多 ${MAX_PLAYERS} 人）`;
        if (room.phase !== 'waiting') return '这一局已经开始了';
        room.players.push(newPlayer(senderId, senderName));
        saveRooms(rooms);
        const more = room.players.length < MAX_PLAYERS ? `\n还能再来 ${MAX_PLAYERS - room.players.length} 人` : '';
        return `✅ ${senderName} 加入，${room.players.length} 号位${more}\n${row([btn('/tarot join', '➕ 加入'), btn('/tarot start', '🚀 开始')])}`;
    }

    const room = rooms[key];
    if (!room) {
        // 裸 /tarot（或看面板）当作入口；其它子命令仍需先建房
        if (sub === '' || sub === 'status' || sub === '状态' || sub === 'help') return renderWelcome();
        return '这个会话里没有进行中的牌局，先发 /tarot 创建房间';
    }
    const me = room.players.find((p) => p.openid === senderId);
    if (!me) return '你不是这局的玩家';
    const cur = current(room);

    switch (sub) {
        case 'start': case '开始': {
            if (room.phase !== 'waiting') return '已经开始了';
            if (room.mode === 'pve' ? room.players.length < 1 : room.players.length < 2) {
                return room.mode === 'pve' ? '至少需要 1 名玩家（可以加人机凑数）' : '至少需要 2 人';
            }
            room.phase = 'char';
            room.turnIndex = rnd(room.players.length);
            room.roundStart = room.turnIndex;
            saveRooms(rooms);
            const mapLine = room.mode === 'pve'
                ? `\n🗺️ 地图：**${PVE_MAP_BY_ID.get(room.pve.mapId)?.name ?? '港口'}**（小怪 ×2 → Boss，跨战斗保留血量与角色进度）`
                : '';
            return `🎲 **随机先后手：${room.players[room.turnIndex].name} 先手**${mapLine}\n选角色顺序：后手先选（${pickOrder(room).map((p) => p.name).join(' → ')}）\n${row([btn('/tarot char', '📋 选择角色')])}`;
        }
        case 'char': case '角色': {
            const a = (args[1] ?? '').toLowerCase();
            if (!a) return renderCharPick();
            if (room.phase !== 'char') return '现在不是选角色阶段';
            const m = /^p(\d+)$/.exec(a);
            if (m) return renderCharInfo(room, Number(m[1]));
            const ch = CHAR_BY_ID.get(a);
            if (!ch || ch.hidden) return `没有这个角色\n${renderCharPick()}`;
            if (me.charId && me.charId !== a) return '本局你已经锁定角色了';
            const waiting = pickOrder(room).find((p) => !p.charId);
            if (waiting && waiting !== me) return `现在轮到 ${waiting.name} 选角色（后手优先）`;
            applyChar(me, ch);
            log.push(`${me.name} 选择了 ${ch.name}（${ch.atk}/${ch.def}/${ch.hp}）`);
            if (room.players.every((p) => p.charId)) {
                room.round = 1;
                if (room.mode === 'pve') {
                    room.pve = {
                        ...room.pve, stageIndex: 0, cleared: 0, awakened: [], picks: {},
                        target: 0, active: true,
                    };
                    spawnStage(room, log);
                }
                // 保留 start 时随机出的先手，不要重置成 0 号位
                beginTurn(room, log);
            }
            saveRooms(rooms);
            return compose(log, room, me);
        }
        case 'a': case '正': case 'r': case '逆': {
            if (room.phase !== 'major') return '现在不能使用大牌';
            if (cur !== me) return `现在不是你的回合，轮到 ${cur.name}`;
            let side = (sub === 'a' || sub === '正') ? 'up' : 'rev';
            const card = majorView(room, room.major.id);
            const cardId = card.id;
            recordUsedMajor(me, cardId);
            // 幻觉（月亮正位）：使用大牌时 25% 概率变成相反位
            if (getStatus(me, 'delusion') && Math.random() < 0.25) {
                side = side === 'up' ? 'rev' : 'up';
                log.push(`🌀 ${me.name} 的「幻觉」发作：这张大牌变成了${side === 'up' ? '正位' : '逆位'}`);
            }
            let ops = side === 'up' ? card.up : card.rev;
            log.push(`${me.name} 使用【${card.name}${card.awakened ? '·觉醒' : ''}·${side === 'up' ? '正位' : '逆位'}】`);
            if (room.hiddenFor === me.openid) room.hiddenFor = null;
            if (!ops.length) log.push('这张牌尚未实装，空过');
            const times = has(me, 'blind') ? 2 : 1;
            if (times === 2) log.push('👁 盲人的直觉：效果触发两次');
            for (let i = 0; i < times; i++) {
                if (!me.alive) break;
                if (room.mode === 'pve' ? !hasFoes(room) : alivePlayers(room).length <= 1) break;
                resolveOps(room, me, ops, log);
            }
            room.major.side = side;
            // 圣胎：记录这张宿命牌用过的方向（正/逆分开记），凑齐任一路线就转化
            if (me.passive === 'holyFate' && HOLY_FATE.cards.includes(cardId)) {
                me.holyUses = me.holyUses ?? {};
                me.holyUses[`${cardId}:${side}`] = 1;
                tryHolyTransform(room, me, log);
            }
            const pending = ['choice', 'discard', 'target', 'suit'].includes(room.phase);
            const ended = checkEnd(room, log);
            if (ended || room.phase === 'awaken') { saveRooms(rooms); return compose(log, room, me); }
            if (finishIfDead(room, me, log)) { saveRooms(rooms); return compose(log, room, me); }
            if (room.turn.skipPhase && !pending) {
                log.push('⏭ 跳过出牌与攻击阶段');
                endTurn(room, log);
            } else if (!pending) {
                room.phase = 'minor';
            }
            saveRooms(rooms);
            return compose(log, room, me);
        }
        case 'p': case '出': {
            if (room.phase !== 'minor') return '现在不是出牌阶段';
            if (cur !== me) return `现在不是你的回合，轮到 ${cur.name}`;
            let id = resolveCard(args[1]);
            if (!id) return '没有这种牌';
            if (CARDS[id].unplayable) return `「${CARDS[id].name}」无法被打出`;
            if ((me.hand[id] ?? 0) <= 0) return `你手上没有${CARDS[id].name}`;
            const cost = CARDS[id].noPlayCost ? 0 : 1;
            const remain = playLimit(room, me) - me.playedThisTurn;
            if (cost > 0 && remain <= 0) return `本回合出牌数已用完（${playLimit(room, me)}）`;
            const wantN = Number.parseInt(args[2] ?? '1', 10) || 1;
            const maxN = cost > 0 ? Math.min(remain, me.hand[id]) : Math.min(me.hand[id], 8);
            const count = clamp(wantN, 1, maxN);
            // 魔术师逆位（PvE）：这张小牌要当成哪一种小牌？
            if (room.mode === 'pve' && getStatus(me, 'anyMinor') && ['sword', 'cup', 'coin', 'wand'].includes(id)) {
                room.pick = { kind: 'suit', ownerKey: me.openid, cardId: id, count };
                room.phase = 'suit';
                saveRooms(rooms);
                return compose(log, room, me);
            }
            // 圣杯 / 权杖（PvE）：可以先选一个队友再出
            if (room.mode === 'pve' && ['cup', 'wand'].includes(id) && alivePlayers(room).length > 1) {
                room.pick = { kind: 'target', ownerKey: me.openid, cardId: id, count };
                room.phase = 'target';
                saveRooms(rooms);
                return compose(log, room, me);
            }
            for (let i = 0; i < count; i++) {
                if ((me.hand[id] ?? 0) <= 0) break;
                if (playCard(room, me, id, log)) me.playedThisTurn += 1;
                if (!me.alive) break;
                if (room.mode === 'pve' ? !hasFoes(room) : alivePlayers(room).length <= 1) break;
            }
            const ended = checkEnd(room, log);
            if (ended || room.phase === 'awaken') { saveRooms(rooms); return compose(log, room, me); }
            if (finishIfDead(room, me, log)) { saveRooms(rooms); return compose(log, room, me); }
            // 出牌数用尽 → 自动攻击，省掉一次确认（手里还有零消耗牌时留给玩家决定）
            const zeroCostLeft = Object.keys(me.hand).some((k) => CARDS[k]?.noPlayCost && (me.hand[k] ?? 0) > 0);
            if (me.playedThisTurn >= playLimit(room, me) && !zeroCostLeft) {
                doAttack(room, log);
                if (!checkEnd(room, log) && room.phase === 'minor') endTurn(room, log);
            }
            saveRooms(rooms);
            return compose(log, room, me);
        }
        case 'done': case '结束': {
            if (room.phase !== 'minor') return '现在不是出牌阶段';
            if (cur !== me) return `现在不是你的回合，轮到 ${cur.name}`;
            doAttack(room, log);
            if (!checkEnd(room, log) && room.phase === 'minor') endTurn(room, log);
            saveRooms(rooms);
            return compose(log, room, me);
        }
        case 'pick': case '选': {
            if (room.phase !== 'choice' || !room.wheel) return '现在没有需要选择的东西';
            if (room.wheel.ownerKey !== senderId) return '这不是你的选择';
            const n = Number.parseInt(args[1] ?? '', 10);
            if (!(n >= 1 && n <= room.wheel.ids.length)) return `用法：/tarot pick 1-${room.wheel.ids.length}`;
            const wheelInfo = room.wheel;
            const card = majorView(room, wheelInfo.ids[n - 1]);
            recordUsedMajor(me, card.id);
            const ops = wheelInfo.side === 'up' ? card.up : card.rev;
            log.push(`${me.name} 选中【${card.name}${card.awakened ? '·觉醒' : ''}】`);
            room.wheel = null;
            room.phase = 'minor';
            if (!ops.length) log.push('这张牌尚未实装，空过');
            const times = wheelInfo.times ?? 1;
            if (times > 1) log.push(`✨ 觉醒效果：触发 ${times} 次`);
            for (let i = 0; i < times; i++) {
                if (!me.alive) break;
                if (room.mode === 'pve' ? !hasFoes(room) : alivePlayers(room).length <= 1) break;
                resolveOps(room, me, ops, log, 1);
            }
            // 圣胎：命运之轮翻出的宿命牌同样计入转化进度
            if (me.passive === 'holyFate' && HOLY_FATE.cards.includes(card.id)) {
                me.holyUses = me.holyUses ?? {};
                me.holyUses[`${card.id}:${wheelInfo.side}`] = 1;
                tryHolyTransform(room, me, log);
            }
            const ended = checkEnd(room, log);
            if (!ended && room.phase !== 'awaken' && finishIfDead(room, me, log)) {
                saveRooms(rooms);
                return compose(log, room, me);
            }
            // 盲人（含模仿盲人）：大牌效果触发两次 → 命运之轮要再转一次
            const picks = (wheelInfo.picks ?? 0) + 1;
            if (!ended && room.phase !== 'awaken' && wheelInfo.blind && picks < 2) {
                room.wheel = { side: wheelInfo.side, ids: rollWheelIds(room), ownerKey: me.openid, blind: true, picks };
                room.phase = 'choice';
                log.push('🎡 「盲人的直觉」：命运之轮再转一次，再选一张');
            } else if (!ended && room.phase !== 'awaken' && !['choice', 'discard', 'target', 'suit'].includes(room.phase)) {
                if (room.turn.skipPhase) {
                    log.push('⏭ 跳过出牌与攻击阶段');
                    endTurn(room, log);
                } else {
                    room.phase = 'minor';
                }
            }
            saveRooms(rooms);
            return compose(log, room, me);
        }
        /* ---- PvE：打完小怪的团队觉醒投票 ---- */
        case 'awk': case '觉醒': {
            if (room.phase !== 'awaken') return '现在不是觉醒选择阶段';
            if (!me.alive) return '你已经倒下了，不能参与选择';
            const raw = String(args[1] ?? '').trim();
            const id = /^\d+$/.test(raw) ? Number(raw) : resolveMajorIdByName(raw);
            const options = room.pve?.options ?? [];
            if (!options.includes(id)) return '没有这个觉醒选项';
            room.pve.picks = room.pve.picks ?? {};
            if (room.pve.picks[me.openid] != null) return '你已经选过了，等其他人';
            room.pve.picks[me.openid] = id;
            log.push(`🗳 ${me.name} 选择觉醒「${MAJOR_BY_ID.get(id).name}」`);
            const alive = alivePlayers(room);
            const picked = alive.filter((p) => room.pve.picks[p.openid] != null);
            if (picked.length >= alive.length) {
                const counts = {};
                for (const p of picked) {
                    const k = room.pve.picks[p.openid];
                    counts[k] = (counts[k] ?? 0) + 1;
                }
                const max = Math.max(...Object.values(counts));
                const top = Object.keys(counts).filter((k) => counts[k] === max).map(Number);
                const chosen = top[rnd(top.length)];
                room.pve.awakened = [...(room.pve.awakened ?? []), chosen];
                log.push(`✨ **团队觉醒：${MAJOR_BY_ID.get(chosen).name}**（${max}/${picked.length} 票）`);
                if (top.length > 1) log.push('　（票数相同，随机选出）');
                beginNextStage(room, log);
            }
            saveRooms(rooms);
            return compose(log, room, me);
        }
        /* ---- 集火切换（PvE 切怪物 / PvP 3~4 人切对手） / 圣杯·权杖选队友 ---- */
        case 't': case 'target': case '目标': {
            // 不在选目标阶段：切换攻击目标
            if (!(room.phase === 'target' && room.pick)) {
                if (room.mode === 'pve') {
                    const alive = foesOf(room);
                    const n = Number.parseInt(args[1] ?? '', 10);
                    if (!(n >= 1 && n <= alive.length)) return `用法：/tarot target 1-${Math.max(1, alive.length)}`;
                    room.pve.target = n - 1;
                    saveRooms(rooms);
                    return compose([`🎯 集火目标：${alive[n - 1].name}`], room, me);
                }
                if (!['major', 'minor', 'choice', 'discard', 'suit'].includes(room.phase)) {
                    return '现在不能切换攻击目标';
                }
                if (!me.alive) return '你已经出局了';
                const n = Number.parseInt(args[1] ?? '', 10);
                const chosen = room.players[n - 1];
                if (!chosen || !chosen.alive || chosen === me) {
                    return '请选择一名存活的其他玩家作为目标（用法：/tarot target <座位号>）';
                }
                me.pvpTarget = chosen.openid;
                saveRooms(rooms);
                return compose([`🎯 ${me.name} 切换攻击目标 → ${chosen.name}`], room, me);
            }
            if (room.pick.ownerKey !== senderId) return '这不是你的选择';
            const raw = (args[1] ?? '').toLowerCase();
            if (raw === 'cancel' || raw === '取消') {
                room.pick = null;
                room.phase = 'minor';
                log.push('取消了这次选择');
                saveRooms(rooms);
                return compose(log, room, me);
            }
            // 太阳：选一名玩家 / 一名敌人净化（附带回复 / 奇迹伤害）
            if (room.pick.kind === 'purge') {
                const n = Number.parseInt(raw, 10);
                const pickSide = room.pick.side;
                const pickTarget = pickSide === 'enemy'
                    ? foesOf(room)[n - 1]
                    : (room.players[n - 1]?.alive ? room.players[n - 1] : null);
                const purgeKind = room.pick.purgeKind;
                const bonusHeal = room.pick.heal ?? 0;
                const bonusDmg = room.pick.dmg ?? 0;
                room.pick = null;
                room.phase = 'minor';
                if (!pickTarget) {
                    log.push('目标无效，太阳没有生效');
                    saveRooms(rooms);
                    return compose(log, room, me);
                }
                purgeStatuses(pickTarget, purgeKind, log);
                if (bonusHeal > 0 && pickTarget.alive) heal(room, pickTarget, bonusHeal, log);
                if (bonusDmg > 0 && pickTarget.alive) dealDamage(room, me, pickTarget, bonusDmg, 'miracle', log);
                checkEnd(room, log);
                saveRooms(rooms);
                return compose(log, room, me);
            }
            const cardId = room.pick.cardId;
            const as = room.pick.as;
            const count = room.pick.count ?? 1;
            room.pick = null;
            room.phase = 'minor';
            const target = room.players[Number.parseInt(raw, 10) - 1];
            if (!target || !target.alive) {
                log.push('目标无效，牌没有打出');
                saveRooms(rooms);
                return compose(log, room, me);
            }
            for (let i = 0; i < count; i++) {
                if ((me.hand[cardId] ?? 0) <= 0) break;
                if (playCard(room, me, cardId, log, { target, as })) me.playedThisTurn += 1;
                if (!me.alive) break;
                if (room.mode === 'pve' ? !hasFoes(room) : alivePlayers(room).length <= 1) break;
            }
            const ended = checkEnd(room, log);
            if (ended || room.phase === 'awaken') { saveRooms(rooms); return compose(log, room, me); }
            if (finishIfDead(room, me, log)) { saveRooms(rooms); return compose(log, room, me); }
            const zeroCostLeft = Object.keys(me.hand).some((k) => CARDS[k]?.noPlayCost && (me.hand[k] ?? 0) > 0);
            if (me.playedThisTurn >= playLimit(room, me) && !zeroCostLeft) {
                doAttack(room, log);
                if (!checkEnd(room, log) && room.phase === 'minor') endTurn(room, log);
            }
            saveRooms(rooms);
            return compose(log, room, me);
        }
        /* ---- PvE：魔术师逆位「视为某小牌」 ---- */
        case 'as': case '视为': {
            if (room.phase !== 'suit' || !room.pick) return '现在没有要选择的花色';
            if (room.pick.ownerKey !== senderId) return '这不是你的选择';
            const suit = resolveCard(args[1]);
            const cardId = room.pick.cardId;
            const count = room.pick.count ?? 1;
            room.pick = null;
            room.phase = 'minor';
            if (!['sword', 'cup', 'coin', 'wand'].includes(suit)) {
                log.push('取消了这次出牌');
                saveRooms(rooms);
                return compose(log, room, me);
            }
            if (room.mode === 'pve' && ['cup', 'wand'].includes(suit) && alivePlayers(room).length > 1) {
                room.pick = { kind: 'target', ownerKey: me.openid, cardId, as: suit, count };
                room.phase = 'target';
                saveRooms(rooms);
                return compose(log, room, me);
            }
            for (let i = 0; i < count; i++) {
                if ((me.hand[cardId] ?? 0) <= 0) break;
                if (playCard(room, me, cardId, log, { as: suit })) me.playedThisTurn += 1;
                if (!me.alive) break;
                if (room.mode === 'pve' ? !hasFoes(room) : alivePlayers(room).length <= 1) break;
            }
            const ended = checkEnd(room, log);
            if (ended || room.phase === 'awaken') { saveRooms(rooms); return compose(log, room, me); }
            if (finishIfDead(room, me, log)) { saveRooms(rooms); return compose(log, room, me); }
            const zeroCostLeft = Object.keys(me.hand).some((k) => CARDS[k]?.noPlayCost && (me.hand[k] ?? 0) > 0);
            if (me.playedThisTurn >= playLimit(room, me) && !zeroCostLeft) {
                doAttack(room, log);
                if (!checkEnd(room, log) && room.phase === 'minor') endTurn(room, log);
            }
            saveRooms(rooms);
            return compose(log, room, me);
        }
        /* ---- PvE 觉醒：选择任意张手牌丢弃 ---- */
        case 'sel': case '弃': {
            if (room.phase !== 'discard' || !room.pick) return '现在没有要丢弃的牌';
            if (room.pick.ownerKey !== senderId) return '这不是你的选择';
            const a1 = (args[1] ?? '').toLowerCase();
            // 星星·逆位（PvE）：把一张手牌变成「绝望」
            if (room.pick.kind === 'corrupt') {
                if (a1 === 'cancel' || a1 === '取消') {
                    room.pick = null;
                    room.phase = 'minor';
                    log.push('取消了这次转化');
                    saveRooms(rooms);
                    return compose(log, room, me);
                }
                const cid = resolveCard(a1);
                if (!cid) return '没有这种牌';
                if ((me.hand[cid] ?? 0) <= 0) return `你手上没有${CARDS[cid].name}`;
                takeCard(me, cid, 1);
                addCard(room, me, 'despair', 1, log);
                addCard(room, me, 'despairFeel', 1, log);
                room.pick = null;
                room.phase = 'minor';
                log.push(`🖤 ${me.name} 把一张${CARDS[cid].name}变成了「绝望」，并获得 1 张「感受绝望」`);
                saveRooms(rooms);
                return compose(log, room, me);
            }
            const cfg = room.pick.cfg ?? {};
            const isConvert = room.pick.kind === 'convert';
            if (a1 === 'done' || a1 === '确认' || a1 === 'ok') {
                const sel = room.pick.sel ?? {};
                let count = 0;
                for (const n of Object.values(sel)) count += n;
                room.pick = null;
                room.phase = 'minor';
                if (isConvert) {
                    const to = cfg.to ?? 'hope';
                    if (count > 0) {
                        addCard(room, me, to, count, log);
                        log.push(`✨ ${me.name} 将 ${count} 张手牌转化为「${cardName(to)}」`);
                    } else {
                        log.push(`${me.name} 没有转化任何手牌`);
                    }
                    checkEnd(room, log);
                    saveRooms(rooms);
                    return compose(log, room, me);
                }
                if (count > 0) log.push(`🗂 ${me.name} 丢弃了 ${count} 张手牌`);
                if (cfg.atkPer) {
                    me.atkBonusThisTurn = (me.atkBonusThisTurn ?? 0) + count * cfg.atkPer;
                    log.push(`攻击力 +${count * cfg.atkPer}（本回合）`);
                }
                if (cfg.shieldPer) addShield(room, me, count * cfg.shieldPer, log);
                if (cfg.emptySlotDmg) {
                    const slots = Math.max(0, HAND_LIMIT - handTotal(me));
                    if (slots > 0) {
                        log.push(`👑 ${me.name} 有 ${slots} 个手牌空位，造成 ${slots * cfg.emptySlotDmg} 点奇迹伤害`);
                        for (const f of enemiesOf(room, me)) {
                            if (f.alive) dealDamage(room, me, f, slots * cfg.emptySlotDmg, 'miracle', log);
                        }
                    }
                }
                checkEnd(room, log);
                saveRooms(rooms);
                return compose(log, room, me);
            }
            if (a1 === 'undo' || a1 === '重置') {
                for (const [id, n] of Object.entries(room.pick.sel ?? {})) addCard(room, me, id, n, log);
                room.pick.sel = {};
                saveRooms(rooms);
                return compose(log, room, me);
            }
            const id = resolveCard(args[1]);
            if (!id) return '没有这种牌';
            if ((me.hand[id] ?? 0) <= 0) return `你手上没有${CARDS[id].name}`;
            let maxCan = me.hand[id];
            if (isConvert && cfg.max != null) {
                const already = Object.values(room.pick.sel ?? {}).reduce((a, b) => a + b, 0);
                const remain = Math.max(0, cfg.max - already);
                if (remain <= 0) return `最多只能选择 ${cfg.max} 张手牌`;
                maxCan = Math.min(maxCan, remain);
            }
            const want = clamp(Number.parseInt(args[2] ?? '1', 10) || 1, 1, maxCan);
            takeCard(me, id, want);
            room.pick.sel[id] = (room.pick.sel[id] ?? 0) + want;
            log.push(`选择了 ${want} 张${CARDS[id].name}`);
            saveRooms(rooms);
            return compose(log, room, me);
        }
        case 'skill': case '技能': {
            if (!['major', 'minor'].includes(room.phase)) return '当前阶段不能使用主动技能';
            const ch = CHAR_BY_ID.get(me.charId);
            let st = ch?.skill;
            // 模仿者：用本回合随机模仿到的技能
            if (me.passive === 'mimic') {
                const mc = me.mimicChar ? CHAR_BY_ID.get(me.mimicChar) : null;
                st = mc?.skill ?? null;
                if (!st) {
                    return mc
                        ? `本回合模仿的是「${mc.name}」，它只有被动，没有主动技能`
                        : '本回合没有模仿到角色';
                }
            }
            if (!st) return '这个角色没有主动技能';
            if (st.type === 'bite') {
                if (cur !== me) return '只能在自己回合使用';
                if (!me.beast?.alive) return '猛兽已经倒下了，无法撕咬';
                if (!me.beast.full) return '猛兽还没成长为完全体（4/3/80）';
                if (me.beast.skillCd > 0) return `撕咬冷却中，还要 ${me.beast.skillCd} 回合`;
                const biteFoe = foeOf(room, me);
                const biteDmg = room.mode === 'pve' ? 6 : 5;
                log.push(`🐺 猛兽撕咬 ${biteFoe.name}（${biteDmg} 点）`);
                me.beast.skillCd = st.cd;
                dealDamage(room, me, biteFoe, biteDmg, 'physical', log);
                addStatus(room, biteFoe, 'bleed', { stacks: 1, turns: 1 }, log);
            } else if (st.type === 'coin') {
                if (cur !== me) return '只能在自己回合使用';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                const head = Math.random() < 0.5;
                if (head) {
                    me.doubleAttack = true;
                    if (room.mode === 'pve') me.atkBonusThisTurn = (me.atkBonusThisTurn ?? 0) + 4;
                    log.push(`🪙 硬币停在正面：本回合造成的所有伤害翻倍${room.mode === 'pve' ? '，攻击力 +4' : ''}`);
                } else {
                    me.gamblerCurse = true;
                    const gift = INTUITION_MAP[pick(BASIC_SUITS)];
                    addCard(room, me, gift, 1, log);
                    log.push(`🪙 硬币停在反面：直到你下次回合开始受到的伤害 +50%，但获得了 1 张「${cardName(gift)}」`);
                }
                me.skillCd = st.cd;
            } else if (st.type === 'taunt') {
                if (cur !== me) return '只能在自己回合使用';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                const shieldGain = room.mode === 'pve' ? 10 : 8;
                addShield(room, me, shieldGain, log);
                addStatus(room, me, 'taunt', {}, log);
                const allies = room.mode === 'pve' ? alivePlayers(room).filter((x) => x !== me).length : 0;
                const redPct = Math.min(30, allies * 10);
                log.push(`🛡 ${me.name} 举盾嘲讽：获得 ${shieldGain} 点格挡${room.mode === 'pve' ? `，本回合承受所有敌人伤害${redPct ? `（队友减伤 -${redPct}%）` : ''}` : ''}`);
                me.skillCd = room.mode === 'pve' ? st.cd : (st.pvpCd ?? st.cd);
            } else if (st.type === 'mark') {
                if (cur !== me) return '只能在自己回合使用';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                const marked = foeOf(room, me);
                if (!marked || !marked.alive) return '现在没有可以标记的敌人';
                addStatus(room, marked, 'vuln', { turns: 1 }, log);
                room.turn.playBonus += 1;
                log.push(`🎯 ${me.name} 标记了「${marked.name}」：脆弱 1 回合，本回合出牌数 +1`);
                me.skillCd = room.mode === 'pve' ? st.cd : (st.pvpCd ?? st.cd);
            } else if (st.type === 'reroll') {
                if (cur !== me) return '只能在自己回合使用';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                me.peekId = rnd(MAJORS.length);
                room.turn.playBonus += 1;
                log.push(`🎭 ${me.name} 的「戏谑」：下一张大牌完全重抽（1/22），本回合出牌数 +1`);
                me.skillCd = st.cd;
            } else if (st.type === 'warcry') {
                if (room.mode !== 'pve') return '「战吼」只在 PvE 可用';
                if (cur !== me) return '只能在自己回合使用';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                addStatus(room, me, 'strength', { stacks: 1 }, log);
                log.push(`📣 ${me.name} 的战吼：获得 1 层「力量」`);
                me.skillCd = st.cd;
            } else if (st.type === 'transmute') {
                if (cur !== me) return '只能在自己回合使用';
                if (room.phase !== 'major') return '「炼成」要在抽到大牌时使用';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                log.push(`⚗️ ${me.name} 把【${MAJOR_BY_ID.get(room.major.id).name}】炼成 4 张随机小牌`);
                for (let i = 0; i < 4; i++) addCard(room, me, pick(BASIC_SUITS), 1, log);
                me.skillCd = st.cd;
                room.major.side = 'transmuted';
                if (!['choice', 'discard', 'target', 'suit'].includes(room.phase)) room.phase = 'minor';
            } else if (st.type === 'both') {
                if (cur !== me) return '只能在自己回合使用技能';
                if (room.phase !== 'major') return '解读者要在使用大牌时发动';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                const card = majorView(room, room.major.id);
                recordUsedMajor(me, card.id);
                log.push(`📖 ${me.name} 解读【${card.name}${card.awakened ? '·觉醒' : ''}】正逆双位`);
                resolveOps(room, me, [...card.up, ...card.rev], log);
                me.skillCd = st.cd;
                room.major.side = 'both';
                if (!['choice', 'discard', 'target', 'suit'].includes(room.phase)) room.phase = 'minor';
            } else if (st.type === 'buy') {
                if (cur !== me) return '只能在自己回合交易';
                if (room.phase !== 'minor') return '交易只能在出牌阶段进行';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                if (!me.trade) me.trade = { value: 0, picked: [] };
                const pickId = resolveCard(args[1]);
                if (!pickId) return renderTrade(me);
                if (!['sword', 'cup', 'coin', 'wand'].includes(pickId)) {
                    return '只能用基础卡牌（宝剑 / 圣杯 / 星币 / 权杖）交易';
                }
                if ((me.hand[pickId] ?? 0) <= 0) return `你手上没有${CARDS[pickId].name}`;
                takeCard(me, pickId, 1);
                me.trade.value += CARDS[pickId].value;
                me.trade.picked.push(pickId);
                log.push(`💰 ${me.name} 交出 1 张${CARDS[pickId].name}（价值 ${CARDS[pickId].value}，累计 ${me.trade.value}/3）`);
                if (me.trade.value >= 3) {
                    addCard(room, me, 'pistol', 1, log);
                    log.push('🔫 凑够 3 点价值，换得一把手枪');
                    me.trade = null;
                    me.skillCd = st.cd;
                }
            } else if (st.type === 'breath') {
                if (cur !== me) return '只能在自己回合使用技能';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                const foe = foeOf(room, me);
                const cnt = handTotal(foe);
                foe.hand = {};
                const dmg = Math.max(0, 15 - cnt);
                log.push(`🔥 ${me.name} 恶魔吐息：摧毁 ${foe.name} ${cnt} 张手牌，造成 ${dmg} 点伤害`);
                if (dmg > 0) dealDamage(room, me, foe, dmg, 'miracle', log, { ignoreDef: true });
                me.skillCd = st.cd;
            } else if (st.type === 'divine') {
                if (cur !== me) return '只能在自己回合使用';
                if (me.usedOnce) return '圣女的效果一局只能使用一次';
                const pool = me.usedMajors ?? [];
                if (!pool.length) return '本场战斗中你还没有使用过塔罗牌，无法发动神启';
                if (!me.divine) me.divine = { step: 'card' };
                const a1 = (args[1] ?? '').toLowerCase();
                if (a1 === 'reset' || a1 === '重选') {
                    me.divine = { step: 'card' };
                    saveRooms(rooms);
                    return renderDivineCard(me);
                }
                if (me.divine.step === 'card') {
                    const id = Number.parseInt(a1, 10);
                    if (!pool.includes(id)) return renderDivineCard(me);
                    me.divine = { step: 'side', id };
                    saveRooms(rooms);
                    return renderDivineSide(room, id);
                }
                if (a1 !== 'u' && a1 !== 'r') return renderDivineSide(room, me.divine.id);
                const card = majorView(room, me.divine.id);
                const ops = a1 === 'u' ? card.up : card.rev;
                log.push(`✨ ${me.name} 的神启：【${card.name}${card.awakened ? '·觉醒' : ''}·${a1 === 'u' ? '正位' : '逆位'}】`);
                if (!ops.length) log.push('这张牌尚未实装，空过');
                resolveOps(room, me, ops, log);
                me.usedOnce = true;
                me.divine = null;
            } else if (st.type === 'purify') {
                if (cur !== me) return '只能在自己回合使用';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                const before = me.statuses.length;
                me.statuses = me.statuses.filter((s) => STATUS[s.key]?.kind !== 'debuff' || STATUS[s.key]?.permanent);
                const cleared = before - me.statuses.length;
                log.push(cleared
                    ? `🧹 ${me.name} 净化了 ${cleared} 个负面效果`
                    : `${me.name} 身上没有可净化的负面效果`);
                me.skillCd = st.cd;
            } else if (st.type === 'doom') {
                // 堕落天使：对自己造成攻击力 50%（向下取整）的奇迹伤害，对敌人造成 2 倍攻击力的奇迹伤害（先打自己）
                if (cur !== me) return '只能在自己回合使用';
                if (me.skillCd > 0) return `技能冷却中，还要 ${me.skillCd} 回合`;
                const n = fallenAtk(me);
                const selfDmg = Math.floor(n * 0.5);
                log.push(`😈 ${me.name} 的「堕落之力」：自身受 ${selfDmg} 点、敌人受 ${n * 2} 点奇迹伤害`);
                if (selfDmg > 0) dealDamage(room, me, me, selfDmg, 'miracle', log);
                if (me.alive) dealDamage(room, me, foeOf(room, me), n * 2, 'miracle', log);
                me.skillCd = st.cd;
            }
            if (finishIfDead(room, me, log)) { saveRooms(rooms); return compose(log, room, me); }
            const endedSkill = checkEnd(room, log);
            if (!endedSkill && room.turn.skipPhase && !['choice', 'discard', 'target', 'suit', 'awaken', 'ended'].includes(room.phase)) {
                log.push('⏭ 跳过出牌与攻击阶段');
                endTurn(room, log);
            }
            saveRooms(rooms);
            return compose(log, room, me);
        }
        case 'deal': case '交易': {
            if (!['major', 'minor'].includes(room.phase)) return '当前阶段不能进行恶魔交易';
            if (cur !== me) return '只能在自己回合进行恶魔交易';
            const a1 = (args[1] ?? '').toLowerCase();
            if (!me.market) {
                if ((me.devilDeals ?? 0) <= 0) return '你还没有恶魔交易的机会';
                me.devilDeals -= 1;
                // 80% 开 1 格，20% 开 2 格
                const slots = Math.random() < 0.8 ? 1 : 2;
                const odds = dealOdds();
                const list = [];
                for (let i = 0; i < slots; i++) {
                    const card = Math.random() < odds.contract ? 'contract' : pick(DEAL_POOL);
                    list.push({ card, cost: DEAL_COST[card] ?? 6, sold: false });
                }
                me.market = { slots: list };
                saveRooms(rooms);
                return renderMarket(me);
            }
            if (a1 === 'exit' || a1 === '离开' || a1 === 'q') {
                me.market = null;
                saveRooms(rooms);
                return '😈 你退出了恶魔交易';
            }
            const n = Number.parseInt(a1, 10);
            if (!(n >= 1 && n <= me.market.slots.length)) return renderMarket(me);
            const slot = me.market.slots[n - 1];
            if (slot.sold) return '这个位置已经被兑换过了';
            if (me.hp <= slot.cost) return `生命不足（这张卡要 ${slot.cost} 点）`;
            me.hp -= slot.cost;
            slot.sold = true;
            log.push(`😈 ${me.name} 支付 ${slot.cost} 点生命，换得「${cardName(slot.card)}」`);
            addCard(room, me, slot.card, 1, log);
            if (me.market.slots.every((s) => s.sold)) {
                me.market = null;
                log.push('所有卡牌已兑换完，交易结束');
            }
            checkEnd(room, log);
            saveRooms(rooms);
            return compose(log, room, me);
        }
        case 'pour': case '炼': {
            if (!['major', 'minor'].includes(room.phase)) return '当前阶段不能炼化';
            if (cur !== me) return '只能在自己回合炼化';
            if (!me.cupConvert) return '现在没有可炼化的圣杯';
            const n = Number.parseInt(args[1] ?? '', 10);
            const max = Math.min(me.cupConvert.max, me.hand.cup ?? 0);
            if (!(n >= 1 && n <= max)) return `用法：/tarot pour <1-${max}>`;
            takeCard(me, 'cup', n);
            addCard(room, me, 'potion', n, log);
            me.cupConvert = null;
            log.push(`🧪 ${me.name} 把 ${n} 张圣杯炼成了 ${n} 瓶化合物`);
            checkEnd(room, log);
            saveRooms(rooms);
            return compose(log, room, me);
        }
        case 'giveup': case '认输': {
            if (room.phase === 'ended') return '这一局已经结束了';
            if (room.phase === 'waiting' || room.phase === 'char') return '对局还没开始，无法认输';
            if (!me.alive) return '你已经出局了，不用再认输';
            me.alive = false; me.hp = 0;
            if (room.pick?.ownerKey === me.openid) room.pick = null;
            if (room.wheel?.ownerKey === me.openid) room.wheel = null;
            log.push(`🏳️ ${me.name} 认输`);
            if (checkEnd(room, log)) { saveRooms(rooms); return compose(log, room, me); }
            if (room.phase === 'awaken') {
                const alive = alivePlayers(room);
                const picked = alive.filter((p) => room.pve?.picks?.[p.openid] != null);
                if (alive.length > 0 && picked.length >= alive.length) {
                    const counts = {};
                    for (const p of picked) {
                        const k = room.pve.picks[p.openid];
                        counts[k] = (counts[k] ?? 0) + 1;
                    }
                    const max = Math.max(...Object.values(counts));
                    const top = Object.keys(counts).filter((k) => counts[k] === max).map(Number);
                    const chosen = top[rnd(top.length)];
                    room.pve.awakened = [...(room.pve.awakened ?? []), chosen];
                    log.push(`✨ **团队觉醒：${MAJOR_BY_ID.get(chosen).name}**（${max}/${picked.length} 票）`);
                    if (top.length > 1) log.push('　（票数相同，随机选出）');
                    beginNextStage(room, log);
                }
                saveRooms(rooms);
                return compose(log, room, me);
            }
            // 只有「轮到的人」认输才推进回合；其他人认输不能跳过当前回合
            if (current(room) === me) {
                if (room.turn.extraTurnAfter) {
                    room.turn.extraTurnAfter = false;
                    log.push('🔁 额外回合作废');
                }
                if (afterTurn(room, log)) beginTurn(room, log);
            }
            saveRooms(rooms);
            return compose(log, room, me);
        }
        case 'panel': case '指令面板': {
            const allowed = config?.access?.c2cAllow ?? [];
            if (!allowed.includes(senderId)) return '只有白名单用户可以配置指令面板';
            try {
                const lines = await syncPanels(cmdCtx.bot);
                return ['**📋 指令面板已同步**', ...lines, '', '在会话里 @我 后输入 `/`，就能看到指令列表'].join('\n');
            } catch (err) {
                logger?.warn?.(`im-qqbot: tarot panel failed: ${err?.message ?? err}`);
                return `配置指令面板失败：${err?.message ?? err}`;
            }
        }
        case 'status': case '状态': case '': {
            return renderBoard(room, me);
        }
        default:
            return '未知指令。可用：create / pve / join / start / char / info / help / a / r / p / done / pick / skill / deal / card / status / panel / giveup / awk / target / as / sel';
    }
}

/* ---------------- 网页房主踢人 ---------------- */
/**
 * 把一位玩家强制移出对局（网页端房主专用；QQ 端没有入口）。
 *
 * - 等待开局：直接删掉座位，房间空了就删房
 * - 选角色：删掉座位；剩下的人如果都选完了就正常开局，只剩 1 人则直接结算
 * - 进行中：标记出局；轮到他时接着推进回合（额外回合标记也会清掉）
 *
 * 返回 { ok, message?, log? }
 */
export function kickPlayer(code, openid) {
    const key = `group:${code}`;
    const rooms = loadRooms();
    const room = rooms[key];
    if (!room) return { ok: false, message: '房间不存在' };
    if (room.phase === 'ended') return { ok: false, message: '这一局已经结束了' };
    const idx = room.players.findIndex((p) => p.openid === openid);
    if (idx < 0) return { ok: false, message: '这个玩家不在房间里' };
    const target = room.players[idx];
    const log = [];

    if (room.phase === 'waiting') {
        room.players.splice(idx, 1);
        log.push(`🚪 ${target.name} 被房主移出了房间`);
        if (room.players.length === 0) delete rooms[key];
        saveRooms(rooms);
        return { ok: true, log, removed: true };
    }

    if (room.phase === 'char') {
        const wasTurn = idx < room.turnIndex ? 0 : (idx === room.turnIndex ? 1 : 2);
        room.players.splice(idx, 1);
        log.push(`🚪 ${target.name} 被房主移出了对局`);
        if (room.mode === 'pve' ? room.players.length < 1 : room.players.length < 2) {
            room.phase = 'ended';
            room.winner = room.mode === 'pve' ? null : (room.players[0]?.name ?? null);
            if (room.mode === 'pve') room.pve = { ...room.pve, won: false };
        } else {
            if (wasTurn === 0) room.turnIndex -= 1;
            // 删掉的正好是先手位：下标指向了后一位，越界就绕回 0
            if (room.turnIndex >= room.players.length) room.turnIndex %= room.players.length;
            if (room.players.every((p) => p.charId)) {
                room.round = 1;
                if (room.mode === 'pve') {
                    room.pve = {
                        ...room.pve, stageIndex: 0, cleared: 0, awakened: [], picks: {},
                        target: 0, active: true,
                    };
                    spawnStage(room, log);
                }
                beginTurn(room, log);
            }
        }
        saveRooms(rooms);
        return { ok: true, log, removed: true };
    }

    // 进行中
    if (!target.alive) return { ok: false, message: `${target.name} 已经出局了` };
    target.alive = false;
    target.hp = 0;
    if (room.pick?.ownerKey === target.openid) room.pick = null;
    if (room.wheel?.ownerKey === target.openid) room.wheel = null;
    log.push(`🚪 ${target.name} 被房主移出了对局`);
    if (checkEnd(room, log)) {
        saveRooms(rooms);
        pendingImage = null;
        return { ok: true, log };
    }
    if (room.phase === 'awaken') {
        const alive = alivePlayers(room);
        const picked = alive.filter((p) => room.pve?.picks?.[p.openid] != null);
        if (alive.length > 0 && picked.length >= alive.length) {
            const counts = {};
            for (const p of picked) {
                const k = room.pve.picks[p.openid];
                counts[k] = (counts[k] ?? 0) + 1;
            }
            const max = Math.max(...Object.values(counts));
            const top = Object.keys(counts).filter((k) => counts[k] === max).map(Number);
            const chosen = top[rnd(top.length)];
            room.pve.awakened = [...(room.pve.awakened ?? []), chosen];
            log.push(`✨ **团队觉醒：${MAJOR_BY_ID.get(chosen).name}**（${max}/${picked.length} 票）`);
            if (top.length > 1) log.push('　（票数相同，随机选出）');
            beginNextStage(room, log);
        }
        saveRooms(rooms);
        pendingImage = null;
        return { ok: true, log };
    }
    if (room.players[room.turnIndex] === target) {
        room.turn.extraTurnAfter = false;   // 别让死人拿额外回合
        endTurn(room, log);                 // 内部会 advanceTurn + beginTurn
    }
    saveRooms(rooms);
    pendingImage = null;
    return { ok: true, log };
}

/* ---------------- 命令导出 ---------------- */
export function tarotCommand({ config, logger }) {
    return {
        name: 'tarot',
        category: 'qqbot',
        scope: 'all',
        description: '塔罗对战（2~4 人，本地计算，不消耗 token）',
        usage: [
            '/tarot create | join | start | char [p1..]',
            '/tarot a（正位）| r（逆位）',
            '/tarot p <牌> [张数] ，打完 /tarot done',
            '/tarot pick 1|2|3 / skill / deal / card / status / giveup',
            '/tarot panel（管理者）同步 QQ 指令面板',
        ].join('\n'),
        handler: async (cmdCtx) => {
            let text;
            try {
                text = await handle(cmdCtx, config, logger);
            } catch (err) {
                logger?.warn?.(`im-qqbot: tarot error: ${err?.stack ?? err?.message ?? err}`);
                text = `⚠️ 出错了：${err?.message ?? err}`;
            }
            const imgId = pendingImage;
            pendingImage = null;
            if (imgId != null) {
                try {
                    const ref = await imageRef(cmdCtx.bot, imgId);
                    if (ref) {
                        const sep = '\n———\n';
                        text = text.includes(sep) ? text.replace(sep, `${sep}${ref}\n`) : `${ref}\n${text}`;
                    }
                } catch (err) {
                    logger?.warn?.(`im-qqbot: tarot image upload failed: ${err?.message ?? err}`);
                }
            }
            try {
                await cmdCtx.bot.sendMarkdown(cmdCtx.replyTarget, text);
            } catch (err) {
                logger?.warn?.(`im-qqbot: tarot markdown failed, fallback: ${err?.message ?? err}`);
                try { await cmdCtx.bot.sendText(cmdCtx.replyTarget, stripTags(text)); } catch { /* ignore */ }
            }
            return { kind: 'noop' };
        },
    };
}
