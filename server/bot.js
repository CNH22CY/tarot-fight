/**
 * 人机对手「命运人偶」
 *
 * 设计：
 *  - 机器人就是一个普通玩家（token 形如 `bot-<房间码>`），走和真人完全相同的引擎命令层，
 *    所以规则、合法性、冷却全由引擎把关，这里只负责「决定下一步做什么」。
 *  - 决策用贪心：给大牌正逆位的 ops 和每张手牌打分，选当前局面下收益最高的那个。
 *  - 每次只做一个动作，然后重新排一次队，避免长同步链；动作之间有 ~1 秒延迟，看起来像在思考。
 *  - 看的是 buildState 给它的「玩家视角」，所以盲人看不到牌、轮盘看不清，它也一样受限。
 */
import crypto from 'node:crypto';
import { readRoom, buildState, runEngine, withRoomLock, cloneRoom, dropRoom } from './adapter.js';
import { CARDS, STATUS, MAJOR_BY_ID, majorVariant } from './engine/tarot-data.js';
import { tutorialBotAction } from './tutorial.js';

export const BOT_PREFIX = 'bot-';
export const BOT_NAME = '命运人偶';
/** 生成不可预测的人机 token（保留 bot- 前缀以便识别） */
export const botTokenOf = () => `${BOT_PREFIX}${crypto.randomBytes(12).toString('hex')}`;
export const isBotToken = (t) => typeof t === 'string' && t.startsWith(BOT_PREFIX);

/** 三档难度：easy 乱打 / normal 贪心 / hard 前瞻模拟 */
export const LEVELS = ['easy', 'normal', 'hard'];
export const levelOf = (room) => (LEVELS.includes(room?.botLevel) ? room.botLevel : 'normal');
const DEBUG = process.env.BOT_DEBUG === '1';

/** 动作之间的等待（毫秒）。测试时用 BOT_DELAY_MS=0 关掉。 */
const DELAY = Number(process.env.BOT_DELAY_MS ?? 900);

let actHook = null;
const timers = new Map();
const busy = new Set();
const guards = new Map();

/** server.js 启动时注入「执行一条引擎命令」的函数 */
export function initBot({ act }) {
    actHook = act;
}

/** 房间有变化后调用：如果轮到机器人，就排一次动作 */
export function scheduleBot(code) {
    if (!actHook) return;
    if (timers.has(code)) return;
    const room = readRoom(code);
    if (!room || room.phase === 'ended') return;
    if (!room.players.some((p) => isBotToken(p.openid))) return;
    const baseWait = room.tutorial ? Math.min(DELAY, 420) : DELAY;
    const wait = baseWait > 0 ? baseWait + Math.random() * (room.tutorial ? 120 : 350) : 0;
    const timer = setTimeout(() => {
        timers.delete(code);
        botTick(code).catch((err) => {
            if (DEBUG) console.log('[bot] tick error:', err?.stack ?? err);
        });
    }, wait);
    if (typeof timer.unref === 'function') timer.unref();
    timers.set(code, timer);
}

/** 房间被回收时清掉残留的定时器 */
export function forgetBot(code) {
    const t = timers.get(code);
    if (t) clearTimeout(t);
    timers.delete(code);
    guards.delete(code);
}

/** 当前该由哪个人机行动（PvE 可以多个，PvP 只有一个） */
function actingBot(room) {
    const bots = room.players.filter((p) => isBotToken(p.openid));
    if (!bots.length) return null;
    if (room.phase === 'awaken') {
        return bots.find((b) => b.alive && room.pve?.picks?.[b.openid] == null) ?? null;
    }
    if (['target', 'suit', 'discard'].includes(room.phase) && room.pick) {
        return bots.find((b) => b.openid === room.pick.ownerKey && b.alive) ?? null;
    }
    if (room.phase === 'char') {
        const n = room.players.length;
        const order = [];
        for (let k = 0; k < n; k++) order.push(room.players[(room.turnIndex + k) % n]);
        const waiting = order.reverse().find((p) => !p.charId) ?? null;
        return waiting && isBotToken(waiting.openid) ? waiting : null;
    }
    if (['major', 'minor', 'choice'].includes(room.phase)) {
        const cur = room.players[room.turnIndex];
        return cur && cur.alive && isBotToken(cur.openid) ? cur : null;
    }
    return null;
}

