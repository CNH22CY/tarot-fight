/**
 * 塔罗对战 — 数据表（数值全在这里，改完重跑 install.mjs）
 *
 * ops 词表：
 *   {t:'damage', n, target:'enemy'|'self'|'random'|'all'|'lowestHp'|'lowestDef'|'mostHand', kind?, ignoreShield?, ignoreDef?}
 *   target 补充：
 *     lowestHp / lowestDef / mostHand  → 智能点名（最低血量 / 最低防御 / 手牌最多）
 *     allies                          → 所有队友（含自己）
 *   {t:'heal', n, target}                    回血（不溢出上限）
 *   {t:'shield', n, target}                  加格挡
 *   {t:'gain', card, n, target}              获得指定牌
 *   {t:'gainRandom', n, target}              获得 n 张随机小牌
 *   {t:'gainIntuition', n}                   获得 n 张带「直觉之」的随机小牌
 *   {t:'draw', n}                            抽 n 张
 *   {t:'randomPlay', n}                      随机打出 n 张可用的牌（不占出牌数）
 *   {t:'discardAll', atkPerCard}             弃光手牌，每张使本回合攻击力 +x
 *   {t:'discardHalf', dmgPer}                双方各随机弃一半手牌，并按弃牌数受伤
 *   {t:'steal', n}                           随机夺取对手 n 张手牌
 *   {t:'destroy', n}                         破坏对手随机 n 张手牌
 *   {t:'convertAll', to, target}             目标全部手牌变为指定牌
 *   {t:'convertRandom', n, to, target}       目标随机 n 张手牌变为指定牌
 *   {t:'convertSwords', to}                  自己所有宝剑变为指定牌
 *   {t:'convertCups'}                        打开「圣杯→化合物」转化面板
 *   {t:'status', s, target, stacks?, turns?} 挂状态
 *   {t:'playBonus', n}                       本回合出牌数 +n
 *   {t:'immuneNext'}                         免疫下一次受到的物理攻击
 *   {t:'extraTurn'}                          本回合结束后获得额外回合
 *   {t:'skipPhase'}                          跳过出牌与攻击阶段，下回合出牌/格挡翻倍
 *   {t:'trueDamage'}                         本回合所有伤害无视格挡与防御
 *   {t:'handBuff', n}                        本回合手牌数值 +n
 *   {t:'wheel', side}                        命运之轮：翻 3 张选 1 张触发
 *   {t:'execute', base, guilty}              审判
 *   {t:'purge', target, kind}                净化 buff / debuff
 *   {t:'playAll'}                            手牌满 16 则全部打出
 *   {t:'hideEnemy'}                          对手下回合看不到牌面
 *   {t:'devilDeal'}                          开启恶魔交易面板
 *   {t:'debuffShield'}                       获得「庇护」：抵消下一次负面效果
 *   {t:'peekTwo'}                            看到接下来两张牌
 *   {t:'removeShield'}                       清空对手格挡
 *   {t:'loseHpDamage', ratio}                造成自身已损失生命值 ratio 的奇迹伤害
 *   {t:'forceFool', drawDiscarded}           弃光手牌并按数量重抽，下一张大牌变愚者
 *   {t:'handDiff', per}                      对手手牌每比自己多一张就受伤
 */

/** 牌面元数据。kind: minor 普通小牌 / token 大牌产物 */
export const CARDS = {
    sword: { name: '宝剑', short: '剑', kind: 'minor', value: 1, text: '本次攻击伤害 +3' },
    cup: { name: '圣杯', short: '杯', kind: 'minor', value: 1, text: '回复 2 点生命' },
    coin: { name: '星币', short: '币', kind: 'minor', value: 2, text: '造成 1 点奇迹伤害；每使用两张星币，单张伤害 +2；每连续 2 个自己的回合未打出星币，加成伤害 -1（不低于 1 点）。交易时价值等于 2 张牌' },
    wand: { name: '权杖', short: '杖', kind: 'minor', value: 1, text: '获得 3 点格挡' },
    pistol: { name: '手枪', short: '枪', kind: 'minor', text: '无视格挡造成 10 点奇迹伤害（PvE 为 12 点）' },

    hope: { name: '希望', short: '希', kind: 'token', noPlayCost: true, text: '攻击伤害 +2，获得 1 点格挡，回复 1 点生命；不消耗出牌数' },
    despair: { name: '绝望', short: '绝', kind: 'token', unplayable: true, text: '无法以任何方式打出。自己回合结束时，格挡减少手中「绝望」的数量' },
    justice: { name: '正义圣剑', short: '正', kind: 'token', text: '本次攻击额外造成 5 点奇迹伤害' },
    potion: { name: '化合物', short: '药', kind: 'token', text: '喝下后获得一个随机状态，并使攻击力 +1，均持续 2 回合' },
    gaze: { name: '恶魔凝视', short: '视', kind: 'token', text: '消耗 1 点生命，造成 5 点奇迹伤害，随后该牌回到手中' },
    guard: { name: '恶魔护体', short: '护', kind: 'token', unplayable: true, text: '在手中时每回合结束自己生命 -1（不致死）。受到致命伤害时消耗一张并回到 5 点生命' },
    blood: { name: '恶魔精血', short: '血', kind: 'token', text: '攻击力永久 +2，但受到的奇迹伤害 +1' },
    contract: { name: '契约', short: '契', kind: 'token', unplayable: true, text: '获得时自动使用：保留当前生命，切换为特殊角色「恶魔」' },

    iSword: { name: '直觉之宝剑', short: '灵剑', kind: 'token', noPlayCost: true, base: 'sword', text: '使用时不消耗出牌数；效果同宝剑' },
    iCup: { name: '直觉之圣杯', short: '灵杯', kind: 'token', noPlayCost: true, base: 'cup', text: '使用时不消耗出牌数；效果同圣杯' },
    iCoin: { name: '直觉之星币', short: '灵币', kind: 'token', noPlayCost: true, base: 'coin', text: '使用时不消耗出牌数；效果同星币' },
    iWand: { name: '直觉之权杖', short: '灵杖', kind: 'token', noPlayCost: true, base: 'wand', text: '使用时不消耗出牌数；效果同权杖' },

    /* 星星·逆位（PvE 改版）塞给玩家的绝望牌 */
    despairFeel: {
        name: '感受绝望', short: '望', kind: 'token',
        text: '失去 5 点生命；为所有敌人施加 6 种生效负面效果（虚弱/脆弱/封印/流血/罪孽/失手），持续 1 回合（PvE）',
    },
    /** 潮汐祭司 / 铁锚巨像塞进来的废牌：只占手牌位，无法打出，也不会被“破坏手牌”拆掉 */
    junk: {
        name: '浸水的货单', short: '单', kind: 'token', unplayable: true, junk: true,
        text: '无法打出，只占一个手牌位（潮汐祭司 / 铁锚巨像塞进来的废牌，破坏手牌不会拆掉它）',
    },
};

/** 手牌上限 */
export const HAND_LIMIT = 16;
/** 超出上限每弃一张扣的生命 */
export const OVERFLOW_HP_COST = 1;
/** 常规每回合抽牌数 */
export const DRAW_PER_TURN = 2;
/** 抽牌概率：宝剑 1/3、权杖 1/3、圣杯 1/6、星币 1/6 */
export const DRAW_WEIGHTS = { sword: 1 / 3, wand: 1 / 3, cup: 1 / 6, coin: 1 / 6 };

export const BASIC_SUITS = ['sword', 'cup', 'coin', 'wand'];
export const INTUITION_MAP = { sword: 'iSword', cup: 'iCup', coin: 'iCoin', wand: 'iWand' };

/** 初始手牌 */
export const START_HAND = { sword: 3, cup: 2, coin: 0, wand: 3 };

/**
 * 状态表
 *
 * stack 决定「再次获得同一个状态」怎么算：
 *   'stack'    层数叠加（力量 / 孤高 / 苦修 / 贪欲 / 逃避，层数有实际意义）
 *   'duration' 只延长时间（闭关 / 封印 / 虚弱 / 幻觉 / 流血，层数没意义，
 *              第二次触发应该把回合数加上去：闭关 2 回合 + 2 回合 = 4 回合）
 *   'flag'     只是开关（罪孽 / 化合 / 迷雾 / 翻倍 / 终结），重复只刷新时间
 *   'counter'  可消耗的层数（庇护 / 护壁），用掉一层少一层
 */
