/**
 * 互动新手教学局（PvP & PvE）
 *
 * 复用真实引擎与真实前端界面：
 *  - 建房后直接跳过等待/选角色，铺设固定牌序与教学局面；
 *  - 用单调递增的里程碑标志记录进度，确保步骤永不回退、永不卡死；
 *  - 教学对手/队友走确定性剧本，保证每一步都能清晰演示目标机制。
 */

/** 初始化 PvP / PvE 教学房间状态（在 withRoomLock 内调用） */
export function setupTutorialRoom(room, mode) {
    if (!room || !Array.isArray(room.players) || room.players.length < 2) return;
    const me = room.players[0];
    const bot = room.players[1];

    if (mode === 'pve') {
        // 教学第 1 战：沿用失时钟楼第 1 战双怪（青铜钟卫 + 发条调音师），把 stageIndex 设为 1，
        // 这样清完双怪 → 觉醒投票后直接进入最终战（司时巨钟 Boss 破招教学），节奏紧凑。
        room.pve.stageIndex = 1;
        room.pve.stageName = '教学第 1 战 · 双怪协同';
        room.pve.target = 0; // 先指向 1 号怪，让玩家亲手点击 2 号怪切换集火

        me.hp = 95;
        me.maxHp = 105;
        me.shield = 0;
        me.statuses = [];
        me.allyTarget = null;
        me.skillCd = 0;
        me.playedThisTurn = 0;
        me.turnsPlayed = 1;
        me.hand = { cup: 2, wand: 2, coin: 2, sword: 2 };

        // 队友残血，方便玩家体验切换支援目标并连出圣杯回血
        bot.hp = 48;
        bot.maxHp = 100;
        bot.atk = 5;
        bot.def = 1;
        bot.shield = 0;
        bot.statuses = [];
        bot.allyTarget = null;
        bot.skillCd = 0;
        bot.playedThisTurn = 0;
        bot.turnsPlayed = 0;
        bot.peekId = 2; // 女祭司（全体脆弱）
        bot.hand = { coin: 2, sword: 3 };

        if (room.foes?.[0]) {
            room.foes[0].hp = 20;
            room.foes[0].maxHp = 20;
            room.foes[0].shield = 0;
            room.foes[0].statuses = [];
            room.foes[0].moveIndex = 0;
        }
        if (room.foes?.[1]) {
            room.foes[1].hp = 16;
            room.foes[1].maxHp = 16;
            room.foes[1].shield = 0;
            room.foes[1].statuses = [];
            room.foes[1].moveIndex = 0;
        }

        room.phase = 'major';
        room.turnIndex = 0;
        room.round = 1;
        room.actedThisRound = [];
        room.hiddenFor = null;
        room.wheel = null;
        room.pick = null;
        room.major = { id: 7, side: null, awakened: false }; // 战车：PvE 正位单体晕眩
        room.majorBag = [8, 1, 20, 4, 14, 2];
        room.turn = { addDmg: 0, playBonus: 0, extraTurnAfter: false, extraMiracle: 0 };
        room.tutorial = {
            mode: 'pve',
            bossPrepared: false,
            didFocus: false,
            didChariot: false,
            didSkill: false,
            didSupport: false,
            didAwaken: false,
            didBreak: false,
        };
        return;
    }

    // PvP 互动教学：你（小丑）vs 教学木偶（考古学家）
    me.hp = 90;
    me.maxHp = 100;
    me.atk = 2;
    me.def = 1;
    me.shield = 0;
    me.statuses = [];
    me.skillCd = 0;
    me.playedThisTurn = 0;
    me.turnsPlayed = 1;
    me.coinsTotal = 0;
    me.coinBonus = 0;
    me.coinStep = 0;
    me.coinIdleTurns = 0;
    me.peekId = 11; // 第 2 回合保底抽「正义」破盾
    me.hand = { sword: 2, coin: 2, wand: 1, cup: 1 };

    bot.hp = 14;
    bot.maxHp = 95;
    bot.atk = 1;
    bot.def = 1;
    bot.shield = 0;
    bot.statuses = [];
    bot.skillCd = 0;
    bot.playedThisTurn = 0;
    bot.turnsPlayed = 0;
    bot.hand = { wand: 1, cup: 1 };

    room.phase = 'major';
    room.turnIndex = 0;
    room.round = 1;
    room.hiddenFor = null;
    room.wheel = null;
    room.pick = null;
    room.major = { id: 1, side: null, awakened: false }; // 魔术师：正位四花色各 +1 张
    // pop() 从尾部抽牌：Bot 第 1 回合抽 14（节制，正位+8格挡），玩家第 2 回合用 peekId=11（正义）并预视 8（力量）
    room.majorBag = [8, 14, 8, 14];
    room.turn = { addDmg: 0, playBonus: 0, extraTurnAfter: false, extraMiracle: 0 };
    room.tutorial = {
        mode: 'pvp',
        didMajor1: false,
        didCoin: false,
        didTurn1: false,
        didJustice: false,
        didSkill: false,
    };
}