async function botTick(code) {
    if (busy.has(code)) return;
    busy.add(code);
    try {
        const room = readRoom(code);
        if (!room || room.phase === 'ended') { guards.delete(code); return; }
        const bot = actingBot(room);
        if (!bot) return;

        const st = await buildState(code, bot.openid);
        if (!st) return;
        if (DEBUG) console.log(`[bot] tick ${code} phase=${st.phase} turn=${st.currentSeat} me=${st.you?.seat} lv=${levelOf(room)}`);

        // 同一个回合最多动 30 次，防止任何意外死循环；触顶时发送兜底结束指令，避免房间卡死
        const key = `${st.phase}:${st.round}:${st.currentSeat}`;
        const g = guards.get(code);
        if (!g || g.key !== key) guards.set(code, { key, n: 0 });
        else if (g.n++ > 30) {
            if (DEBUG) console.log('[bot] guard hit, sending fallback');
            guards.delete(code);
            const fallback = st.phase === 'minor' ? ['done']
                : st.phase === 'discard' ? (st.pick?.kind === 'corrupt' ? ['sel', 'cancel'] : ['sel', 'done'])
                : st.phase === 'target' ? ['t', 'cancel']
                : st.phase === 'suit' ? ['as', 'cancel']
                : st.phase === 'major' ? ['a']
                : null;
            if (fallback) {
                await actHook(code, bot.openid, fallback);
                scheduleBot(code);
            }
            return;
        }

        const args = room.tutorial
            ? tutorialBotAction(room, st, bot.openid)
            : await decide(code, st, levelOf(room), bot.openid);
        if (!args) { if (DEBUG) console.log('[bot] decide → null'); return; }
        if (DEBUG) console.log(`[bot] act ${args.join(' ')}`);

        const r = await actHook(code, bot.openid, args);
        if (r?.error) return;
        // 动作被引擎拒了：出牌阶段就兜底结束出牌，别卡住
        if (r?.notice && st.phase === 'minor' && args[0] !== 'done') {
            await actHook(code, bot.openid, ['done']);
        }
        scheduleBot(code);
    } finally {
        busy.delete(code);
    }
}

/* ---------------- 决策 ---------------- */

async function decide(code, st, level, token) {
    const me = st.you?.isPlayer ? st.players[st.you.seat - 1] : null;
    if (!me || !me.alive) return null;
    const mySeat = st.you.seat;

    if (st.phase === 'char') {
        if (!st.charStage?.isMyPick) return null;
        return ['char', pickChar(st)];
    }
    if (st.phase === 'awaken') {
        if (!st.awaken?.isMine) return null;
        return ['awk', String(pickAwaken(st))];
    }
    if (st.phase === 'target') {
        if (!st.pick?.isMine) return null;
        return ['t', String(pickTarget(st))];
    }
    if (st.phase === 'suit') {
        if (!st.pick?.isMine) return null;
        return ['as', pickSuit(st, me)];
    }
    if (st.phase === 'discard') {
        if (!st.pick?.isMine) return null;
        return discardStep(st, me);
    }
    if (st.phase === 'major') {
        if (st.currentSeat !== mySeat) return null;
        // 大牌被遮蔽（盲人/迷雾）时不走前瞻模拟，避免困难人机通过克隆房间偷看真实牌面
        if (level === 'hard' && !st.major?.hidden) return hardPick(code, st, me, token);
        const sk = botSkill(st, me);
        if (sk) return sk;
        return level === 'easy' ? [Math.random() < 0.5 ? 'a' : 'r'] : [pickSide(st, me)];
    }
    if (st.phase === 'choice') {
        if (!st.wheel?.isMine) return null;
        const wheelHidden = (st.wheel?.cards ?? []).every((c) => c.hidden);
        if (level === 'hard' && !wheelHidden) return hardPick(code, st, me, token);
        return ['pick', String(pickWheel(st, me))];
    }
    if (st.phase === 'minor') {
        if (st.currentSeat !== mySeat) return null;
        // 多怪战先切到最优集火目标（破盾蓄力 Boss / 辅助怪 / 裂隙发条 / 避开反震）
        const focusPos = preferredFoeTarget(st);
        if (focusPos != null) return ['target', String(focusPos)];
        // PvE 手里有圣杯/权杖且队友明显比自己更残血时，先切支援目标
        const allySeat = preferredAllyTarget(st, me);
        if (allySeat != null) return ['ally', String(allySeat)];
        if (level === 'hard') return hardPick(code, st, me, token);
        const sk = botSkill(st, me);
        if (sk) return sk;
        if (level === 'easy') return easyPlay(st, me);
        return pickPlay(st, me);
    }
    return null;
}

/* ---------- PvE 专用选择 ---------- */

/** 觉醒投票：按团队收益的固定偏好挑一张（覆盖 14 张可觉醒牌） */
const AWAKEN_PREF = [19, 6, 3, 2, 8, 4, 13, 1, 20, 11, 17, 0, 21, 10];
function pickAwaken(st) {
    const ids = (st.awaken?.options ?? []).map((o) => o.id);
    for (const id of AWAKEN_PREF) if (ids.includes(id)) return id;
    return ids[0] ?? 0;
}

/** PvE 多怪时的智能集火目标：蓄力有盾 Boss > 裂隙发条/调音师 > 避开齿轮反震 > 低血目标 */
function preferredFoeTarget(st) {
    if (st.mode !== 'pve') return null;
    const alive = (st.foes ?? []).filter((f) => f.alive);
    if (alive.length <= 1) return null;
    const scoreFoe = (f) => {
        let s = 0;
        const hasCharge = (f.statuses ?? []).some((x) => x.key === 'clockCharge');
        if (hasCharge && (f.shield ?? 0) > 0) s += 100;
        if (f.id === 'riftgear' || f.id === 'tuner') s += 50;
        if ((f.statuses ?? []).some((x) => x.key === 'thorns')) s -= 30;
        s -= (f.hp ?? 0) * 0.2;
        return s;
    };
    const best = alive.slice().sort((a, b) => scoreFoe(b) - scoreFoe(a))[0];
    if (!best) return null;
    const curTarget = alive.find((f) => f.i === st.pve?.target) ?? alive[0];
    if (!curTarget || best.i === curTarget.i) return null;
    return alive.findIndex((f) => f.i === best.i) + 1;
}