export const STATUS = {
    strength: { name: '力量', kind: 'buff', stack: 'stack', text: '造成任意伤害 +层数' },
    softleg: { name: '逃避', kind: 'buff', stack: 'stack', text: '50% 概率闪避物理攻击（与刺客闪避合并上限 50%）；仅在成功闪避时消耗一层' },
    guilty: { name: '罪孽', kind: 'debuff', stack: 'flag', text: '受到的伤害 +1。持续时间无限，可能与某些事物产生奇妙反应' },
    noShieldHeal: { name: '封印', kind: 'debuff', stack: 'duration', text: '无法获得格挡，也无法回复生命' },
    extraPlay: { name: '贪欲', kind: 'buff', stack: 'stack', text: '出牌数 +1' },
    weak: { name: '虚弱', kind: 'debuff', stack: 'duration', text: '物理攻击的最终伤害 -25%（向下取整）' },
    delusion: { name: '幻觉', kind: 'debuff', stack: 'duration', text: '使用手牌时 25% 概率变成其它类型的牌；使用大牌时 25% 概率变成相反位' },
    debuffShield: { name: '庇护', kind: 'buff', stack: 'counter', text: '抵消下一次获得的负面效果' },
    noDraw: { name: '闭关', kind: 'debuff', stack: 'duration', text: '回合开始时无法抽牌' },
    solitude: { name: '孤高', kind: 'buff', stack: 'stack', text: '物理攻击 +层数，受到的伤害 -层数；自己回合结束失去一层' },
    compound: { name: '化合', kind: 'buff', stack: 'stack', text: '攻击力 +层数（来自化合物）' },
    bleed: { name: '流血', kind: 'debuff', stack: 'duration', text: '回复效果减半' },
    ascetic: { name: '苦修', kind: 'buff', stack: 'stack', text: '每层使攻击力 +1（上限 5 层），超过 3 层时受到伤害 -1；回复生命值时层数减半' },

    /* —— 以下是大牌里原本「隐式生效」的效果，现在都给了名字，方便在面板上看懂 —— */
    fog: { name: '迷雾', kind: 'debuff', stack: 'flag', text: '下回合看不到大牌牌面，且回合开始抽牌数 -1（魔术师逆位）' },
    stall: { name: '停滞', kind: 'debuff', stack: 'flag', text: '本回合跳过出牌与攻击阶段（倒吊人正位）' },
    doubleUp: { name: '翻倍', kind: 'buff', stack: 'flag', text: '下个自己的回合出牌数与格挡翻倍（倒吊人正位）' },
    trueDmg: { name: '终结', kind: 'buff', stack: 'flag', text: '本回合造成的所有伤害无视格挡与防御（死亡逆位）' },
    immune: { name: '护壁', kind: 'buff', stack: 'counter', text: '免疫下一次受到的攻击伤害（塔逆位）' },
    handUp: { name: '月华', kind: 'buff', stack: 'stack', text: '本回合所有手牌数值 +层数（月亮逆位）' },

    /* —— 化合物专属（只能靠喝化合物获得） —— */
    mutation: { name: '变异', kind: 'buff', stack: 'flag', text: '造成的任意伤害 +50%（只能由化合物获得）' },
    metal: { name: '金属化', kind: 'buff', stack: 'flag', text: '受到物理伤害时，把伤害原样反弹给攻击者（只能由化合物获得）' },

    /* —— 天使形态 —— */
    flight: { name: '飞行', kind: 'buff', stack: 'flag', permanent: true, text: '受到的物理伤害降低 25%；无法被消除' },

    /* —— PvE 新增 —— */
    vuln: { name: '脆弱', kind: 'debuff', stack: 'duration', text: '受到的伤害 +25%' },
    stun: { name: '晕眩', kind: 'debuff', stack: 'flag', text: '跳过下一个自己的回合' },
    delusionAtk: { name: '幻觉·失手', kind: 'debuff', stack: 'duration', text: '攻击有 25% 概率失败（月亮·正位，PvE）' },
    taunt: { name: '嘲讽', kind: 'buff', stack: 'flag', text: '本回合所有敌人的伤害由自己承受，且受到的敌人伤害降低 10%×存活队友数（最高 30%，圣骑士，PvE）' },
    coinUp: { name: '✨觉醒·星币强化', kind: 'buff', stack: 'stack', awaken: true, text: '本场战斗星币伤害 +层数（皇后·觉醒，不可被涤罪潮清除）' },
    anyMinor: { name: '万象', kind: 'buff', stack: 'flag', text: '本回合所有小牌都可以当成任意小牌使用（魔术师·逆位，PvE）' },
    loversNext: { name: '恋人的誓约', kind: 'buff', stack: 'flag', text: '下一次攻击附带真实伤害（恋人，PvE）' },
    deepSin: {
        name: '罪孽深重', kind: 'debuff', stack: 'flag', permanent: false,
        text: '受到的伤害 +3，格挡与回复效果 -25%（正义·觉醒逆位）',
    },
    swordUp: { name: '✨觉醒·宝剑强化', kind: 'buff', stack: 'stack', awaken: true, text: '本场战斗宝剑数值 +层数（皇帝·觉醒，不可被涤罪潮清除）' },
    strAwaken: { name: '✨觉醒·力量', kind: 'buff', stack: 'stack', awaken: true, text: '造成任意伤害 +层数（力量·觉醒，不可被涤罪潮清除）' },

    /* —— 失时钟楼（PvE 地图 2） —— */
    clockAccel: {
        name: '⏱ 发条加速', kind: 'buff', stack: 'stack',
        text: '造成的所有伤害 +2×层数；怪物行动时若达到 3 层，清空层数并触发「超频加速」额外行动一次（可被驱散）',
    },
    timeSlow: {
        name: '❄️ 时滞', kind: 'debuff', stack: 'duration',
        text: '本回合出牌上限 -1（最低 1）且回合开始抽牌数 -1（司时巨钟）',
    },
    thorns: {
        name: '⚙️ 齿轮反震', kind: 'buff', stack: 'duration',
        text: '受到物理攻击时，向攻击者反弹 4 点奇迹伤害（长针游刃）',
    },
    clockCharge: {
        name: '⚠️ 零点蓄力', kind: 'buff', stack: 'flag', permanent: true,
        text: '正在蓄力「午夜钟鸣」：在敌人行动前击破其全部格挡即可打断并令其陷入 1 回合脆弱',
    },
};

/**
 * 化合物可能带来的随机状态：**当前所有状态**，除了下面这几个
 * （闭关 / 封印 / 苦修 / 停滞 —— 给了也没意义或者太赖；飞行是天使专属）。
 * 直接从 STATUS 派生，以后加状态会自动进池子。
 */
export const POTION_EXCLUDE = ['noDraw', 'noShieldHeal', 'ascetic', 'stall', 'flight',
    'stun', 'taunt', 'coinUp', 'anyMinor', 'loversNext', 'deepSin', 'swordUp', 'strAwaken',
    'clockAccel', 'timeSlow', 'thorns', 'clockCharge'];
export const POTION_POOL = Object.keys(STATUS).filter((k) => !POTION_EXCLUDE.includes(k));
/** PvE 专属状态（PvP 喝化合物时不抽出） */
export const PVE_ONLY_STATUS = new Set(['vuln', 'delusionAtk']);

/**
 * 恶魔交易的卡池（不含契约）与按卡分级定价。
 * 之后往这里加牌会自动参与归一化，不用改概率代码。
 */
export const DEAL_POOL = ['gaze', 'guard', 'blood'];
export const DEAL_COST = { blood: 8, gaze: 6, guard: 6, contract: 5 };

/**
 * 每格出现各类牌的概率。
 * 设 x = DEAL_POOL.length，非契约牌每张出现概率 p，契约出现概率 p/3，
 * 归一化：x·p + p/3 = 1  →  p = 3/(3x+1)，契约 = 1/(3x+1)
 * x=3 时：非契约各 30%，契约 10%，合计 100%。
 */
export function dealOdds() {
    const x = DEAL_POOL.length;
    const contract = 1 / (3 * x + 1);
    const each = 3 * contract;
    return { x, contract, each, total: x * each + contract };
}

