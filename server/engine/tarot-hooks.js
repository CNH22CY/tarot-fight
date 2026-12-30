/**
 * 塔罗对战 — 轻量事件钩子与圣遗物 / 地图词条注册表
 *
 * 设计目标：
 *  - 为后续肉鸽模式（圣遗物 Relics、地图/进阶词条 Modifiers）提供统一扩展点，
 *    避免把各种特殊效果硬编码进核心伤害/治疗/出牌公式。
 *  - 零开销快速路径：当房间无词条且相关单位无遗物时直接返回，对现有 PvP / PvE 对局零影响。
 *
 * 遗物 / 词条定义格式：
 *   {
 *     id: 'overflow_cup',
 *     name: '满溢圣杯',
 *     rarity: 'common' | 'rare' | 'curse',
 *     desc: '溢出治疗转化为等量格挡',
 *     hooks: {
 *       onOverheal(ctx) { ... },
 *     }
 *   }
 */

export const HOOK_EVENTS = [
    'onBattleStart',
    'onBattleClear',
    'onTurnStart',
    'onHandLimit',
    'onPlayLimit',
    'onPlayCard',
    'onOverflow',
    'onBeforeDamage',
    'onAfterDamage',
    'onHeal',
    'onOverheal',
    'onShield',
    'onTurnEnd',
];

const RELICS = new Map();
const MODIFIERS = new Map();

export function registerRelic(def) {
    if (!def?.id) throw new Error('relic 必须有 id');
    RELICS.set(def.id, def);
    return def;
}
export function unregisterRelic(id) {
    return RELICS.delete(id);
}
export function getRelic(id) {
    return RELICS.get(id) ?? null;
}
export function listRelics() {
    return [...RELICS.values()];
}

export function registerModifier(def) {
    if (!def?.id) throw new Error('modifier 必须有 id');
    MODIFIERS.set(def.id, def);
    return def;
}
export function unregisterModifier(id) {
    return MODIFIERS.delete(id);
}
export function getModifier(id) {
    return MODIFIERS.get(id) ?? null;
}
export function listModifiers() {
    return [...MODIFIERS.values()];
}

/** 收集与当前事件相关的去重遗物持有者（避免重复触发） */
function collectHolders(event, ctx) {
    if (event === 'onBattleStart' || event === 'onBattleClear') {
        return (ctx.room?.players ?? []).filter((p) => p?.alive && p.relics?.length);
    }
    const holders = [];
    const seen = new Set();
    for (const u of [ctx.actor, ctx.target]) {
        if (!u || seen.has(u) || !u.relics?.length) continue;
        seen.add(u);
        holders.push(u);
    }
    return holders;
}

/**
 * 触发钩子事件。
 * ctx 为可变对象，处理器可直接改写 ctx.amount / ctx.limit / ctx.extraDraw / ctx.hpCost 等字段，
 * 并通过 ctx.log?.push(...) 输出战报。
 */
export function runHooks(event, ctx) {
    const mods = ctx?.room?.pve?.modifiers;
    const hasMods = Array.isArray(mods) && mods.length > 0 && MODIFIERS.size > 0;
    const hasRelics = RELICS.size > 0;
    if (!hasMods && !hasRelics) return ctx;

    if (hasRelics) {
        const holders = collectHolders(event, ctx);
        for (const holder of holders) {
            for (const id of holder.relics) {
                const def = RELICS.get(id);
                const fn = def?.hooks?.[event];
                if (typeof fn === 'function') {
                    fn(ctx, { holder, relic: def });
                }
            }
        }
    }

    if (hasMods) {
        for (const id of mods) {
            const def = MODIFIERS.get(id);
            const fn = def?.hooks?.[event];
            if (typeof fn === 'function') {
                fn(ctx, { modifier: def });
            }
        }
    }

    return ctx;
}