/** PvE 支援目标选择：手里有圣杯/权杖且某队友明显比自己更残血时切过去 */
function preferredAllyTarget(st, me) {
    if (st.mode !== 'pve' || !me?.alive) return null;
    const hasSupport = (me.hand?.cup ?? 0) > 0 || (me.hand?.wand ?? 0) > 0
        || (me.hand?.iCup ?? 0) > 0 || (me.hand?.iWand ?? 0) > 0;
    if (!hasSupport) return null;
    const allies = (st.players ?? []).filter((p) => p.alive);
    if (allies.length <= 1) return null;
    const myRatio = me.hp / Math.max(1, me.maxHp);
    const injured = allies
        .filter((p) => p.seat !== me.seat)
        .sort((a, b) => (a.hp / Math.max(1, a.maxHp)) - (b.hp / Math.max(1, b.maxHp)))[0];
    const wantSeat = (injured && (injured.hp / Math.max(1, injured.maxHp)) < 0.55 && myRatio > 0.65)
        ? injured.seat
        : me.seat;
    const curSeat = me.allySeat ?? me.seat;
    return wantSeat !== curSeat ? wantSeat : null;
}

/** 圣杯 / 权杖给谁：优先给血量比例最低的队友（救急）；太阳净化挑状态最多的 */
function pickTarget(st) {
    const opts = st.pick?.options ?? [];
    if (!opts.length) return st.you.seat;
    const kind = st.pick?.kind;
    if (kind === 'purge') {
        const players = st.players ?? [];
        if (st.pick.side === 'enemy') {
            return opts.slice().sort((a, b) => (b.statuses?.length ?? 0) - (a.statuses?.length ?? 0))[0].seat;
        }
        const debuffCount = (seat) => (players[seat - 1]?.statuses ?? [])
            .filter((s) => s.kind === 'debuff').length;
        return opts.slice().sort((a, b) => debuffCount(b.seat) - debuffCount(a.seat))[0].seat;
    }
    const cardId = st.pick?.as ?? st.pick?.cardId;
    if (cardId === 'wand' || cardId === 'cup') {
        return opts.slice().sort((a, b) =>
            (a.hp / Math.max(1, a.maxHp)) - (b.hp / Math.max(1, b.maxHp)))[0].seat;
    }
    return st.you.seat;
}

/** 魔术师逆位：这张牌当什么用 */
function pickSuit(st, me) {
    const coins = me.hand?.coin ?? 0;
    const coinsTotal = me.coinsTotal ?? st.priv?.coinsTotal ?? 0;
    const missing = Math.max(0, me.maxHp - me.hp);
    const options = [
        { s: 'sword', v: 3 + (me.atkEff ?? me.atk) * 0.4 },
        { s: 'coin', v: 1 + 2 * Math.floor(coinsTotal / 2) + coins * 0.3 },
        { s: 'cup', v: Math.min(2, missing) * 1.4 + (me.beast?.alive ? 1.5 : 0) },
        { s: 'wand', v: 3 * 1.1 },
    ];
    options.sort((a, b) => b.v - a.v);
    return options[0].s;
}

/** 觉醒弃牌 / 星星正逆位转化：按配置挑价值最低的牌 */
function discardStep(st, me) {
    if (st.pick?.kind === 'corrupt') {
        const foe = primaryFoe(st);
        const ids = Object.entries(me.hand ?? {})
            .filter(([id, n]) => n > 0 && CARDS[id] && !CARDS[id].unplayable)
            .sort((a, b) => scoreCard(a[0], st, me, foe) - scoreCard(b[0], st, me, foe));
        return ids.length ? ['sel', ids[0][0], '1'] : ['sel', 'cancel'];
    }
    const cfg = st.pick?.cfg ?? {};
    const sel = st.pick?.selected ?? {};
    let count = 0;
    for (const n of Object.values(sel)) count += n;
    if (st.pick?.kind === 'convert') {
        const cap = cfg.max ?? 6;
        const to = cfg.to ?? 'hope';
        if (count < cap) {
            const foe = primaryFoe(st);
            const ids = Object.entries(me.hand ?? {})
                .filter(([id, n]) => n > 0 && id !== to && id !== 'pistol' && id !== 'guard' && CARDS[id])
                .sort((a, b) => scoreCard(a[0], st, me, foe) - scoreCard(b[0], st, me, foe));
            if (ids.length) return ['sel', ids[0][0], '1'];
        }
        return ['sel', 'done'];
    }
    const want = cfg.atkPer ? 3 : cfg.shieldPer ? 4 : 0;
    if (count < want) {
        const foe = primaryFoe(st);
        const ids = Object.entries(me.hand ?? {})
            .filter(([id, n]) => n > 0 && CARDS[id])
            .sort((a, b) => scoreCard(a[0], st, me, foe) - scoreCard(b[0], st, me, foe));
        if (ids.length) return ['sel', ids[0][0], '1'];
    }
    return ['sel', 'done'];
}

/* ---------- 简单难度：随便打 ---------- */

function easyPlay(st, me) {
    const info = st.turnInfo ?? { played: 0, limit: 0 };
    const playable = Object.entries(me.hand ?? {})
        .filter(([id, n]) => n > 0 && CARDS[id] && !CARDS[id].unplayable
            && (CARDS[id].noPlayCost || info.played + 1 <= info.limit))
        .map(([id]) => id);
    if (playable.length && Math.random() < 0.7) {
        return ['p', playable[Math.floor(Math.random() * playable.length)], '1'];
    }
    return ['done'];
}