/** 22 张大阿卡纳 */
export const MAJORS = [
    {
        id: 0, slug: '00-the-fool', name: '愚者',
        up: [{ t: 'randomPlay', n: 3 }, { t: 'draw', n: 3 }],
        upText: '随机打出手中 3 张可用的牌，并抽 3 张',
        rev: [{ t: 'discardAll', atkPerCard: 2 }],
        revText: '丢弃所有手牌，每张使自己本回合攻击力 +2',
    },
    {
        id: 1, slug: '01-the-magician', name: '魔术师',
        up: [{ t: 'gain', card: 'sword', n: 1 }, { t: 'gain', card: 'cup', n: 1 }, { t: 'gain', card: 'coin', n: 1 }, { t: 'gain', card: 'wand', n: 1 }],
        upText: '将宝剑、圣杯、星币、权杖各一张加入手牌',
        rev: [{ t: 'hideEnemy' }], revText: '对手的下一回合无法看到大牌牌面，且抽牌数 -1',
    },
    {
        id: 2, slug: '02-the-high-priestess', name: '女祭司',
        up: [{ t: 'gainIntuition', n: 2 }],
        upText: '获得 2 张随机小牌，带「直觉之」前缀（使用不消耗出牌数）',
        rev: [{ t: 'status', s: 'noDraw', target: 'enemy', turns: 2 }],
        revText: '使对手接下来 2 个回合开始时无法抽牌',
    },
    {
        id: 3, slug: '03-the-empress', name: '皇后',
        up: [{ t: 'gain', card: 'coin', n: 3 }], upText: '获得 3 张星币',
        rev: [{ t: 'handDiff', per: 2 }],
        revText: '对手手牌每比你多一张，就受到 2 点奇迹伤害',
    },
    {
        id: 4, slug: '04-the-emperor', name: '皇帝',
        up: [{ t: 'gain', card: 'sword', n: 3 }, { t: 'playBonus', n: 1 }],
        upText: '获得 3 张宝剑，本回合出牌数 +1',
        rev: [{ t: 'damage', n: 6, target: 'enemy' }, { t: 'status', s: 'noShieldHeal', target: 'enemy', turns: 2 }],
        revText: '对对手造成 6 点奇迹伤害，接下来 2 回合内无法获得格挡与回复生命',
    },
    {
        id: 5, slug: '05-the-hierophant', name: '教皇',
        up: [{ t: 'gain', card: 'cup', n: 4 }], upText: '获得 4 张圣杯',
        rev: [{ t: 'convertCups', max: 4 }], revText: '把手中最多 4 张圣杯转化为「化合物」',
    },
    {
        id: 6, slug: '06-the-lovers', name: '恋人',
        up: [{ t: 'heal', n: 6, target: 'self' }], upText: '回复 6 点生命',
        rev: [{ t: 'steal', n: 2 }], revText: '将对手随机两张手牌转移到自己手牌',
    },
    {
        id: 7, slug: '07-the-chariot', name: '战车',
        up: [{ t: 'powerStrike', n: 5 }, { t: 'destroy', n: 3 }],
        upText: '破坏对手随机 3 张手牌；若你已有「力量」，额外对对手造成 5 点物理伤害',
        rev: [
            { t: 'damage', n: 8, target: 'random' }, { t: 'damage', n: 8, target: 'random' },
            { t: 'damage', n: 8, target: 'random' }, { t: 'damage', n: 8, target: 'random' },
        ],
        revText: '随机对场上各人判定 4 次，每次 8 点奇迹伤害',
    },
    {
        id: 8, slug: '08-strength', name: '力量',
        up: [{ t: 'status', s: 'strength', target: 'self', stacks: 1 }],
        upText: '获得 1 层「力量」',
        rev: [{ t: 'status', s: 'softleg', target: 'self', stacks: 1 }], revText: '获得 1 层逃避',
    },
    {
        id: 9, slug: '09-the-hermit', name: '隐士',
        up: [{ t: 'gain', card: 'wand', n: 3 }, { t: 'playBonus', n: 1 }],
        upText: '获得 3 张权杖，本回合出牌数 +1',
        rev: [{ t: 'status', s: 'noDraw', target: 'self', turns: 2 }, { t: 'status', s: 'solitude', target: 'self', stacks: 3 }],
        revText: '接下来 2 回合无法抽牌，获得 3 层「孤高」',
    },
    {
        id: 10, slug: '10-wheel-of-fortune', name: '命运之轮',
        up: [{ t: 'wheel', side: 'up' }], upText: '翻出 3 张新牌，选 1 张触发其正位效果',
        rev: [{ t: 'wheel', side: 'rev' }], revText: '翻出 3 张新牌，选 1 张触发其逆位效果',
    },
    {
        id: 11, slug: '11-justice', name: '正义',
        up: [{ t: 'convertSwords', to: 'justice' }], upText: '将手中的宝剑转化为「正义圣剑」',
        rev: [{ t: 'removeShield' }, { t: 'status', s: 'guilty', target: 'enemy' }],
        revText: '移除对手的格挡，并使对手获得「罪孽」（永久）',
    },
    {
        id: 12, slug: '12-the-hanged-man', name: '倒吊人',
        up: [{ t: 'skipPhase' }],
        upText: '跳过本回合的出牌与攻击阶段；下回合出牌数翻倍、所有来源的格挡翻倍',
        rev: [{ t: 'loseHp', n: 8 }, { t: 'extraTurn' }],
        revText: '直接流失 8 点生命（无视格挡与增伤），该回合结束后获得一个额外回合',
    },
    {
        id: 13, slug: '13-death', name: '死亡',
        up: [{ t: 'status', s: 'weak', target: 'enemy', turns: 4 }],
        upText: '使对手获得「虚弱」，持续 4 回合',
        rev: [{ t: 'trueDamage' }],
        revText: '本回合造成的所有伤害无视对手的防御与格挡（真实伤害）',
    },
    {
        id: 14, slug: '14-temperance', name: '节制',
        up: [{ t: 'shield', n: 8, target: 'self' }], upText: '获得 8 点格挡',
        rev: [{ t: 'loseHp', n: 4 }, { t: 'status', s: 'extraPlay', target: 'self', turns: 3 }],
        revText: '直接流失 4 点生命（无视格挡与增伤），接下来 3 回合「贪欲」（出牌数 +1）',
    },
    {
        id: 15, slug: '15-the-devil', name: '恶魔',
        up: [{ t: 'devilDeal' }], upText: '进入「恶魔交易」：以生命为代价兑换特殊卡牌',
        rev: [{ t: 'debuffShield' }], revText: '抵消下一次获得的负面效果',
    },
    {
        id: 16, slug: '16-the-tower', name: '塔',
        up: [{ t: 'discardHalf', dmgPer: 2 }],
        upText: '双方各随机丢弃一半手牌，并按丢弃张数×2 受到伤害',
        rev: [{ t: 'immuneNext' }], revText: '免疫下一次受到的攻击伤害',
    },
    {
        id: 17, slug: '17-the-star', name: '星星',
        up: [{ t: 'convertChoose', to: 'hope', max: 4 }], upText: '选择至多 4 张手牌转化为「希望」',
        rev: [{ t: 'convertRandom', n: 2, to: 'despair', target: 'enemy' }],
        revText: '将对手随机两张手牌转化为「绝望」',
    },
    {
        id: 18, slug: '18-the-moon', name: '月亮',
        up: [{ t: 'status', s: 'delusion', target: 'enemy', turns: 3 }],
        upText: '为对手施加「幻觉」，持续 3 回合（使用手牌时 25% 变牌；使用大牌时 25% 变成相反位）',
        rev: [{ t: 'peekTwo' }, { t: 'handBuff', n: 1 }],
        revText: '看到接下来两张牌，本回合所有手牌数值 +1',
    },
    {
        id: 19, slug: '19-the-sun', name: '太阳',
        up: [{ t: 'purge', target: 'self', kind: 'debuff' }, { t: 'heal', n: 3, target: 'self' }],
        upText: '清除自身所有负面效果，并回复 3 点生命',
        rev: [{ t: 'purge', target: 'enemy', kind: 'buff' }, { t: 'damage', n: 3, target: 'enemy' }],
        revText: '清除敌人身上所有增益效果，并造成 3 点奇迹伤害',
    },
    {
        id: 20, slug: '20-judgement', name: '审判',
        up: [{ t: 'draw', n: 1 }, { t: 'execute', base: 20, guilty: 40 }],
        upText: '抽 1 张小牌；对手血量低于 20 直接死亡（罪孽则为 40）',
        rev: [{ t: 'loseHpDamage', ratio: 0.2 }, { t: 'coinShield', per: 3 }],
        revText: '对对手造成自己已损失生命值 20% 的奇迹伤害；若手中有星币，消耗全部星币，每张获得 3 点格挡',
    },
    {
        id: 21, slug: '21-the-world', name: '世界',
        up: [{ t: 'gainRandom', n: 3, target: 'self' }, { t: 'playAll' }],
        upText: '获得 3 张随机小牌，若你有 16 张手牌则打出所有可打出的牌',
        rev: [{ t: 'forceFool', drawDiscarded: true }],
        revText: '丢弃全部手牌，并重抽等量的小牌；你的下一张大牌变为「愚者」',
    },
];

export const MAJOR_BY_ID = new Map(MAJORS.map((c) => [c.id, c]));

/* ============================================================
   PvE：大牌改版 / 觉醒
   ============================================================ */

/**
 * PvE 专用的大牌改动。只写要改的那一位，其余沿用原版。
 * 目标语义（PvE）：
 *   enemy  单体：当前集火目标（伤害 / 状态 / 去盾 / 拆牌统一遵循单体语义）
 *   all    所有敌人
 *   allies 所有队友（含自己）
 */