/** 每次教学局执行引擎动作后的钩子（更新单调里程碑 & 铺设教学 Boss 破招局面） */
export function onTutorialAfterAction(room) {
    const tut = room?.tutorial;
    if (!tut) return null;
    const me = room.players?.[0];
    const ally = room.players?.[1];

    if (tut.mode === 'pvp') {
        const myTurns = me?.turnsPlayed ?? 1;
        if (myTurns > 1 || room.round > 1 || room.phase !== 'major') tut.didMajor1 = true;
        if ((me?.coinsTotal ?? 0) >= 1) tut.didCoin = true;
        if (myTurns >= 2 || room.round >= 2) tut.didTurn1 = true;
        if (myTurns >= 3 || (myTurns === 2 && room.turnIndex === 0 && room.phase !== 'major')) {
            tut.didJustice = true;
        }
        if ((me?.skillCd ?? 0) > 0) tut.didSkill = true;
        return null;
    }

    // PvE 教学单调里程碑更新（一旦完成绝不回退）
    const aliveFoes = (room.foes ?? []).filter((f) => f.alive);
    const focusedFoe = aliveFoes[Math.max(0, Math.min(room.pve?.target ?? 0, aliveFoes.length - 1))];
    if (room.pve?.stageIndex >= 2) {
        tut.didFocus = true;
        tut.didChariot = true;
        tut.didAwaken = true;
    } else {
        if (focusedFoe?.id === 'tuner' || !aliveFoes.some((f) => f.id === 'tuner') || room.round > 1) {
            tut.didFocus = true;
        }
        if (room.round > 1 || (room.round === 1 && (room.turnIndex !== 0 || room.phase !== 'major'))) {
            tut.didFocus = true;
            tut.didChariot = true;
        }
    }
    if ((me?.skillCd ?? 0) > 0 || (me?.statuses ?? []).some((s) => s.key === 'taunt')) {
        tut.didSkill = true;
    }
    if (ally && (ally.hp > 48 || ally.shield > 0)) {
        tut.didSupport = true;
    }

    // 觉醒投票完成并进入最终战（司时巨钟）时，铺设纯粹的「蓄力破招」教学场面
    if (room.pve?.stageIndex === 2 && !tut.bossPrepared && room.foes?.length) {
        tut.bossPrepared = true;
        tut.didAwaken = true;
        const boss = room.foes[0];
        boss.hp = 20;
        boss.maxHp = 20;
        boss.def = 1;
        boss.dmgReduce = 0;
        boss.shield = 6;
        boss.isBoss = true;
        // 教学 Boss 不再半血召唤裂隙发条，确保击败司时巨钟即刻干净通关
        if (boss.stage) {
            boss.stage = { ...boss.stage, phases: [], accelPerTurnPhase: null };
        }
        boss.statuses = [
            { key: 'clockCharge', stacks: 1, turns: 0 },
            { key: 'clockAccel', stacks: 1, turns: 0 },
        ];
        room.pve.stageName = '教学最终战 · 破招司时巨钟';
        room.pve.target = 0;

        if (me?.alive) {
            me.hand = { coin: 3, sword: 2, wand: 2, cup: 1 };
            me.allyTarget = null;
            me.playedThisTurn = 0;
            room.turnIndex = 0;
            room.actedThisRound = [];
            room.phase = 'major';
            room.major = {
                id: 11,
                side: null,
                awakened: (room.pve.awakened ?? []).includes(11),
            };
        }
        if (ally?.alive) {
            ally.hand = { coin: 3, sword: 3 };
            ally.atk = 5;
        }
        return '🎓 进入教学最终战！观察顶部「敌人意图」，在司时巨钟行动前击破它的 6 点蓄力格挡触发「齿轮卡死」吧！';
    }

    // Boss 破招里程碑
    if (room.pve?.stageIndex === 2 && tut.bossPrepared && room.foes?.[0]) {
        const boss = room.foes[0];
        const charging = (boss.statuses ?? []).some((s) => s.key === 'clockCharge');
        if (!boss.alive || (boss.shield ?? 0) <= 0 || !charging) {
            tut.didBreak = true;
        }
    }
    return null;
}