/* ---------- 选角色 ---------- */

/** 全部角色表（含隐藏角色），由 server.js 启动时注入 */
let CHARS = [];
export function primeBotChars(characters) {
    CHARS = characters;
}
const findChar = (id) => CHARS.find((c) => c.id === id) ?? null;

function pickChar(st) {
    const taken = new Set(st.players.map((p) => p.charId).filter(Boolean));
    const selectable = CHARS.filter((c) => !c.hidden).map((c) => c.id);
    const pool = selectable.filter((id) => !taken.has(id));
    const list = pool.length ? pool : selectable;
    return list[Math.floor(Math.random() * list.length)];
}

/** 读取大牌在当前模式（PvE / 觉醒）下的实际效果 */
function cardOpsFor(st, cardId) {
    const card = MAJOR_BY_ID.get(cardId);
    if (!card) return null;
    const awakened = (st.pve?.awakened ?? []).some((m) => m.id === cardId);
    return majorVariant(card, { pve: st.mode === 'pve', awakened });
}

/* ---------- 大牌正逆位 ---------- */

function pickSide(st, me) {
    // 看不见牌就凭感觉（和盲人玩家一样）
    if (st.major?.hidden) return Math.random() < 0.5 ? 'a' : 'r';
    const v = cardOpsFor(st, st.major?.id);
    if (!v) return 'a';
    const foe = primaryFoe(st);
    const up = evalOps(v.up, st, me, foe);
    const rev = evalOps(v.rev, st, me, foe);
    if (Math.abs(up - rev) < 0.5) return Math.random() < 0.5 ? 'a' : 'r';
    return up >= rev ? 'a' : 'r';
}

/* ---------- 命运之轮 ---------- */

function pickWheel(st, me) {
    const cards = st.wheel?.cards ?? [];
    if (!cards.length) return 1;
    if (cards.every((c) => c.hidden)) {
        // 盲人：看不见，只能瞎选
        return 1 + Math.floor(Math.random() * cards.length);
    }
    const foe = primaryFoe(st);
    let best = 1;
    let bestV = -Infinity;
    for (const c of cards) {
        const mv = cardOpsFor(st, c.id);
        if (!mv) continue;
        const ops = st.wheel.side === 'up' ? mv.up : mv.rev;
        const v = evalOps(ops, st, me, foe);
        if (v > bestV) { bestV = v; best = c.n; }
    }
    return best;
}

/* ---------- 出牌 ---------- */

function pickPlay(st, me) {
    const info = st.turnInfo ?? { played: 0, limit: 0 };
    const foe = primaryFoe(st);
    let best = null;
    let bestV = 0;
    for (const [id, n] of Object.entries(me.hand)) {
        if (!n || n <= 0) continue;
        const c = CARDS[id];
        if (!c || c.unplayable) continue;
        const cost = c.noPlayCost ? 0 : 1;
        if (cost > 0 && info.played + cost > info.limit) continue;
        const v = scoreCard(id, st, me, foe);
        if (v > bestV) { bestV = v; best = id; }
    }
    // 收益太低就留着牌（比如满血喝圣杯）
    if (!best || bestV < 1.6) return ['done'];
    return ['p', best, '1'];
}

function scoreCard(id, st, me, foe) {
    const c = CARDS[id];
    const missing = Math.max(0, me.maxHp - me.hp);
    const shield = foe?.shield ?? 0;
    let v;
    switch (id) {
        case 'sword': v = Math.max(0.5, 3 - shield * 0.5); break;
        case 'cup':
            v = Math.min(2, missing) * 1.2;
            if (me.beast?.alive) v = Math.min(2, me.beast.maxHp - me.beast.hp) * 1.2;
            break;
        case 'wand': v = 3 * 1.15; break;
        case 'coin': v = 1 + (st.priv?.coinBonus ?? st.priv?.coinsTotal ?? 0); break;
        case 'pistol': v = 9; break;
        case 'hope': v = 2 + 1.1 + 1.5 + Math.min(1, missing) * 1.2; break;
        case 'justice': v = 4.5; break;
        case 'potion': v = 5; break;
        case 'gaze': v = me.hp > 30 ? 4 : 1; break;
        case 'blood': v = me.hp > 25 ? 5 : 2; break;
        case 'despairFeel': v = st.mode === 'pve' && me.hp > 20 ? 6 : 0; break;
        case 'iSword': v = Math.max(0.5, 3 - shield * 0.5) + 1.2; break;
        case 'iCup': v = (me.beast?.alive ? Math.min(2, me.beast.maxHp - me.beast.hp) : Math.min(2, missing)) * 1.2 + 1.2; break;
        case 'iCoin': v = 1 + (st.priv?.coinBonus ?? st.priv?.coinsTotal ?? 0) + 1.2; break;
        case 'iWand': v = 3 * 1.15 + 1.2; break;
        default: v = 0;
    }
    if (c?.noPlayCost) v += 0.6;
    return v;
}

/* ---------- 技能 ---------- */