export const PVE_MAJOR = {
    1: {
        revText: '本回合所有小牌都可以当成任意小牌使用（出牌时选一种）；出牌数 +1',
        rev: [{ t: 'anyMinor' }, { t: 'playBonus', n: 1 }],
    },
    2: {
        revText: '使所有敌人获得「脆弱」（受到伤害 +25%），持续 2 回合',
        rev: [{ t: 'status', s: 'vuln', target: 'all', turns: 2 }],
    },
    3: {
        revText: '自身每有 2 个手牌空位，就对敌人造成 3 点奇迹伤害',
        rev: [{ t: 'emptyHandDamage', per: 3, perSlots: 2 }],
    },
    6: {
        revText: '下一次攻击附带敌人已损失生命值 10% 的真实伤害',
        rev: [{ t: 'loversNext', ratio: 0.1, mode: 'lost' }],
    },
    7: {
        upText: '使敌人晕眩一回合（晕眩：该敌人跳过自己的下一个回合）',
        up: [{ t: 'status', s: 'stun', target: 'enemy', turns: 1 }],
        revText: '进行 4 次随机判定：判定为敌方 → 对随机一名敌人造成 8 点奇迹伤害；判定为我方 → 对我方全体造成 2 点奇迹伤害',
        rev: [{ t: 'gambleSides', times: 4, foeN: 8, allyN: 2 }],
    },
    16: {
        upText: '随机丢弃自己一半手牌，对敌人造成「丢弃张数 × 3」的奇迹伤害',
        up: [{ t: 'discardHalfSelf', dmgPer: 3 }],
    },
    17: {
        revText: '将自己的一张手牌转变为「绝望」，并获得 1 张「感受绝望」',
        rev: [{ t: 'corruptOne' }],
    },
    18: {
        upText: '为所有敌人施加「幻觉·失手」：攻击有 25% 概率失败，持续 2 回合',
        up: [{ t: 'status', s: 'delusionAtk', target: 'all', turns: 2 }],
        revText: '看到团队下一回合分别会抽到什么牌，本回合所有手牌数值 +1',
        rev: [{ t: 'teamPeek' }, { t: 'handBuff', n: 1 }],
    },
    19: {
        upText: '选择一名玩家，清除其身上的所有负面效果，并回复 3 点生命',
        up: [{ t: 'choosePurge', kind: 'debuff', side: 'ally', heal: 3 }],
        revText: '选择一名敌人（只有一名敌人时自动选中），清除其身上的所有增益效果，并造成 3 点奇迹伤害',
        rev: [{ t: 'choosePurge', kind: 'buff', side: 'enemy', dmg: 3 }],
    },
    20: {
        upText: '抽 1 张小牌；目标敌人每有 1 个负面状态，造成 6 点奇迹伤害',
        up: [{ t: 'draw', n: 1 }, { t: 'judgeDebuffs', per: 6 }],
    },
};

/** 可觉醒的塔罗牌（14 张；每次打完小怪从尚未觉醒的牌中随机抽 4 张投票） */
export const AWAKENABLE = [0, 1, 2, 3, 4, 6, 8, 10, 11, 13, 17, 19, 20, 21];
/** 每次觉醒投票展示的随机候选张数 */
export const AWAKEN_CHOICE_COUNT = 4;

/** 觉醒后的效果（正/逆位都替换） */
export const MAJOR_AWAKEN = {
    0: {
        upText: '所有玩家随机打出 4 张可以打出的手牌，然后抽 4 张牌',
        up: [{ t: 'randomPlayAll', n: 4 }, { t: 'draw', n: 4, target: 'allies' }],
        revText: '选择任意张手牌丢弃，每丢弃 1 张使自己本回合攻击力 +3',
        rev: [{ t: 'discardChoose', atkPer: 3 }],
    },
    1: {
        upText: '所有玩家获得宝剑、圣杯、星币、权杖各 1 张；自身本回合出牌数 +1',
        up: [
            { t: 'gain', card: 'sword', n: 1, target: 'allies' },
            { t: 'gain', card: 'cup', n: 1, target: 'allies' },
            { t: 'gain', card: 'coin', n: 1, target: 'allies' },
            { t: 'gain', card: 'wand', n: 1, target: 'allies' },
            { t: 'playBonus', n: 1 },
        ],
        revText: '所有玩家获得 1 回合「万象」（小牌可当任意小牌使用）；自身本回合出牌数 +2，且本回合所有手牌数值 +1',
        rev: [
            { t: 'status', s: 'anyMinor', target: 'allies', turns: 1 },
            { t: 'playBonus', n: 2 },
            { t: 'handBuff', n: 1 },
        ],
    },
    2: {
        upText: '所有玩家获得 2 张随机「直觉之」小牌（使用不消耗出牌数）',
        up: [{ t: 'gainIntuition', n: 2, target: 'allies' }],
        revText: '所有敌人获得 3 回合「脆弱」（受伤 +25%）与 2 回合「虚弱」（物理伤 -25%）',
        rev: [
            { t: 'status', s: 'vuln', target: 'all', turns: 3 },
            { t: 'status', s: 'weak', target: 'all', turns: 2 },
        ],
    },
    3: {
        upText: '所有玩家获得 3 张星币；所有玩家本场战斗星币伤害 +2',
        up: [
            { t: 'gain', card: 'coin', n: 3, target: 'allies' },
            { t: 'status', s: 'coinUp', target: 'allies', stacks: 2 },
        ],
        revText: '选择任意张手牌丢弃，每丢弃 1 张获得 2 点格挡；随后自身每有 1 个手牌空位，对所有敌人造成 2 点奇迹伤害',
        rev: [{ t: 'discardChoose', shieldPer: 2, emptySlotDmg: 2, target: 'all' }],
    },
    4: {
        upText: '所有玩家获得 3 张宝剑；所有玩家本场战斗宝剑数值 +1，本回合出牌数 +1',
        up: [
            { t: 'gain', card: 'sword', n: 3, target: 'allies' },
            { t: 'status', s: 'swordUp', target: 'allies', stacks: 1 },
            { t: 'status', s: 'extraPlay', target: 'allies', stacks: 1, turns: 1 },
        ],
        revText: '移除所有敌人的格挡，对敌人造成 10 点奇迹伤害，并使其获得 4 回合「封印」',
        rev: [
            { t: 'removeShield', target: 'all' },
            { t: 'damage', n: 10, target: 'all' },
            { t: 'status', s: 'noShieldHeal', target: 'all', turns: 4 },
        ],
    },
    6: {
        upText: '为所有玩家回复 6 点生命，并使所有玩家抽 2 张牌',
        up: [{ t: 'heal', n: 6, target: 'allies' }, { t: 'draw', n: 2, target: 'allies' }],
        revText: '下一次攻击附带敌人最大生命值 10% 的真实伤害（单次上限 35 点）',
        rev: [{ t: 'loversNext', ratio: 0.1, mode: 'max', cap: 35 }],
    },
    8: {
        upText: '所有玩家获得 1 层「✨觉醒·力量」（不可被涤罪潮清除），自身额外获得 1 层',
        up: [
            { t: 'status', s: 'strAwaken', target: 'allies', stacks: 1 },
            { t: 'status', s: 'strAwaken', target: 'self', stacks: 1 },
        ],
        revText: '所有玩家获得 2 层「逃避」（50% 物理闪避，成功时消耗一层）',
        rev: [{ t: 'status', s: 'softleg', target: 'allies', stacks: 2 }],
    },
    10: {
        upText: '翻出 5 张新的塔罗牌，选 1 张使其正位效果触发两次',
        up: [{ t: 'awakenWheel', count: 5, side: 'up' }],
        revText: '翻出 5 张新的塔罗牌，选 1 张使其逆位效果触发两次',
        rev: [{ t: 'awakenWheel', count: 5, side: 'rev' }],
    },
    11: {
        upText: '所有玩家手中的宝剑转化为「正义圣剑」；所有玩家每回合第一张正义圣剑使出牌数 +1',
        up: [{ t: 'convertSwordsAll' }, { t: 'justiceFirst' }],
        revText: '移除所有敌人的格挡，并使其获得「罪孽深重」（受到伤害 +3，格挡与回复 -25%）',
        rev: [
            { t: 'removeShield', target: 'all' },
            { t: 'status', s: 'deepSin', target: 'all' },
        ],
    },
    13: {
        upText: '所有敌人获得 4 回合「虚弱」与 3 回合「流血」；所有玩家获得 6 点格挡',
        up: [
            { t: 'status', s: 'weak', target: 'all', turns: 4 },
            { t: 'status', s: 'bleed', target: 'all', turns: 3 },
            { t: 'shield', n: 6, target: 'allies' },
        ],
        revText: '所有玩家获得 1 回合「终结」（伤害无视防御与格挡）；自身本回合出牌数 +1',
        rev: [
            { t: 'status', s: 'trueDmg', target: 'allies', turns: 1 },
            { t: 'playBonus', n: 1 },
        ],
    },
    17: {
        upText: '自身选择至多 5 张手牌转化为「希望」；其余队友各将随机 2 张普通/废牌转化为「希望」',
        up: [
            { t: 'convertChoose', to: 'hope', max: 5 },
            { t: 'convertAlliesHope', n: 2 },
        ],
        revText: '选择 1 张手牌转化为「绝望」，获得 2 张「感受绝望」，并回复 5 点生命',
        rev: [
            { t: 'heal', n: 5, target: 'self' },
            { t: 'corruptOne', feelCount: 2 },
        ],
    },
    19: {
        upText: '所有玩家清除全部负面效果，回复 4 点生命，并获得 1 层「庇护」',
        up: [
            { t: 'purge', target: 'allies', kind: 'debuff' },
            { t: 'heal', n: 4, target: 'allies' },
            { t: 'status', s: 'debuffShield', target: 'allies', stacks: 1 },
        ],
        revText: '清除所有敌人的全部增益效果，并对每名敌人造成 5 + 其被清除增益数 × 3 点奇迹伤害',
        rev: [{ t: 'purgeBurst', target: 'all', kind: 'buff', base: 5, per: 3 }],
    },
    20: {
        upText: '抽 2 张小牌；对所有敌人造成 4 + 其负面状态数 × 6 点奇迹伤害（基础上限 34 点）',
        up: [
            { t: 'draw', n: 2 },
            { t: 'judgeDebuffs', base: 4, per: 6, cap: 34, target: 'all' },
        ],
        revText: '对所有敌人造成自身已损生命 30%（最低 6、上限 30）的奇迹伤害；消耗自身全部星币，每张使全队获得 3 点格挡',
        rev: [
            { t: 'loseHpDamage', ratio: 0.3, target: 'all', min: 6, cap: 30 },
            { t: 'coinShield', per: 3, target: 'allies' },
        ],
    },
    21: {
        upText: '所有玩家获得 3 张随机小牌；自身手牌每满 5 张本回合出牌数 +1；满 16 张时免费打出所有可打出的牌',
        up: [
            { t: 'gainRandom', n: 3, target: 'allies' },
            { t: 'handPlayBonus', per: 5 },
            { t: 'playAll' },
        ],
        revText: '丢弃全部手牌，重抽等量 +2 张小牌；你的下一张大牌变为随机一张已觉醒的塔罗牌（若无则为愚者）',
        rev: [{ t: 'forceAwakenOrFool', extraDraw: 2 }],
    },
};

