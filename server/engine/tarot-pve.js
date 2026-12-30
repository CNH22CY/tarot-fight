/**
 * 塔罗对战 — PvE 怪物生成、阶段流转、觉醒投票、意图预判与怪物回合
 *
 * 后续扩展多怪战斗与肉鸽节点（node / relic / camp / event）优先在此模块及邻近模块展开。
 */
import {
    MAJORS, STATUS, START_HAND,
    PVE_MAPS, PVE_MAP_BY_ID, PVE_MONSTERS, AWAKENABLE, AWAKEN_CHOICE_COUNT,
    monsterStats, formatFoeMoveDesc,
} from './tarot-data.js';
import { runHooks } from './tarot-hooks.js';

/** 计算怪物下一招的候选列表（只读不改状态；供 foeMove / foeIntent 共用） */
export function foeMovePlan(foe) {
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

/**
 * 敌人意图：给界面用，按当前血量预判下一招，但**不推进任何状态**。
 * 返回 { name, desc, phase, stunned, extra, charging?, broken? }
 */
export function foeIntent(room, foe) {
    if (!foe || !foe.alive) return null;
    const stage = foe.stage;
    const moves = stage?.moves ?? [];
    if (!moves.length) return null;
    if ((foe.statuses ?? []).some((s) => s.key === 'stun')) {
        return { name: '晕眩', desc: '跳过下个回合', phase: foe.phase ?? 0, stunned: true, extra: false };
    }
    const charging = (foe.statuses ?? []).some((s) => s.key === 'clockCharge');
    if (charging) {
        const payoff = stage.chargePayoff;
        if ((foe.shield ?? 0) <= 0) {
            return {
                name: '💥 齿轮卡死',
                desc: '蓄力格挡已被击破！下回合失衡，清空发条加速并陷入 1 回合脆弱',
                phase: foe.phase ?? 0,
                stunned: false,
                extra: false,
                broken: true,
            };
        }
        const payDesc = payoff ? formatFoeMoveDesc(foe, payoff) : '释放全体时停重击';
        return {
            name: `⚠️ ${payoff?.name ?? '午夜钟鸣'}`,
            desc: `击破当前 ${foe.shield} 点格挡可打断！否则：${payDesc}`,
            phase: foe.phase ?? 0,
            stunned: false,
            extra: false,
            charging: true,
        };
    }
    const plan = foeMovePlan(foe);
    const list = plan.list.length ? plan.list : moves.map((_, i) => i);
    const move = moves[list[foe.moveIndex % list.length]];
    if (!move) return null;
    const accelStacks = (foe.statuses ?? []).find((s) => s.key === 'clockAccel')?.stacks ?? 0;
    const extra = (stage.extraActionPhase != null && plan.phase >= stage.extraActionPhase)
        || accelStacks >= 3;
    return {
        name: move.name,
        desc: formatFoeMoveDesc(foe, move),
        phase: plan.phase,
        stunned: false,
        extra,
    };
}

export function createPveModule(deps) {
    const {
        MAJOR_DRAW_MODE, shuffle, getStatus, addStatus, tickStatuses, cleanupStatuses,
        foesOf, firstAliveIndex, resolveOps, checkEnd, beginTurn,
    } = deps;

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
        const foeDefs = Array.isArray(stage.foes) && stage.foes.length ? stage.foes : [stage];
        room.foes = foeDefs.map((def) => makeFoe(room, def));
        room.pve.target = 0;
        room.pve.stageName = stage.name;
        room.pve.stageKind = stage.kind ?? (stage.boss ? 'boss' : 'minion');
        seedAwakenedBag(room);
        if (room.foes.length > 1) {
            const summary = room.foes.map((f) => `${f.name} ${f.hp} 血`).join(' + ');
            log?.push(`⚔️ **${map.name} · 第 ${room.pve.stageIndex + 1}/${map.stages.length} 战：${stage.name}**（${summary}）`);
        } else {
            const foe = room.foes[0];
            log?.push(`⚔️ **${map.name} · 第 ${room.pve.stageIndex + 1}/${map.stages.length} 战：${foe.name}**（${foe.hp} 点生命）`);
        }
        const hasBoss = !!stage.boss || room.foes.some((f) => f.isBoss);
        if (hasBoss) {
            log?.push(map.bossIntro ?? `👑 最终战：${stage.title}。击败它就能通关。`);
            // 圣女加强：迎击 Boss 时，神启如果没有可用次数，补一次
            for (const p of room.players) {
                if (p.charId === 'saint' && p.usedOnce) {
                    p.usedOnce = false;
                    log?.push(`✨ ${p.name} 面对关底强敌，重新获得了「神启」`);
                }
            }
        }
        runHooks('onBattleStart', { room, stage, log });
    }

    /** 小怪被清光：从尚未觉醒的牌中随机抽 AWAKEN_CHOICE_COUNT 张进入全员觉醒投票 */
    function startAwaken(room, log) {
        const pool = AWAKENABLE.filter((id) => !(room.pve.awakened ?? []).includes(id));
        if (!pool.length) {
            log?.push('✨ 所有可觉醒的塔罗牌都已经觉醒了');
            beginNextStage(room, log);
            return;
        }
        const options = shuffle([...pool]).slice(0, AWAKEN_CHOICE_COUNT).sort((a, b) => a - b);
        room.phase = 'awaken';
        room.pve.picks = {};
        room.pve.options = options;
        room.major = null;
        room.wheel = null;
        room.pick = null;
        room.hiddenFor = null;
        log?.push(`🏅 **战斗胜利！** 随机浮现 ${options.length} 张可觉醒塔罗牌，全员投票决定 1 张觉醒（票数相同则随机）。`);
    }

    /** 觉醒结束，进入下一阶段（只保留血量、角色进度与圣遗物） */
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
            // 新的一场战斗：只保留血量、角色进度与肉鸽圣遗物；
            // 增益/负面状态、星币累计、格挡、技能 CD 全部清零。
            p.shield = 0;
            p.coinsTotal = 0;
            p.coinBonus = 0;
            p.coinStep = 0;
            p.coinIdleTurns = 0;
            p.coinPlayedThisTurn = false;
            p.atkBonusThisTurn = 0;
            p.playedThisTurn = 0;
            p.allyTarget = null;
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

    /** 检查并触发 Boss 血量转阶段（含日志与召唤小怪） */
    function checkFoePhases(room, foe, log) {
        const stage = foe.stage;
        if (!stage?.phases?.length) return;
        const plan = foeMovePlan(foe);
        while (foe.phase < plan.phase) {
            foe.phase += 1;
            const ph = stage.phases[foe.phase - 1];
            if (ph?.log) log?.push(ph.log);
            if (ph?.summon && PVE_MONSTERS[ph.summon]) {
                const summoned = makeFoe(room, PVE_MONSTERS[ph.summon]);
                summoned.summoned = true;
                room.foes.push(summoned);
                log?.push(`⚙️ **${summoned.name}**（${summoned.hp} 点生命）加入战场！`);
            }
        }
    }

    /** 怪物选招：小怪按 rotation 轮转；Boss 按血量阶段解锁招式 */
    function foeMove(room, foe, log) {
        const stage = foe.stage;
        const moves = stage?.moves ?? [];
        if (!moves.length) return null;
        checkFoePhases(room, foe, log);
        const plan = foeMovePlan(foe);
        const list = plan.list.length ? plan.list : moves.map((_, i) => i);
        const idx = ((foe.moveIndex ?? 0) % list.length + list.length) % list.length;
        const at = list[idx];
        foe.moveIndex = (idx + 1) % list.length;
        return moves[at] ?? moves[0];
    }

    function foeTurn(room, foe, log) {
        if (!foe.alive || room.phase === 'ended' || room.phase === 'awaken') return;
        if (getStatus(foe, 'stun')) {
            foe.statuses = foe.statuses.filter((s) => s.key !== 'stun');
            const hadCharge = !!getStatus(foe, 'clockCharge');
            if (hadCharge) foe.statuses = foe.statuses.filter((s) => s.key !== 'clockCharge');
            log?.push(`💫 ${foe.name} 被晕眩，跳过了这个回合${hadCharge ? '，蓄力被打断！' : ''}`);
            tickStatuses(foe, log);
            cleanupStatuses(foe);
            return;
        }
        checkFoePhases(room, foe, log);

        const stage = foe.stage;
        const wasCharging = !!getStatus(foe, 'clockCharge');
        let broken = false;

        if (wasCharging) {
            foe.statuses = foe.statuses.filter((s) => s.key !== 'clockCharge');
            if ((foe.shield ?? 0) <= 0) {
                broken = true;
                foe.statuses = foe.statuses.filter((s) => s.key !== 'clockAccel');
                log?.push(`💥 **齿轮卡死！** ${foe.name} 的蓄力格挡被击破，「${stage.chargePayoff?.name ?? '午夜钟鸣'}」被打断，发条加速清空！`);
                addStatus(room, foe, 'vuln', { turns: 1, fresh: true }, log);
            } else {
                if (foe.shield > 0) {
                    const before = foe.shield;
                    foe.shield = Math.floor(foe.shield / 2);
                    if (before !== foe.shield) log?.push(`🛡 ${foe.name} 的格挡减半（${before} → ${foe.shield}）`);
                }
                const payoff = stage.chargePayoff;
                if (payoff) {
                    const payDesc = formatFoeMoveDesc(foe, payoff);
                    log?.push(`❄️ **${foe.name}** 释放「${payoff.name}」${payDesc ? `：${payDesc}` : ''}`);
                    resolveOps(room, foe, payoff.ops, log);
                }
            }
        } else {
            if (foe.shield > 0) {
                const before = foe.shield;
                foe.shield = Math.floor(foe.shield / 2);
                if (before !== foe.shield) log?.push(`🛡 ${foe.name} 的格挡减半（${before} → ${foe.shield}）`);
            }
            const move = foeMove(room, foe, log);
            if (move) {
                const desc = formatFoeMoveDesc(foe, move);
                log?.push(`👹 **${foe.name}** 使用「${move.name}」${desc ? `：${desc}` : ''}`);
                resolveOps(room, foe, move.ops, log);
            }
        }

        // 发条加速 ≥ 3 层：触发「超频加速」额外行动一次并清空层数（刚进入蓄力或已被破招的回合不触发）
        const nowCharging = !!getStatus(foe, 'clockCharge');
        const accel = getStatus(foe, 'clockAccel');
        if (!broken && !nowCharging && foe.alive && accel && accel.stacks >= 3
            && room.phase !== 'ended' && room.phase !== 'awaken') {
            foe.statuses = foe.statuses.filter((s) => s.key !== 'clockAccel');
            const extra = foeMove(room, foe, log);
            if (extra) {
                const extraDesc = formatFoeMoveDesc(foe, extra);
                log?.push(`⚡ **${foe.name} 超频加速**：消耗 3 层发条加速，追加「${extra.name}」${extraDesc ? `：${extraDesc}` : ''}`);
                resolveOps(room, foe, extra.ops, log);
            }
        }

        // 残血 Boss 每回合追加一次行动（如铁锚巨像崩坏阶段）
        if (!broken && foe.alive && stage.extraActionPhase != null && foe.phase >= stage.extraActionPhase
            && room.phase !== 'ended' && room.phase !== 'awaken') {
            const extra = foeMove(room, foe, log);
            if (extra) {
                const extraDesc = formatFoeMoveDesc(foe, extra);
                log?.push(`⚡ **${foe.name} 崩坏追击**：追加「${extra.name}」${extraDesc ? `：${extraDesc}` : ''}`);
                resolveOps(room, foe, extra.ops, log);
            }
        }

        // 永停暴走阶段：回合结束自动额外叠加 1 层发条加速
        if (!broken && foe.alive && stage.accelPerTurnPhase != null && foe.phase >= stage.accelPerTurnPhase
            && room.phase !== 'ended' && room.phase !== 'awaken') {
            addStatus(room, foe, 'clockAccel', { stacks: 1 }, log);
        }

        tickStatuses(foe, log);
        cleanupStatuses(foe);
    }

    /** 所有玩家行动完 → 怪物依次行动（按本回合开始时在场的怪物快照执行，新召唤的怪下回合起行动） */
    function runFoeTurns(room, log) {
        const actingFoes = foesOf(room);
        for (const foe of actingFoes) {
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

    return { makeFoe, seedAwakenedBag, spawnStage, startAwaken, beginNextStage, foeMove, foeTurn, runFoeTurns };
}