function botSkill(st, me) {
    let skill = findChar(me.charId)?.skill;
    if (me.passive === 'mimic' && me.mimicChar) skill = findChar(me.mimicChar.id)?.skill;
    if (!skill) return null;
    const cd = skill.type === 'bite' ? (st.priv?.beastSkillCd ?? 0) : (st.priv?.skillCd ?? 0);
    if (cd > 0) return null;
    const phase = st.phase;
    const foe = primaryFoe(st);

    switch (skill.type) {
        case 'both':       // 解读者：正逆双触发
            return phase === 'major' ? ['skill'] : null;
        case 'transmute': { // 炼金术士：只有大牌收益很低时才炼成
            if (phase !== 'major' || st.major?.hidden) return null;
            const mv = cardOpsFor(st, st.major?.id);
            if (!mv) return null;
            const best = Math.max(evalOps(mv.up, st, me, foe), evalOps(mv.rev, st, me, foe));
            return best < 6 ? ['skill'] : null;
        }
        case 'divine': {   // 圣女：从本场战斗自己用过的牌中挑收益最高的一张
            if (st.priv?.usedOnce) return null;
            if (st.priv?.divine?.step === 'side') {
                const mv = cardOpsFor(st, st.priv.divine.id);
                const up = evalOps(mv?.up, st, me, foe);
                const rev = evalOps(mv?.rev, st, me, foe);
                return ['skill', rev > up ? 'r' : 'u'];
            }
            if (st.priv?.divine) return null;          // 已选定牌、等选边
            const bestId = bestDivineCard(st, me, foe);
            return bestId != null ? ['skill', String(bestId)] : null;
        }
        case 'buy': {      // 行商：凑够 3 点换手枪
            if (phase !== 'minor') return null;
            const value = st.priv?.trade?.value ?? 0;
            if (value >= 3) return null;
            const base = ['sword', 'cup', 'wand', 'coin'].find((id) => (me.hand?.[id] ?? 0) > 0);
            return base ? ['skill', base] : null;
        }
        case 'breath':     // 恶魔：清手牌 + 伤害
            return phase === 'minor' ? ['skill'] : null;
        case 'doom':       // 堕落天使：自伤 + 打对手，血量不够时别乱用
            return phase === 'minor' && me.hp > fallenAtkOf(me) + 2 ? ['skill'] : null;
        case 'bite':       // 驯兽师：猛兽完全体的撕咬
            return phase === 'minor' && me.beast?.full && me.beast?.alive ? ['skill'] : null;
        case 'purify': {   // 天使：有负面就净化
            if (phase !== 'minor' && phase !== 'major') return null;
            return (me.statuses ?? []).some((s) => s.kind === 'debuff') ? ['skill'] : null;
        }
        case 'reroll':     // 小丑：重抽下一张大牌（PvP / PvE 均可用）
            return phase === 'minor' ? ['skill'] : null;
        case 'warcry':     // 莽夫：免费力量（PvE）
            return st.mode === 'pve' && phase === 'minor' ? ['skill'] : null;
        case 'taunt':      // 圣骑士
            return phase === 'minor' ? ['skill'] : null;
        case 'mark':       // 刺客
            return phase === 'minor' ? ['skill'] : null;
        default:
            return null;
    }
}

function bestDivineCard(st, me, foe) {
    // 只从本场战斗自己用过的大牌里选（排除命运之轮减少嵌套）
    const pool = (st.priv?.usedMajors ?? []).filter((id) => id !== 10);
    if (!pool.length) return null;
    let bestId = pool[0];
    let bestV = -Infinity;
    for (const id of pool) {
        const card = MAJOR_BY_ID.get(id);
        if (!card) continue;
        const v = Math.max(evalOps(card.up, st, me, foe), evalOps(card.rev, st, me, foe));
        if (v > bestV) { bestV = v; bestId = id; }
    }
    return bestId;
}

/* ---------- ops 打分 ---------- */

function evalOps(ops, st, me, foe) {
    let s = 0;
    for (const op of ops ?? []) s += evalOp(op, st, me, foe);
    return s;
}