/**
 * 取某张大牌在当前模式下真正生效的正逆位效果与文案。
 * opts: { pve, awakened }
 */
export function majorVariant(card, { pve = false, awakened = false } = {}) {
    const base = { up: card.up, rev: card.rev, upText: card.upText, revText: card.revText };
    if (awakened && MAJOR_AWAKEN[card.id]) {
        return { ...base, ...MAJOR_AWAKEN[card.id], awakened: true };
    }
    if (pve && PVE_MAJOR[card.id]) return { ...base, ...PVE_MAJOR[card.id] };
    return base;
}

/**
 * 盲人的单牌直觉标签（每张大牌仅 1 个总标签，不区分正逆位，避免轻易避坑）：
 *   ⚔ 征伐（5 张）：皇帝 / 战车 / 正义 / 死亡 / 审判
 *   🛡 守护（5 张）：恋人 / 力量 / 隐士 / 节制 / 太阳
 *   🃏 织牌（7 张）：愚者 / 魔术师 / 女祭司 / 皇后 / 教皇 / 星星 / 世界
 *   🌀 诡命（5 张）：命运之轮 / 倒吊人 / 恶魔 / 塔 / 月亮
 */
const BLIND_HINTS = {
    0: '🃏 织牌',
    1: '🃏 织牌',
    2: '🃏 织牌',
    3: '🃏 织牌',
    4: '⚔ 征伐',
    5: '🃏 织牌',
    6: '🛡 守护',
    7: '⚔ 征伐',
    8: '🛡 守护',
    9: '🛡 守护',
    10: '🌀 诡命',
    11: '⚔ 征伐',
    12: '🌀 诡命',
    13: '⚔ 征伐',
    14: '🛡 守护',
    15: '🌀 诡命',
    16: '🌀 诡命',
    17: '🃏 织牌',
    18: '🌀 诡命',
    19: '🛡 守护',
    20: '⚔ 征伐',
    21: '🃏 织牌',
};

export function blindHintOf(id) {
    return BLIND_HINTS[id] ?? '🌀 诡命';
}

/** PvE 怪物技能伤害按人数缩放的 atk 增量加成（单人不变；多人单体 +delta，全体 +ceil(delta/2)） */
export function foeScaledDamage(foe, op) {
    const base = op?.n ?? 0;
    if (!foe || foe.side !== 'foe') return base;
    const baseAtk = foe.baseAtk ?? foe.stage?.atk ?? foe.atk ?? 0;
    const delta = Math.max(0, (foe.atk ?? baseAtk) - baseAtk);
    if (delta <= 0) return base;
    return op?.target === 'all' ? base + Math.ceil(delta / 2) : base + delta;
}

/** PvE 怪物回血/格挡按人数缩放（1/2/3/4 人系数：1.0 / 1.3 / 1.6 / 1.9） */
export function foeScaledSupport(foe, n, playerCount = 1) {
    const base = n ?? 0;
    if (!foe || foe.side !== 'foe' || base <= 0) return base;
    const pc = Math.max(1, Math.min(4, foe.playerCount ?? playerCount ?? 1));
    return Math.max(1, Math.round(base * (0.7 + 0.3 * pc)));
}

/** 把怪物招式描述里的基础伤害/回复/格挡替换为多人缩放后的真实数值 */
export function formatFoeMoveDesc(foe, move) {
    let desc = move?.desc ?? '';
    const dmgOp = (move?.ops ?? []).find((o) => o.t === 'damage');
    if (dmgOp) {
        const scaled = foeScaledDamage(foe, dmgOp);
        if (scaled !== dmgOp.n) {
            desc = desc.replace(new RegExp(`(造成|受到) ${dmgOp.n} 点`), `$1 ${scaled} 点`);
        }
    }
    const healOp = (move?.ops ?? []).find((o) => o.t === 'heal');
    if (healOp) {
        const scaled = foeScaledSupport(foe, healOp.n);
        if (scaled !== healOp.n) {
            desc = desc.replace(new RegExp(`回复 ${healOp.n} 点`), `回复 ${scaled} 点`);
        }
    }
    const shieldOp = (move?.ops ?? []).find((o) => o.t === 'shield');
    if (shieldOp) {
        const scaled = foeScaledSupport(foe, shieldOp.n);
        if (scaled !== shieldOp.n) {
            desc = desc.replace(new RegExp(`(获得|与) ${shieldOp.n} 点格挡`), `$1 ${scaled} 点格挡`);
        }
    }
    return desc;
}

/* ============================================================
   PvE：怪物与地图
   ============================================================ */

/** 怪物数值随玩家人数缩放：血量 ×(0.35+0.65n)（1/2/3/4 人：1.0/1.65/2.3/2.95），攻击 ×(1+0.2(n-1)) */
export function monsterStats(stage, playerCount = 1) {
    const n = Math.max(1, Math.min(4, playerCount));
    return {
        hp: Math.max(1, Math.round(stage.hp * (0.35 + 0.65 * n))),
        atk: Math.max(0, Math.round(stage.atk * (1 + 0.2 * (n - 1)))),
        def: stage.def ?? 0,
        dmgReduce: stage.dmgReduce ?? 0,
    };
}

/**
 * 怪物招式：ops 词表与玩家侧一致，target 也一致（enemy = 一名玩家 / all = 全体玩家）。
 * rotation 是招式下标轮转表，不写就按 0,1,2… 顺序循环。
 * phase 表示 Boss 阶段（血量 65% / 35% 两个分界）解锁。
 */