/** 教学局的确定性人机行动（返回 null 表示等待玩家先操作，例如觉醒投票） */
export function tutorialBotAction(room, st, botToken) {
    if (!room?.tutorial) return null;
    const mode = room.tutorial.mode;
    const me = st.players.find((p) => p.seat === st.you?.seat);

    if (st.phase === 'awaken') {
        const playerToken = room.players?.[0]?.openid;
        const playerPick = playerToken ? room.pve?.picks?.[playerToken] : null;
        // 等玩家先投票，然后教学队友投同一张，确保玩家选中的大牌必定觉醒
        if (playerPick == null) return null;
        return ['awk', String(playerPick)];
    }
    if (st.phase === 'choice') return ['pick', '1'];
    if (st.phase === 'suit') return ['as', 'coin'];
    if (st.phase === 'target') return ['t', String(st.pick?.options?.[0]?.seat ?? 1)];
    if (st.phase === 'discard') {
        if (st.pick?.kind === 'corrupt') {
            const first = Object.keys(me?.hand ?? {}).find((k) => (me.hand[k] ?? 0) > 0);
            return first ? ['sel', first, '1'] : ['sel', 'cancel'];
        }
        return ['sel', 'done'];
    }

    if (mode === 'pvp') {
        if (st.phase === 'major') return ['a']; // 节制正位 +8 格挡，给玩家第 2 回合练习破盾
        if (st.phase === 'minor') {
            const played = st.turnInfo?.played ?? 0;
            if (played < 1 && (me?.hand?.wand ?? 0) > 0) return ['p', 'wand', '1'];
            return ['done'];
        }
        return null;
    }

    // PvE 教学队友
    if (st.phase === 'major') {
        if (st.major?.id === 2) return ['r']; // 女祭司逆位：全体脆弱
        return ['a'];
    }
    if (st.phase === 'minor') {
        const played = st.turnInfo?.played ?? 0;
        const limit = st.turnInfo?.limit ?? 2;
        if (played < limit) {
            if ((me?.hand?.coin ?? 0) > 0) return ['p', 'coin', '1'];
            if ((me?.hand?.sword ?? 0) > 0) return ['p', 'sword', '1'];
        }
        return ['done'];
    }
    return null;
}