function evalOp(op, st, me, foe) {
    const missing = Math.max(0, me.maxHp - me.hp);
    const foeHp = foe?.hp ?? 0;
    const foeHand = foe?.handTotal ?? 0;
    const myHand = me.handTotal ?? 0;
    switch (op.t) {
        case 'loseHp': return -(op.n ?? 0) * 1.1;
        case 'damage': {
            const n = op.n ?? 0;
            // 对自己造成的伤害是负收益
            if (op.target === 'self') return -n;
            if (op.target === 'random') return n * 0.55;
            if (op.target === 'all') {
                if (st?.mode === 'pve') return n * Math.max(1, (st.foes ?? []).filter((f) => f.alive).length);
                // PvP 全体伤害连自己一起打，2 人时净收益约 0
                const seats = st?.players?.length ?? 2;
                return n * (seats - 2) * 0.6;
            }
            const eff = Math.max(0, n - (foe?.shield ?? 0) * 0.5 - (foe?.def ?? 0) * 0.5);
            return eff;
        }
        case 'heal': return Math.min(missing, op.n ?? 0) * 1.15 + (missing > 0 ? 0.8 : 0);
        case 'shield': return (op.n ?? 0) * 1.1;
        case 'gain': return (op.n ?? 1) * 2.2;
        case 'gainRandom': return (op.n ?? 1) * 2.0;
        case 'draw': return (op.n ?? 1) * 2.2;
        case 'gainIntuition': return (op.n ?? 1) * 2.8;
        case 'status': {
            const meta = STATUS[op.s];
            const stacks = op.stacks ?? 1;
            const turns = op.turns ?? 0;
            const base = stacks * 2 + turns * 0.9;
            if (!meta) return base;
            const toEnemy = op.target === 'enemy' || op.target === 'all';
            const foeMul = (op.target === 'all' && st?.mode === 'pve')
                ? Math.max(1, (st.foes ?? []).filter((f) => f.alive).length)
                : 1;
            const allyMul = (op.target === 'allies' && st?.mode === 'pve')
                ? Math.max(1, (st.players ?? []).filter((p) => p.alive).length * 0.7)
                : 1;
            if (meta.kind === 'buff') return toEnemy ? -base * foeMul : base * allyMul;
            return toEnemy ? base * 1.1 * foeMul : -base * allyMul;
        }
        case 'playBonus': return (op.n ?? 1) * 2.6;
        case 'extraPlay': return 2.6;
        case 'extraTurn': return 9;
        case 'immuneNext': return 4;
        case 'trueDamage': return 8;
        case 'handBuff': return (op.n ?? 1) * 2.5;
        case 'wheel': return 4;
        case 'execute': {
            const th = foe?.statuses?.some((s) => s.key === 'guilty') ? (op.guilty ?? 40) : (op.base ?? 20);
            return foeHp <= th ? 30 : 0.5;
        }
        case 'purge': {
            if (op.target === 'self') return (me.statuses ?? []).filter((s) => s.kind === op.kind).length * 3;
            return (foe?.statuses ?? []).filter((s) => s.kind === op.kind).length * 2.6;
        }
        case 'loseHpDamage': return Math.floor(missing * (op.ratio ?? 0)) * 1.1;
        case 'discardAll': return myHand * 0.6 + (op.atkPerCard ?? 0) * 2.2;
        case 'discardHalf': return 3;
        case 'steal': return (op.n ?? 1) * 2.2;
        case 'destroy': return (op.n ?? 1) * 1.8;
        case 'convertAll': return (op.to === 'hope' ? myHand * 2.3 : foeHand * 2.0);
        case 'convertChoose': return Math.min(op.max ?? 6, myHand) * 2.3;
        case 'convertRandom': return Math.min(op.n ?? 1, foeHand) * 1.8;
        case 'convertSwords': return 3;
        case 'convertCups': return 3;
        case 'randomPlay': return (op.n ?? 1) * 2.4;
        case 'playAll': return 2.5;
        case 'hideEnemy': return 3;
        case 'devilDeal': return 2;
        case 'debuffShield': return 3;
        case 'peekTwo': return 3;
        case 'removeShield': return (foe?.shield ?? 0) * 0.9;
        case 'forceFool': return 2.5;
        case 'handDiff': return 1.5;
        case 'powerStrike': return (me.statuses ?? []).some((s) => s.key === 'strength') ? 5.5 : 0;
        case 'coinShield': return (me.hand?.coin ?? 0) * (op.per ?? 3) * (op.target === 'allies' ? 1.8 : 1.1);
        case 'skipPhase': return 1.5;
        case 'anyMinor': return 3.5;
        case 'emptyHandDamage': return Math.max(0, 16 - myHand) * ((op.per ?? 3) / (op.perSlots ?? 2));
        case 'loversNext': return Math.min(op.cap || 35, (foe?.maxHp ?? 60) * (op.ratio ?? 0.1)) * 0.9;
        case 'gambleSides': return (op.foeN ?? 8) * 1.4;
        case 'corruptOne': return (op.feelCount ?? 1) * 5.5;
        case 'convertAlliesHope': return (op.n ?? 2) * Math.max(1, (st?.players?.length ?? 1) - 1) * 2.2;
        case 'purgeBurst': {
            const foes = (st?.foes ?? []).filter((f) => f.alive);
            let sum = 0;
            for (const f of foes) {
                const buffs = (f.statuses ?? []).filter((s) => s.kind === 'buff').length;
                sum += (op.base ?? 5) + buffs * ((op.per ?? 3) + 2.5);
            }
            return sum;
        }
        case 'judgeDebuffs': {
            const foes = op.target === 'all'
                ? (st?.foes ?? []).filter((f) => f.alive)
                : (foe?.alive ? [foe] : []);
            let sum = 0;
            for (const f of foes) {
                const debuffs = (f.statuses ?? []).filter((s) => s.kind === 'debuff').length;
                let d = (op.base ?? 0) + debuffs * (op.per ?? 6);
                if (op.cap > 0) d = Math.min(op.cap, d);
                sum += d;
            }
            return sum;
        }
        case 'handPlayBonus': return Math.floor(myHand / (op.per ?? 5)) * 2.6;
        case 'forceAwakenOrFool': return 5.5;
        case 'convertSwordsAll': return 6;
        case 'justiceFirst': return 5;
        case 'randomPlayAll': return (op.n ?? 4) * 2.6;
        case 'discardChoose': return op.atkPer ? myHand * 1.4 : myHand * 1.3;
        case 'awakenWheel': return 8;
        case 'choosePurge': return op.side === 'enemy' ? ((foe?.statuses ?? []).filter((s) => s.kind === 'buff').length * 3 + (op.dmg ?? 3)) : 4;
        case 'teamPeek': return 2.5;
        default: return 0;
    }
}