export const PVE_MONSTERS = {
    dockhand: {
        id: 'dockhand', kind: 'minion', name: '码头水手', title: '被潮水灌醉的苦力',
        desc: '在码头扛了三十年货，如今只想把所有人都拖进水里陪他喝酒。',
        hp: 62, atk: 5, def: 1,
        rotation: [0, 1, 0, 2, 0, 1],
        moves: [
            {
                name: '铁钩横扫', desc: '对血量最少的玩家造成 8 点物理伤害',
                ops: [{ t: 'damage', n: 8, kind: 'physical', target: 'lowestHp' }],
            },
            {
                name: '翻口袋', desc: '破坏手牌最多的玩家 2 张手牌，并对其造成 5 点物理伤害（不会拆掉浸水的货单）',
                ops: [
                    { t: 'destroy', n: 2, target: 'mostHand' },
                    { t: 'damage', n: 5, kind: 'physical', target: 'mostHand' },
                ],
            },
            {
                name: '灌烈酒', desc: '获得 1 层「力量」和 7 点格挡，对随机一名玩家造成 5 点奇迹伤害',
                ops: [
                    { t: 'status', s: 'strength', target: 'self', stacks: 1 },
                    { t: 'shield', n: 7, target: 'self' },
                    { t: 'damage', n: 5, kind: 'miracle', target: 'random' },
                ],
            },
        ],
    },
    tidepriest: {
        id: 'tidepriest', kind: 'minion', name: '潮汐祭司', title: '对着海雾念祷文的人',
        desc: '没人知道他的祷词是念给谁听的。海雾会顺着他的手指，钻进你们的脑子。',
        hp: 56, atk: 3, def: 0,
        rotation: [0, 1, 0, 2],
        moves: [
            {
                name: '潮声祷言', desc: '对所有玩家造成 6 点奇迹伤害并施加 1 回合「虚弱」',
                ops: [
                    { t: 'damage', n: 6, kind: 'miracle', target: 'all' },
                    { t: 'status', s: 'weak', target: 'all', turns: 1 },
                ],
            },
            {
                name: '塞满口袋', desc: '所有玩家各获得 3 张「浸水的货单」（只占手牌位、无法打出），并受到 3 点物理伤害',
                ops: [
                    { t: 'gain', card: 'junk', n: 3, target: 'all' },
                    { t: 'damage', n: 3, kind: 'physical', target: 'all' },
                ],
            },
            {
                name: '海雾', desc: '对所有玩家造成 4 点奇迹伤害并施加 2 回合「幻觉·失手」；自身回复 8 点生命并获得 5 点格挡',
                ops: [
                    { t: 'damage', n: 4, kind: 'miracle', target: 'all' },
                    { t: 'status', s: 'delusionAtk', target: 'all', turns: 2 },
                    { t: 'heal', n: 8, target: 'self' },
                    { t: 'shield', n: 5, target: 'self' },
                ],
            },
        ],
    },
    colossus: {
        id: 'colossus', kind: 'boss', name: '港口主宰·铁锚巨像', title: '港口真正的主人',
        desc: '整座港口都是用它的铁锚压住的。它一睁眼，潮水就会淹到你们的膝盖。',
        hp: 180, atk: 9, def: 3, dmgReduce: 1,
        phases: [
            { below: 0.65, log: '⚙️ 锈壳裂开，露出里面幽蓝的深渊炮口……' },
            { below: 0.35, log: '💀 铁锚巨像开始崩坏：从这一回合起，它每回合会行动两次！' },
        ],
        // 血量低于 35% 后追加一次行动
        extraActionPhase: 2,
        // 出招顺序（按 moves 数组顺序，phase 只控制解锁）：
        // 铁壳 → 涨潮(塞废牌) → 锚链横扫 → 深渊炮击 → 涤罪潮 → 拖入海底 → 咆哮 → 处刑 → 崩坏
        moves: [
            {
                name: '铁壳', phase: 0, desc: '获得 14 点格挡与 1 层「力量」',
                ops: [
                    { t: 'shield', n: 14, target: 'self' },
                    { t: 'status', s: 'strength', target: 'self', stacks: 1 },
                ],
            },
            {
                name: '涨潮', phase: 0, desc: '对所有玩家造成 6 点奇迹伤害，并各塞 2 张「浸水的货单」',
                ops: [
                    { t: 'damage', n: 6, kind: 'miracle', target: 'all' },
                    { t: 'gain', card: 'junk', n: 2, target: 'all' },
                ],
            },
            {
                name: '锚链横扫', phase: 0, desc: '对所有玩家造成 9 点物理伤害',
                ops: [{ t: 'damage', n: 9, kind: 'physical', target: 'all' }],
            },
            {
                name: '深渊炮击', phase: 0, desc: '对血量最少的玩家造成 16 点奇迹伤害（无视防御）',
                ops: [{ t: 'damage', n: 16, kind: 'miracle', target: 'lowestHp', ignoreDef: true }],
            },
            {
                name: '涤罪潮', phase: 1, desc: '移除所有玩家身上各 1 层普通增益效果（不影响觉醒专属增益），自身回复 22 点生命',
                ops: [
                    { t: 'purge', target: 'all', kind: 'buff', skipAwaken: true, oneLayer: true },
                    { t: 'heal', n: 22, target: 'self' },
                ],
            },
            {
                name: '拖入海底', phase: 1, desc: '破坏手牌最多的玩家 3 张手牌，并对其造成 7 点物理伤害（不会拆掉浸水的货单）',
                ops: [
                    { t: 'destroy', n: 3, target: 'mostHand' },
                    { t: 'damage', n: 7, kind: 'physical', target: 'mostHand' },
                ],
            },
            {
                name: '咆哮', phase: 1, desc: '所有玩家获得 2 回合「脆弱」；自身获得 1 层「力量」',
                ops: [
                    { t: 'status', s: 'vuln', target: 'all', turns: 2 },
                    { t: 'status', s: 'strength', target: 'self', stacks: 1 },
                ],
            },
            {
                name: '处刑', phase: 1, desc: '对防御最低的玩家造成 22 点物理伤害',
                ops: [{ t: 'damage', n: 22, kind: 'physical', target: 'lowestDef' }],
            },
            {
                name: '崩坏', phase: 2, desc: '对所有玩家造成 6 点奇迹伤害，并施加 1 回合「脆弱」',
                ops: [
                    { t: 'damage', n: 6, kind: 'miracle', target: 'all' },
                    { t: 'status', s: 'vuln', target: 'all', turns: 1 },
                ],
            },
        ],
    },

    /* ===== 失时钟楼（地图 2） ===== */
    bellguard: {
        id: 'bellguard', kind: 'minion', name: '青铜钟卫', title: '守门的重甲发条',
        desc: '沉默地挡在表盘之前，举盾为同伴抵御一切冲锋。',
        hp: 42, atk: 4, def: 2,
        rotation: [0, 1, 2],
        moves: [
            {
                name: '铜钟架势', desc: '使所有敌人获得 6 点格挡，并对血量最少的玩家造成 5 点物理伤害',
                ops: [
                    { t: 'shield', n: 6, target: 'allies' },
                    { t: 'damage', n: 5, kind: 'physical', target: 'lowestHp' },
                ],
            },
            {
                name: '钝锤敲击', desc: '对防御最低的玩家造成 8 点物理伤害',
                ops: [{ t: 'damage', n: 8, kind: 'physical', target: 'lowestDef' }],
            },
            {
                name: '共振护幕', desc: '自身获得 8 点格挡与 1 层「力量」',
                ops: [
                    { t: 'shield', n: 8, target: 'self' },
                    { t: 'status', s: 'strength', target: 'self', stacks: 1 },
                ],
            },
        ],
    },
    tuner: {
        id: 'tuner', kind: 'minion', name: '发条调音师', title: '校对齿轮的幕后人',
        desc: '脆弱但危险：放任它继续拧紧发条，前排的铁皮会越打越硬。',
        hp: 30, atk: 3, def: 0,
        rotation: [0, 1, 2],
        moves: [
            {
                name: '上紧发条', desc: '所有敌人获得 1 层「力量」与 4 点格挡',
                ops: [
                    { t: 'status', s: 'strength', target: 'allies', stacks: 1 },
                    { t: 'shield', n: 4, target: 'allies' },
                ],
            },
            {
                name: '校准修复', desc: '为血量比例最低的敌人回复 10 点生命，并对随机一名玩家造成 4 点奇迹伤害',
                ops: [
                    { t: 'heal', n: 10, target: 'allyLowestHp' },
                    { t: 'damage', n: 4, kind: 'miracle', target: 'random' },
                ],
            },
            {
                name: '刺耳音叉', desc: '对所有玩家造成 4 点奇迹伤害并施加 1 回合「脆弱」',
                ops: [
                    { t: 'damage', n: 4, kind: 'miracle', target: 'all' },
                    { t: 'status', s: 'vuln', target: 'all', turns: 1 },
                ],
            },
        ],
    },
    shorthand: {
        id: 'shorthand', kind: 'minion', name: '短针重锤', title: '迟缓却致命的时针',
        desc: '每一次抬锤都在蓄力，躲不开或控不住就会被砸进钟面。',
        hp: 44, atk: 5, def: 1,
        rotation: [0, 1, 2],
        moves: [
            {
                name: '齿轮蓄力', desc: '自身获得 8 点格挡与 1 层「力量」，准备下回合重击',
                ops: [
                    { t: 'shield', n: 8, target: 'self' },
                    { t: 'status', s: 'strength', target: 'self', stacks: 1 },
                ],
            },
            {
                name: '整点重砸', desc: '对血量最少的玩家造成 13 点物理伤害',
                ops: [{ t: 'damage', n: 13, kind: 'physical', target: 'lowestHp' }],
            },
            {
                name: '余震横扫', desc: '对所有玩家造成 5 点物理伤害',
                ops: [{ t: 'damage', n: 5, kind: 'physical', target: 'all' }],
            },
        ],
    },
    longhand: {
        id: 'longhand', kind: 'minion', name: '长针游刃', title: '高速切削的分针',
        desc: '刀刃般的细长指针会反震一切近身蛮力，更怕奇迹与星币。',
        hp: 34, atk: 4, def: 0,
        rotation: [0, 1, 2],
        moves: [
            {
                name: '反震齿轮', desc: '自身获得 1 回合「⚙️ 齿轮反震」（受物理攻击反弹 4 点奇迹伤）与 5 点格挡',
                ops: [
                    { t: 'status', s: 'thorns', target: 'self', turns: 1 },
                    { t: 'shield', n: 5, target: 'self' },
                ],
            },
            {
                name: '分针疾刺', desc: '对手牌最多的玩家造成 6 点奇迹伤害，并施加 2 回合「流血」',
                ops: [
                    { t: 'damage', n: 6, kind: 'miracle', target: 'mostHand' },
                    { t: 'status', s: 'bleed', target: 'mostHand', turns: 2 },
                ],
            },
            {
                name: '切弦', desc: '对所有玩家造成 4 点物理伤害并施加 1 回合「虚弱」',
                ops: [
                    { t: 'damage', n: 4, kind: 'physical', target: 'all' },
                    { t: 'status', s: 'weak', target: 'all', turns: 1 },
                ],
            },
        ],
    },
    riftgear: {
        id: 'riftgear', kind: 'minion', name: '裂隙发条', title: '时缝中的助推齿轮',
        desc: '不停为司时巨钟注入加速动能，不先拆掉它会让 Boss 高频连动。',
        hp: 26, atk: 2, def: 0,
        rotation: [0, 1],
        moves: [
            {
                name: '注入动能', desc: '为司时巨钟叠加 1 层「⏱ 发条加速」并使所有敌人获得 4 点格挡',
                ops: [
                    { t: 'status', s: 'clockAccel', target: 'allyBoss', stacks: 1 },
                    { t: 'shield', n: 4, target: 'allies' },
                ],
            },
            {
                name: '时缝干扰', desc: '对所有玩家造成 3 点奇迹伤害并施加 1 回合「❄️ 时滞」',
                ops: [
                    { t: 'damage', n: 3, kind: 'miracle', target: 'all' },
                    { t: 'status', s: 'timeSlow', target: 'all', turns: 1 },
                ],
            },
        ],
    },
    clockboss: {
        id: 'clockboss', kind: 'boss', name: '永停主宰·司时巨钟', title: '吞噬整座钟楼时间的巨大摆锤',
        desc: '它用发条加速迫近超频，用午夜钟鸣凝滞全场——但击破它的蓄力护盾，就能让齿轮瞬间卡死。',
        hp: 170, atk: 8, def: 2, dmgReduce: 1,
        phases: [
            {
                below: 0.60,
                log: '⏳ 时间裂隙撕开！一只「裂隙发条」跃入战场，开始为司时巨钟注入加速动能……',
                summon: 'riftgear',
            },
            {
                below: 0.30,
                log: '⚡ 司时巨钟进入永停暴走：每回合结束自动额外获得 1 层「⏱ 发条加速」！',
            },
        ],
        accelPerTurnPhase: 2,
        chargePayoff: {
            name: '午夜钟鸣',
            desc: '对所有玩家造成 12 点奇迹伤害，施加 1 回合「❄️ 时滞」，自身获得 2 层「⏱ 发条加速」',
            ops: [
                { t: 'damage', n: 12, kind: 'miracle', target: 'all' },
                { t: 'status', s: 'timeSlow', target: 'all', turns: 1 },
                { t: 'status', s: 'clockAccel', target: 'self', stacks: 2 },
            ],
        },
        moves: [
            {
                name: '拨快指针', phase: 0, desc: '对所有玩家造成 7 点物理伤害，自身获得 1 层「⏱ 发条加速」与 8 点格挡',
                ops: [
                    { t: 'damage', n: 7, kind: 'physical', target: 'all' },
                    { t: 'status', s: 'clockAccel', target: 'self', stacks: 1 },
                    { t: 'shield', n: 8, target: 'self' },
                ],
            },
            {
                name: '局部时停', phase: 0, desc: '对手牌最多的玩家造成 10 点奇迹伤害，并施加时停（多人晕眩 1 回合 / 单人时滞 1 回合）',
                ops: [
                    { t: 'damage', n: 10, kind: 'miracle', target: 'mostHand' },
                    { t: 'timeFreeze', target: 'mostHand' },
                ],
            },
            {
                name: '零点将至', phase: 0, desc: '获得 18 点格挡并进入「⚠️ 零点蓄力」：下回合将释放「午夜钟鸣」（击破格挡可打断）',
                ops: [
                    { t: 'shield', n: 18, target: 'self' },
                    { t: 'status', s: 'clockCharge', target: 'self' },
                ],
            },
            {
                name: '回溯修复', phase: 1, desc: '回复 18 点生命，并获得 1 层「⏱ 发条加速」',
                ops: [
                    { t: 'heal', n: 18, target: 'self' },
                    { t: 'status', s: 'clockAccel', target: 'self', stacks: 1 },
                ],
            },
            {
                name: '指针绞杀', phase: 1, desc: '对血量最少的玩家造成 16 点物理伤害，并施加 1 回合「❄️ 时滞」',
                ops: [
                    { t: 'damage', n: 16, kind: 'physical', target: 'lowestHp' },
                    { t: 'status', s: 'timeSlow', target: 'lowestHp', turns: 1 },
                ],
            },
        ],
    },
};