/** 序列化给前端的实时教学引导卡片（纯只读，严格按里程碑单调推进，绝不回退） */
export function buildTutorialView(room, viewerToken) {
    const tut = room?.tutorial;
    if (!tut) return null;
    const mode = tut.mode === 'pve' ? 'pve' : 'pvp';
    const me = room.players?.[0];
    if (!me || me.openid !== viewerToken) return null;

    const isMyTurn = room.turnIndex === 0;

    if (mode === 'pvp') {
        const total = 5;
        if (room.phase === 'ended') {
            return {
                mode, step: total, total, done: true,
                title: '🎓 PvP 新手教学完成！',
                body: '你已掌握大牌正逆位、星币成长、宝剑/权杖、格挡破除与角色主动技能。实战中 3~4 人混战可点对手卡片上的 🎯 切目标，手牌上限 16 张，星币连续 2 回合不出加成会衰减。',
                action: '准备好了吗？试试 PvE 合作教学，或直接开一局实战吧！',
                highlight: null,
            };
        }
        if (!isMyTurn) {
            const curStep = tut.didJustice ? 5 : (tut.didMajor1 ? 3 : 1);
            return {
                mode, step: curStep, total, done: false,
                title: '观察对手回合',
                body: '现在轮到教学木偶行动，注意看对手叠起的格挡和右侧战报记录。',
                action: '⏳ 稍候片刻，马上回到你的回合…',
                highlight: null,
            };
        }
        if (!tut.didMajor1 && room.phase === 'major') {
            return {
                mode, step: 1, total, done: false,
                title: '第 1 步：大阿卡纳正逆位',
                body: '每回合开始会抽 1 张大牌，从「正位」或「逆位」中二选一。「魔术师·正位」会为你补充剑/杯/币/杖各 1 张基础小牌。',
                action: '👉 点击下方「正位」补齐四花色手牌',
                highlight: 'side-up',
            };
        }
        if (!tut.didTurn1 && !tut.didCoin && room.phase === 'minor') {
            return {
                mode, step: 2, total, done: false,
                title: '第 2 步：出牌阶段与星币成长',
                body: '基础每回合可出 2 张小牌。🪙 星币造成无视防御的「奇迹伤害」，每累计用 2 张单张伤害永久 +2！点手牌可以选择一次打出多张。',
                action: '👉 点击底部手牌中的「🪙 星币」打出',
                highlight: 'tile-coin',
            };
        }
        if (!tut.didTurn1 && room.phase === 'minor') {
            return {
                mode, step: 3, total, done: false,
                title: '第 3 步：宝剑、权杖与自动攻击',
                body: '⚔️ 宝剑使本次自动攻击伤害 +3；🪄 权杖获得 3 点格挡（下回合开始格挡减半）。出牌数用完或点击「结束出牌」会自动发动物理攻击。',
                action: '👉 再打一张手牌，或点「结束出牌」发动攻击',
                highlight: 'done',
            };
        }
        if (!tut.didJustice && room.phase === 'major' && room.major?.id === 11) {
            return {
                mode, step: 4, total, done: false,
                title: '第 4 步：破除格挡与罪孽',
                body: '对手刚才叠了厚格挡！物理/奇迹伤会先扣格挡，而「正义·逆位」能直接清空目标格挡并挂永久「罪孽」（受伤 +1）。',
                action: '👉 点击「逆位」清空对手格挡并施加罪孽',
                highlight: 'side-rev',
            };
        }
        if (room.phase === 'major') {
            return {
                mode, step: 5, total, done: false,
                title: '第 5 步：自由选牌并终结对手',
                body: '基础机制已全部演练完毕，根据当前大牌效果任选正位或逆位，接着出牌击败教学木偶！',
                action: '👉 选择正位或逆位继续',
                highlight: null,
            };
        }
        const skillReady = !tut.didSkill && (me.skillCd ?? 0) === 0;
        return {
            mode, step: 5, total, done: false,
            title: skillReady ? '第 5 步：发动角色主动技「戏谑」' : '第 5 步：打出爆发手牌终结对手',
            body: skillReady
                ? '每个角色都有独特被动与主动技能。你当前是「小丑」，左下角主动技「🎭 戏谑」可重抽下张大牌并让本回合出牌数 +1（不消耗出牌数）！'
                : '出牌数已提升！现在打出成长后的星币或宝剑击败教学木偶，完成 PvP 教学！',
            action: skillReady
                ? '👉 点击左下角「🎭 戏谑」发动角色技能'
                : '👉 打出星币或宝剑击败教学木偶！',
            highlight: skillReady ? 'skill' : ((me.hand?.coin ?? 0) > 0 ? 'tile-coin' : 'tile-sword'),
        };
    }

    // PvE 互动教学（7 步，严格按里程碑单调推进）
    const total = 7;
    if (room.phase === 'ended') {
        return {
            mode, step: total, total, done: true,
            title: '🎓 PvE 合作教学完成！',
            body: '你已掌握 PvE 核心：看「敌人意图」、点怪切集火、发动角色主动技、点队友切圣杯/权杖支援目标、点 ℹ 看详情、战后觉醒投票，以及击破蓄力盾打断 Boss 大招！',
            action: '现在可以去挑战「港口」或「失时钟楼」，或体验 PvP 教学！',
            highlight: null,
        };
    }
    if (room.phase === 'awaken') {
        return {
            mode, step: 6, total, done: false,
            title: '第 6 步：塔罗觉醒投票',
            body: '清光小怪后全队投票让 1 张塔罗牌永久觉醒！觉醒牌效果质变且下战保底洗入前 10 张；跨战只保留血量与恶魔牌，状态与星币重置。',
            action: '👉 点击任意 1 张塔罗牌完成觉醒投票，迎战教学 Boss！',
            highlight: 'awaken',
        };
    }
    if (room.pve?.stageIndex === 2) {
        const boss = room.foes?.[0];
        const charging = (boss?.statuses ?? []).some((s) => s.key === 'clockCharge');
        const hasShield = (boss?.shield ?? 0) > 0;
        if (!isMyTurn) {
            return {
                mode, step: 7, total, done: false,
                title: '第 7 步：观察 Boss 破招结算',
                body: '队友正在补刀输出，紧接着看看被破招的司时巨钟如何触发「💥 齿轮卡死」！',
                action: '⏳ 稍候片刻…',
                highlight: null,
            };
        }
        if (room.phase === 'major' && !tut.didBreak && room.major?.id === 11) {
            return {
                mode, step: 7, total, done: false,
                title: '第 7 步：看敌人意图 · 蓄力破招！',
                body: '看顶部「👁 敌人意图」：司时巨钟正在蓄力「午夜钟鸣」，只要在它行动前把格挡打到 0，意图会立刻变成「💥 齿轮卡死」，打断大招并挂脆弱！',
                action: '👉 点击「逆位」用正义直接清掉巨钟的蓄力格挡！',
                highlight: 'side-rev',
            };
        }
        if (room.phase === 'major') {
            return {
                mode, step: 7, total, done: false,
                title: '第 7 步：选择大牌方向 · 击败 Boss！',
                body: tut.didBreak
                    ? '蓄力格挡已经破除，根据当前大牌自由选择正逆位，随后集火终结司时巨钟！'
                    : '选择当前大牌的正逆位，随后打穿司时巨钟的蓄力格挡！',
                action: '👉 选择正位或逆位继续',
                highlight: null,
            };
        }
        if (!tut.didBreak && charging && hasShield) {
            return {
                mode, step: 7, total, done: false,
                title: '第 7 步：击破蓄力格挡！',
                body: `司时巨钟还剩 ${boss.shield} 点蓄力格挡，继续用星币或宝剑打穿格挡就能触发「💥 齿轮卡死」！`,
                action: '👉 打出星币或宝剑击破格挡并击败司时巨钟！',
                highlight: 'tile-coin',
            };
        }
        return {
            mode, step: 7, total, done: false,
            title: '第 7 步：破招成功 · 终结 Boss！',
            body: '漂亮！蓄力格挡已打穿（顶部意图已变为「💥 齿轮卡死」），现在集火输出击败司时巨钟即可通关！',
            action: '👉 打出剩余手牌击败司时巨钟完成 PvE 教学！',
            highlight: (me.hand?.coin ?? 0) > 0 ? 'tile-coin' : 'tile-sword',
        };
    }

    // 第 1 战双怪阶段（第 1~5 步，严格单调不回退）
    const aliveFoes = (room.foes ?? []).filter((f) => f.alive);
    const ally = room.players?.[1];
    const allyLocked = !!(ally?.alive && me.allyTarget === ally.openid);
    if (!isMyTurn) {
        const curStep = tut.didSupport ? 5 : (tut.didSkill ? (allyLocked ? 5 : 4) : 2);
        return {
            mode, step: curStep, total, done: false,
            title: '队友与怪物行动中',
            body: '观察教学队友的输出、你的「嘲讽」承伤以及被晕眩的发条调音师如何跳过回合。',
            action: '⏳ 稍候片刻…',
            highlight: null,
        };
    }
    if (!tut.didFocus && room.phase === 'major' && aliveFoes.length > 1) {
        return {
            mode, step: 1, total, done: false,
            title: '第 1 步：敌人意图 & 切换集火目标',
            body: 'PvE 里所有玩家行动完后怪物按顶部「👁 敌人意图」出招。多怪同场时，点击怪物卡片可切换「集火」目标，单体大牌与攻击都会命中它（点右上角 ℹ 看详情）。',
            action: '👉 先点击上方「👹 发条调音师」卡片将它设为集火目标！',
            highlight: 'foe-1',
        };
    }
    if (!tut.didChariot && room.phase === 'major' && room.major?.id === 7) {
        return {
            mode, step: 2, total, done: false,
            title: '第 2 步：单体控制大牌',
            body: '已锁定发条调音师！PvE「战车·正位」是单体晕眩，只会让当前集火的敌人跳过下回合，不会误晕其他怪物。',
            action: '👉 点击「正位」晕眩发条调音师！',
            highlight: 'side-up',
        };
    }
    if (room.phase === 'major') {
        const curStep = tut.didSupport ? 5 : (tut.didSkill ? (allyLocked ? 5 : 4) : 2);
        return {
            mode, step: curStep, total, done: false,
            title: `第 ${curStep} 步：自由选择当前大牌`,
            body: '新回合抽到了新的大阿卡纳！根据牌面效果任选「正位」或「逆位」，随后进入出牌阶段继续推进。',
            action: '👉 点击「正位」或「逆位」触发大牌效果',
            highlight: null,
        };
    }
    if (!tut.didSkill && (me.skillCd ?? 0) === 0) {
        return {
            mode, step: 3, total, done: false,
            title: '第 3 步：发动角色主动技「🛡 嘲讽」',
            body: '每个角色都有专属技能。你是「圣骑士」，左下角主动技「🛡 嘲讽」能获得 10 点格挡，并在本回合替队友承受全部怪物伤害（不消耗出牌数）！',
            action: '👉 点击左下角「🛡 嘲讽」发动角色技能！',
            highlight: 'skill',
        };
    }
    if (!tut.didSupport && !allyLocked) {
        return {
            mode, step: 4, total, done: false,
            title: '第 4 步：切换队友支援目标（奶 / 套盾）',
            body: 'PvE 的 🏺 圣杯 与 🪄 权杖 默认给自己；直接点击队友卡片就能切换「✚ 支援」目标（点右上角 ℹ 看角色详情，新回合自动切回自己）。',
            action: '👉 点击上方「P2 教学队友」卡片将它设为支援目标！',
            highlight: 'ally-2',
        };
    }
    if (!tut.didSupport && ((me.hand?.cup ?? 0) > 0 || (me.hand?.wand ?? 0) > 0)) {
        const useCup = (me.hand?.cup ?? 0) > 0;
        return {
            mode, step: 5, total, done: false,
            title: '第 5 步：给队友回血 / 套盾',
            body: '已锁定「P2 教学队友」为支援目标！PvE 中圣杯与权杖默认给自己，点击队友卡片可切换「✚ 支援」目标（点右上角 ℹ 看详情，新回合自动切回自己），现在出牌会直接给队友生效并支持一次连出多张。',
            action: useCup
                ? '👉 点击底部「🏺 圣杯」帮队友回血（可一次连出 2 张）！'
                : '👉 点击底部「🪄 权杖」帮队友套盾！',
            highlight: useCup ? 'tile-cup' : 'tile-wand',
        };
    }
    return {
        mode, step: 5, total, done: false,
        title: '第 5 步：配合队友清光双怪',
        body: '队友已收到你的支援！继续出牌输出或点击「结束出牌」，清光两只小怪后即可进入「塔罗觉醒」投票。',
        action: '👉 出牌或点「结束出牌」击败剩余小怪',
        highlight: 'done',
    };
}