/* ---------- 小工具 ---------- */

/** 状态里的「下一位存活玩家」（和引擎的 foeOf 一致） */
function nextAlive(st, seat) {
    const n = st.players.length;
    for (let k = 1; k <= n; k++) {
        const p = st.players[(seat - 1 + k) % n];
        if (p.alive) return p;
    }
    return null;
}

/** 当前该打谁：PvE 取集火目标，PvP 取下一顺位 */
function primaryFoe(st) {
    if (st.mode === 'pve' && st.foes?.length) {
        const alive = st.foes.filter((f) => f.alive);
        if (!alive.length) return null;
        return alive.find((f) => f.i === st.pve?.target) ?? alive[0];
    }
    return nextAlive(st, st.you.seat);
}

/* ---------------- 困难：一步前瞻 ---------------- */

/** 每个回合最多模拟几个候选（模拟要读写整份存档，别太贪） */
const MAX_SIM = 6;

async function hardPick(code, st, me, token) {
    const cands = candidateActions(st, me);
    if (cands.length <= 1) return cands[0] ?? null;
    const isMinor = st.phase === 'minor';
    const baseline = cands.find((a) => a[0] === 'done') ?? null;
    // 「结束出牌」永远参与比较（作为基准），其余按贪心分排序取前几个
    const others = cands
        .filter((a) => a[0] !== 'done')
        .map((a) => ({ a, g: quickScore(st, me, a) }))
        .sort((x, y) => y.g - x.g)
        .slice(0, isMinor ? MAX_SIM - 1 : MAX_SIM)
        .map((x) => x.a);
    const list = baseline ? [baseline, ...others] : others;
    if (list.length === 1) return list[0];

    // 注意：buildState 给的状态里没有 openid，所以用座位号认自己（克隆房间时座位顺序不变）
    const seat = st.you.seat;
    let best = list[0];
    let bestV = -Infinity;
    for (const a of list) {
        // 出牌阶段要把「打完这张牌之后本回合的攻击」也算进去，否则给攻击加值的牌会被误判成亏
        const steps = isMinor && a[0] !== 'done' ? [a, ['done']] : [a];
        const room = await simulate(code, token, steps);
        if (!room) continue;
        const v = valueOf(room, seat);
        if (DEBUG) console.log(`   [sim] ${st.phase} ${a.join(' ')} → v=${v.toFixed(2)} hand=${handTotalOf(room.players[seat - 1])}`);
        if (v > bestV) { bestV = v; best = a; }
    }
    if (DEBUG) console.log(`[bot] ${st.phase} hand=${me.handTotal} played=${st.turnInfo?.played}/${st.turnInfo?.limit} → ${best.join(' ')} v=${bestV.toFixed(2)}`);
    return best;
}

/** 当前阶段所有可尝试的动作 */
function candidateActions(st, me) {
    const out = [];
    const sk = botSkill(st, me);
    if (st.phase === 'major') {
        out.push(['a'], ['r']);
        if (sk) out.push(sk);
        return out;
    }
    if (st.phase === 'choice') {
        for (const c of st.wheel?.cards ?? []) out.push(['pick', String(c.n)]);
        return out;
    }
    const info = st.turnInfo ?? { played: 0, limit: 0 };
    out.push(['done']);
    for (const [id, n] of Object.entries(me.hand ?? {})) {
        if (!n || n <= 0) continue;
        const c = CARDS[id];
        if (!c || c.unplayable) continue;
        if (!c.noPlayCost && info.played + 1 > info.limit) continue;
        out.push(['p', id, '1']);
    }
    if (sk) out.push(sk);
    return out;
}

/** 先用贪心打分排序，决定哪几个值得模拟 */
function quickScore(st, me, a) {
    const foe = primaryFoe(st);
    if (a[0] === 'a' || a[0] === 'r') {
        const mv = cardOpsFor(st, st.major?.id);
        if (!mv) return 0;
        return evalOps(a[0] === 'a' ? mv.up : mv.rev, st, me, foe);
    }
    if (a[0] === 'pick') {
        const n = Number(a[1]);
        const c = (st.wheel?.cards ?? []).find((x) => x.n === n);
        const mv = c ? cardOpsFor(st, c.id) : null;
        if (!mv) return 0;
        return evalOps(st.wheel.side === 'up' ? mv.up : mv.rev, st, me, foe);
    }
    if (a[0] === 'p') return scoreCard(a[1], st, me, foe);
    if (a[0] === 'skill') return 4;
    if (a[0] === 'done') return attackValue(st, me) + 0.3 * (me.handTotal ?? 0);
    return 0;
}

/** 堕落天使的攻击力（含已损生命加成），给技能判断用 */
const fallenAtkOf = (p) => (p.charId === 'fallen' ? p.atk + Math.floor((p.maxHp - p.hp) * 0.15) : p.atk);

/** 打牌后本回合还能打出的自动攻击价值（只用于给候选排序） */
function attackValue(st, me) {
    const foe = primaryFoe(st);
    if (!foe) return 0;
    const atk = me.beast?.alive ? me.beast.atk : (me.atkEff ?? me.atk);
    const shield = foe.shield ?? 0;
    const def = foe.def ?? 0;
    return Math.max(0, atk - shield - def) * 0.95;
}