/** PvE 地图 */
export const PVE_MAPS = [
    {
        id: 'harbor', name: '港口', subtitle: '潮水带来的东西，得由你们送回去',
        desc: '卸货码头、盐雾、和一盏永远修不好的灯。两个看门的东西后面，是港口真正的主人。',
        bossIntro: '👑 最终战：港口真正的主人。击败它就能离开港口。',
        winLog: '🏆 **通关！** 港口的潮水退了下去，你们活着走了出来。',
        loseLog: '💀 全员倒下，港口把你们留了下来……',
        stages: [
            { ...PVE_MONSTERS.dockhand, boss: false },
            { ...PVE_MONSTERS.tidepriest, boss: false },
            { ...PVE_MONSTERS.colossus, boss: true },
        ],
    },
    {
        id: 'clocktower', name: '失时钟楼', subtitle: '齿轮咬合的滴答声里，时间成了最危险的武器',
        desc: '双怪协同、齿轮反震与时停破招：选好集火顺序、驱散发条加速，并在零点敲响前击破巨钟护盾。',
        bossIntro: '👑 最终战：永停主宰·司时巨钟。打破它的蓄力护盾与加速节奏，让时间重新流动！',
        winLog: '🏆 **通关！** 巨钟的摆锤停下，失时钟楼的时间重新开始流转。',
        loseLog: '💀 全员倒下，你们被永远定格在了零点之前……',
        stages: [
            {
                id: 'clock_s1', name: '钟卫与调音师', kind: 'minion', boss: false,
                title: '双生齿轮',
                desc: '前排青铜钟卫举盾抗伤，后排发条调音师持续回血加攻。',
                foes: [PVE_MONSTERS.bellguard, PVE_MONSTERS.tuner],
            },
            {
                id: 'clock_s2', name: '长短双针', kind: 'minion', boss: false,
                title: '快慢协奏',
                desc: '短针重锤蓄力强袭，长针游刃开启齿轮反震——把握节奏与伤害类型。',
                foes: [PVE_MONSTERS.shorthand, PVE_MONSTERS.longhand],
            },
            { ...PVE_MONSTERS.clockboss, boss: true },
        ],
    },
];
export const PVE_MAP_BY_ID = new Map(PVE_MAPS.map((m) => [m.id, m]));


