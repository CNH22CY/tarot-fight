/**
 * 塔罗对战 — QQ Markdown 渲染与 PvE 结算排行
 *
 * 网页端不直接消费这里的 Markdown 按钮，只复用 pveRanking 与通过 adapter.js 截取战报分隔线。
 */
import {
    CARDS, MAJOR_BY_ID, STATUS, CHAR_BY_ID,
    HAND_LIMIT, BASIC_SUITS, SELECTABLE_CHARS, CHAR_PAGE_SIZE,
    PVE_MAPS, PVE_MAP_BY_ID, blindHintOf,
} from './tarot-data.js';

const MAX_PLAYERS = 4;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const cardName = (id) => CARDS[id]?.name ?? id;

export const btn = (text, show) => `<qqbot-cmd-input text="${text}" show="${show}"/>`;
export const row = (arr) => arr.join('');

export function stripTags(s) {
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

const EXTRA_CHARS = ['angel', 'fallen', 'devil'];

export function createRenderer(deps) {
    const {
        current, alivePlayers, foesOf, foeOf, playLimit, foeIntent,
        majorView, pickOrder, has, handTotal, playable,
        STATUS_KEY, resolveCard, resolveMajorIdByName,
    } = deps;

    function renderBoard(room, viewer) {
        const L = [];
        const cur = current(room);
        const pve = room.mode === 'pve';
        const map = pve ? PVE_MAP_BY_ID.get(room.pve?.mapId) ?? PVE_MAPS[0] : null;
        if (room.phase === 'ended') {
            if (pve) {
                L.push(room.pve?.won
                    ? (map?.winLog ?? '🏆 **通关！** 你们活着走了出来')
                    : (map?.loseLog ?? '💀 **全员倒下** 你们没能走出来'));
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

    function renderWelcome() {
        return [
            '**🃏 塔罗对战**（2~4 人）',
            '开局后所有操作都会出按钮，点着玩就行',
            row([btn('/tarot create', '🃏 创建房间'), btn('/tarot join', '➕ 加入房间')]),
            row([btn('/tarot pve', '🗺️ PvE 冒险（港口）')]),
            row([btn('/tarot help', '❓ 玩法说明'), btn('/tarot card', '📖 词条'), btn('/tarot info', '📖 角色')]),
        ].join('\n');
    }

    return {
        renderBoard, renderCharPick, charInfoList, renderCharInfo, renderCodex,
        renderTrade, renderMarket, renderDivineCard, renderDivineSide,
        renderHelp, renderWelcome,
    };
}