let simSeq = 0;
/**
 * 复制当前房间，依次跑一串动作，返回最终房间快照。
 * 出牌阶段用「出这张牌 → 结束出牌」两步，这样结果的局面里已经包含了本回合的自动攻击，
 * 否则宝剑/正义这类「给攻击加值」的牌会被误判成单纯的手牌损失。
 *
 * lookahead=true 时，再让对手走一轮（打一张 + 结束出牌），
 * 这样「这回合要不要拼」就能考虑到对手的反击。
 */
async function simulate(code, token, argsList, lookahead = false) {
    // 用非 5 位房间码前缀，彻底杜绝与真实房间码撞车导致删房
    const simCode = `__sim_${process.pid}_${++simSeq}`;
    return withRoomLock(async () => {
        if (!cloneRoom(code, simCode)) return null;
        try {
            for (const args of argsList) {
                const room = readRoom(simCode);
                if (!room || room.phase === 'ended') break;
                await runEngine({ token, name: '前瞻', code: simCode, args });
                // PvE 交互阶段：补一步默认选择，否则模拟会停在中途
                const mid = readRoom(simCode);
                if (mid?.pick && mid.pick.ownerKey === token && ['target', 'suit', 'discard'].includes(mid.phase)) {
                    const seat = mid.players.findIndex((p) => p.openid === token) + 1;
                    const fix = mid.phase === 'target' ? ['t', String(seat)]
                        : mid.phase === 'suit' ? ['as', 'sword']
                        : mid.pick.kind === 'corrupt' ? ['sel', 'cancel']
                        : ['sel', 'done'];
                    await runEngine({ token, name: '前瞻', code: simCode, args: fix });
                }
            }
            if (lookahead) {
                const raw = readRoom(simCode);
                const opp = raw?.players.find((p) => p.alive && p.openid !== token);
                if (raw && opp && raw.phase !== 'ended') {
                    const st = await buildState(simCode, opp.openid);
                    if (st?.you?.isPlayer && st.currentSeat === st.you.seat) {
                        const oppMe = st.players[st.you.seat - 1];
                        const act = st.phase === 'minor' ? pickPlay(st, oppMe) : null;
                        if (act && act[0] !== 'done') {
                            await runEngine({ token: opp.openid, name: opp.name, code: simCode, args: act });
                        }
                        const after = readRoom(simCode);
                        if (after && after.phase === 'minor') {
                            await runEngine({ token: opp.openid, name: opp.name, code: simCode, args: ['done'] });
                        }
                    }
                }
            }
            return readRoom(simCode);
        } catch {
            return null;
        } finally {
            try { dropRoom(simCode); } catch { /* ignore */ }
        }
    });
}

/** 局面打分：血差为主，兼顾格挡、手牌、猛兽、状态。seat 是 1 起的座位号 */
function valueOf(room, seat) {
    const me = room.players[seat - 1];
    if (!me) return -1e9;
    let v = me.hp;
    if (me.beast?.alive) v += me.beast.hp * 0.6;
    // 格挡会在下回合替你吃伤害，价值接近血量
    v += (me.shield ?? 0) * 0.9;
    // 残血要更保守（给"这回合先保命"加权）
    if (me.hp < 25) v -= (25 - me.hp) * 0.6;
    // 手牌：适度加分，但堆到快满时是负债（下回合抽牌会爆牌掉血）
    const myHand = handTotalOf(me);
    v += Math.min(myHand, 12) * 0.35;
    if (myHand > 14) v -= (myHand - 14) * 1.6;
    v += statusScore(me);
    if (room.mode === 'pve') {
        // PvE：队友的血也算局面（合作），敌人的血是负收益
        for (const mate of room.players) {
            if (mate !== me && mate.alive) v += mate.hp * 0.35;
        }
        const foes = (room.foes ?? []).filter((f) => f.alive);
        for (const f of foes) {
            v -= f.hp * 0.95;
            v -= (f.shield ?? 0) * 0.3;
            v -= statusScore(f) * 0.7;
        }
        if (!foes.length) v += 1000;
        if (!me.alive) v -= 1000;
        return v;
    }
    const foe = nextAliveRoom(room, me);
    if (foe) {
        v -= foe.hp * 0.95;
        if (foe.beast?.alive) v -= foe.beast.hp * 0.55;
        v -= (foe.shield ?? 0) * 0.3;
        v -= handTotalOf(foe) * 0.35;
        v -= statusScore(foe) * 0.7;
    }
    if (!me.alive) v -= 1000;
    if (foe && !foe.alive) v += 1000;
    return v;
}

function statusScore(p) {
    let s = 0;
    for (const st of p.statuses ?? []) {
        const meta = STATUS[st.key];
        if (!meta) continue;
        const w = (st.stacks ?? 1) * 0.9 + (st.turns ?? 0) * 0.25;
        s += meta.kind === 'buff' ? w : -w;
    }
    return s;
}

function handTotalOf(p) {
    return Object.values(p.hand ?? {}).reduce((a, b) => a + b, 0);
}

function nextAliveRoom(room, me) {
    const n = room.players.length;
    const at = room.players.indexOf(me);
    for (let k = 1; k <= n; k++) {
        const p = room.players[(at + k) % n];
        if (p.alive) return p;
    }
    return null;
}