/** 角色。hidden: 不可在选人界面直接选（恶魔只能通过「契约」获得） */
export const CHARACTERS = [
    {
        id: 'clown', name: '小丑', atk: 2, def: 1, hp: 100, passive: 'peek',
        skill: { type: 'reroll', cd: 3 },
        desc: '可以提前看到自己下一张会抽上来的大牌。主动技「戏谑」（CD3）：重抽自己的下一张塔罗牌（完全随机 1/22），并使本回合出牌数 +1',
    },
    {
        id: 'reader', name: '解读者', atk: 1, def: 1, hp: 90,
        skill: { type: 'both', cd: 3 },
        desc: '同时触发当前大牌的正位与逆位效果（开局即可用）',
    },
    {
        id: 'brute', name: '莽夫', atk: 3, def: 0, hp: 90, passive: 'brute',
        skill: { type: 'warcry', cd: 4 },
        desc: '所有小牌都变成宝剑（手里只会剩下宝剑）；血量低于 50% 时出牌数 +1。PvE 主动技「战吼」（CD4）：获得 1 层「力量」',
    },
    {
        id: 'trader', name: '行商', atk: 0, def: 2, hp: 90,
        skill: { type: 'buy', cd: 2 },
        desc: '出牌阶段可用：用基础卡牌凑够 3 点价值（星币算 2 点）换一把「手枪」（无视格挡 10 点奇迹伤害，PvE 为 12 点）',
    },
    {
        id: 'archaeologist', name: '考古学家', atk: 2, def: 1, hp: 95, passive: 'uniform',
        desc: '抽到各种小牌的概率均等；每 2 回合额外抽 1 张牌且出牌数 +1',
    },
    {
        id: 'blind', name: '盲人', atk: 1, def: 0, hp: 85, passive: 'blind',
        desc: '看不到大阿卡纳的牌面，但能凭直觉感知每张牌的大致类型标签；所有大阿卡纳效果触发两次（命运之轮要凭直觉选两次）',
    },
    {
        id: 'saint', name: '圣女', atk: 1, def: 1, hp: 90,
        skill: { type: 'divine', cd: 0, once: true },
        desc: '一局游戏限一次：从本场战斗中自己使用过的塔罗牌里任选一张（觉醒牌也可以），再选正位或逆位触发其效果。PvE 进入 Boss 战时如果没有可用次数，会补一次',
    },
    {
        id: 'zombie', name: '活尸', atk: 2, def: 2, hp: 40, passive: 'revive',
        desc: '回合结束时回复 1 点生命；死亡时以一半生命（向下取整）重生，并使攻击力 +1。PvE 每次死亡都会自爆，对敌人造成自身最大生命值一半的奇迹伤害',
    },
    {
        id: 'tamer', name: '驯兽师', atk: 0, def: 0, hp: 10, passive: 'beast',
        skill: { type: 'bite', cd: 2 },
        desc: '本体很脆弱，但有忠心猛兽护主：猛兽存活时攻击与承伤都由猛兽承担（猛兽满血时溢出治疗回给本体）；PvP 每 3 回合 / PvE 每 4 回合成长一次（+1/+1/+10，初始 1/0/65，上限 4/3/85）；成长为完全体后获得「撕咬」（PvE 为 6 点伤害）',
    },
    {
        id: 'mimic', name: '模仿者', atk: 1, def: 1, hp: 95, passive: 'mimic',
        desc: '每 2 回合随机复制一名可选角色的被动与主动技能（自身面板不变）。'
            + '可复制 12 人：小丑/解读者/莽夫/行商/考古学家/盲人/活尸/刺客/圣骑士/赌徒/苦行僧/炼金术士。'
            + '特例：① 圣女、驯兽师、圣胎、恶魔不可复制（圣胎全靠转化被动，复制了等于空过；恶魔本就不可选）；'
            + '② 活尸只能复制到「回合结束回 1 血」，复制不到「死亡重生」；'
            + '③ 莽夫的「变宝剑」只影响模仿期间获得的普通小牌，手牌原有牌不变',
    },
    {
        id: 'assassin', name: '刺客', atk: 3, def: 0, hp: 80, passive: 'dodge25',
        skill: { type: 'mark', cd: 2, pvpCd: 3 },
        desc: '拥有 25% 物理闪避率（与逃避合并上限 50%）。主动技「猎物标记」（PvP CD3 / PvE CD2）：对敌人施加 1 回合「脆弱」（受到伤害 +25%），本回合出牌数 +1',
    },
    {
        id: 'paladin', name: '圣骑士', atk: 0, def: 3, hp: 105, passive: 'miracleResist',
        skill: { type: 'taunt', cd: 2, pvpCd: 3 },
        desc: '受到的奇迹伤害 -1。主动技「嘲讽」（PvP CD3 给 8 格挡 / PvE CD2 给 10 格挡）：本回合所有敌人的伤害由自己承受，且受到的敌人伤害降低 10%×存活队友数（最高 30%）',
    },
    {
        id: 'gambler', name: '赌徒', atk: 1, def: 1, hp: 90,
        skill: { type: 'coin', cd: 3 },
        desc: '抛命运之硬币（CD3）：正面 → 本回合造成的所有伤害翻倍（PvE 额外 +4 攻击力）；反面 → 自己受到的伤害 +50%（持续到下次自己的回合），但获得 1 张随机「直觉之」小牌',
    },
    {
        id: 'ascetic', name: '苦行僧', atk: 1, def: 1, hp: 95, passive: 'ascetic',
        desc: '每失去一次生命获得 1 层「苦修」（上限 5，每层攻击力 +1；超过 3 层时受到的所有伤害 -1）；回复生命时层数减半（向下取整，5→2→1→0）',
    },
    {
        id: 'alchemist', name: '炼金术士', atk: 0, def: 0, hp: 90, passive: 'alchemy',
        skill: { type: 'transmute', cd: 3 },
        desc: '不会受到爆牌惩罚：回合内因获得卡牌超出 16 张时，每超 1 张对对手造成 2 点奇迹伤害（PvE 为 3 点），每 2 张获得 1 点格挡（不足 2 张不给）；主动技「炼成」把当前大牌炼成 4 张随机小牌',
    },
    {
        id: 'devil', name: '恶魔', atk: 6, def: 0, hp: 70, hidden: true,
        passive: 'doom6',
        skill: { type: 'breath', cd: 2 },
        desc: '从契约中诞生的复仇者：高攻低血，受到的奇迹伤害 +1，登场 6 个自己的回合后魂飞魄散。技能「恶魔吐息」（CD2）：摧毁对手全部手牌，并造成 15 − 其手牌数 的伤害',
    },

    /* ===== demo 角色：圣胎 + 两个转化形态 ===== */
    {
        id: 'holy', name: '圣胎（demo）', atk: 0, def: 1, hp: 80, dmgReduce: 1,
        passive: 'holyFate', demo: true,
        desc: '（demo）0/1/80，被动「圣痕」：受到的所有伤害 -1。'
            + '被动「宿命」：本局中你用过的牌里（含命运之轮），凑齐「正义正位 / 力量正位 / 死亡逆位 / 恶魔逆位 / 审判正位」→ 转化为「天使」；'
            + '凑齐这五张的相反位 → 转化为「堕落天使」。两条路线分开计数，哪条先凑齐就转哪边。'
            + 'PvP 每 3 个 / PvE 每 4 个自己的回合，必定抽到以上五张中你还没用过的一张。',
    },
    {
        id: 'angel', name: '天使（demo）', atk: 3, def: 2, hp: 90, hidden: true, demo: true,
        skill: { type: 'purify', cd: 2 },
        desc: '（demo）拥有不可被消除的状态「飞行」（受到物理伤害 -25%）；对带有负面状态的敌人造成 25% 额外伤害；'
            + '自己造成的物理伤害会附带 20% 的奇迹伤害；自己的回合结束时回复 10% 已损生命。'
            + '主动技「净化」（CD2）：清除自身所有负面效果。',
    },
    {
        id: 'fallen', name: '堕落天使（demo）', atk: 1, def: 2, hp: 90, hidden: true, demo: true,
        skill: { type: 'doom', cd: 2 },
        desc: '（demo）拥有不可被消除的状态「飞行」；对带有正面状态的敌人造成 25% 额外伤害；'
            + '攻击力额外增加已损生命值的 15%。'
            + '主动技「堕落之力」（CD2）：对自己造成等同于自身攻击力 50%（向下取整）的奇迹伤害，对敌人造成 2 倍攻击力的奇迹伤害（先打自己，若自己先死则对手获胜）。',
    },
];

/** 圣胎的宿命：使用这五张触发转化（正位组 / 相反位组各一套） */
export const HOLY_FATE = {
    cards: [11, 8, 13, 15, 20],          // 正义 / 力量 / 死亡 / 恶魔 / 审判
    up: { 11: 'up', 8: 'up', 13: 'rev', 15: 'rev', 20: 'up' },
    down: { 11: 'rev', 8: 'rev', 13: 'up', 15: 'up', 20: 'rev' },
};

/** 驯兽师的猛兽：初始 / 成长 / 上限（PvP 每 3 回合、PvE 每 4 回合成长一次） */
export const BEAST = {
    atk: 1, def: 0, hp: 65,
    capAtk: 4, capDef: 3, capHp: 85,
    growthEvery: 3,
    growthEveryPve: 4,
    growAtk: 1, growDef: 1, growHp: 10,
};

export const CHAR_BY_ID = new Map(CHARACTERS.map((c) => [c.id, c]));
export const SELECTABLE_CHARS = CHARACTERS.filter((c) => !c.hidden);
/** 选角色每页展示数量 */
export const CHAR_PAGE_SIZE = 4;
