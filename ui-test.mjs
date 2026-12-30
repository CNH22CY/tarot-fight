/**
 * 前端渲染冒烟测试：把 public/app.js 丢进 Node 的 vm 里，
 * 用最小 DOM 桩 + 真实引擎状态，逐个阶段渲染一遍。
 *   node ui-test.mjs
 *
 * 目的：在没有浏览器的环境里抓出渲染函数里的运行时错误 / undefined / 未处理的按钮。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(here, '.ui-data');
fs.rmSync(DATA, { recursive: true, force: true });
process.env.TAROT_DATA = DATA;

const { meta, runEngine, buildState } = await import('./server/adapter.js');

let pass = 0;
let fail = 0;
const ok = (cond, label, extra) => {
    if (cond) { pass++; console.log(`  ✅ ${label}`); }
    else { fail++; console.log(`  ❌ ${label}`); if (extra !== undefined) console.log('     ', String(extra).slice(0, 900)); }
};
const section = (t) => console.log(`\n▸ ${t}`);

/* ---------------- 最小 DOM 桩 ---------------- */
function element() {
    return {
        _html: '',
        get innerHTML() { return this._html; },
        set innerHTML(v) { this._html = String(v ?? ''); },
        scrollTop: 0,
        scrollLeft: 0,
        scrollHeight: 100,
        clientHeight: 100,
        value: '',
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, contains() { return false; } },
        appendChild() {},
        remove() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { left: 0, top: 0, width: 80, height: 100 }; },
        addEventListener() {},
    };
}

const els = new Map();
for (const sel of ['#app', '#log-list', '#log-ticker', '#modal-root', '#picker-root', '#toast-root', '#nick', '#code',
    '#log-fab', '#log-close', '#share-link']) {
    els.set(sel, element());
}

const store = new Map();
const sandbox = {
    document: {
        querySelector: (s) => els.get(s) ?? null,
        querySelectorAll: () => [],
        createElement: () => element(),
        addEventListener() {},
        body: element(),
        execCommand: () => true,
    },
    window: { isSecureContext: false, innerWidth: 375, innerHeight: 667, addEventListener() {} },
    location: { search: '', origin: 'http://127.0.0.1:8787', replace() {}, reload() {} },
    history: { replaceState() {} },
    localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
    },
    navigator: {},
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    fetch: async (url) => ({
        ok: true,
        json: async () => (String(url).includes('/api/meta')
            ? meta()
            : { state: null, log: [] }),
    }),
    EventSource: class {
        constructor() { this.handlers = {}; }
        addEventListener(t, f) { this.handlers[t] = f; }
        close() {}
    },
};

const ctx = vm.createContext(sandbox);
const src = fs.readFileSync(path.join(here, 'public', 'app.js'), 'utf8');
vm.runInContext(src, ctx, { filename: 'app.js' });

/** 等 boot() 的异步链跑完 */
const flush = () => new Promise((r) => setTimeout(r, 30));
await flush();

const readApp = () => vm.runInContext('document.querySelector("#app").innerHTML', ctx);
const renderState = (state) => {
    ctx.STATE = state;
    vm.runInContext('S.state = STATE; S.majorKey = null; render();', ctx);
    return readApp();
};
const openModal = (modal) => {
    ctx.MODAL = modal;
    vm.runInContext('S.ui.modal = MODAL; syncModal();', ctx);
    return vm.runInContext('document.querySelector("#modal-root").innerHTML', ctx);
};

/* ---------------- 起一局真实牌局 ---------------- */
const engine = (args, token, name) => runEngine({ token, name, code: CODE, args });
const CODE = 'UITES';
const P = [
    { token: 'tok-a', name: '阿甲' },
    { token: 'tok-b', name: '阿乙' },
    { token: 'tok-c', name: '阿丙' },
];

await engine(['create'], P[0].token, P[0].name);
for (const p of P.slice(1)) await engine(['join'], p.token, p.name);
const stateFor = (i) => buildState(CODE, P[i].token);

/* ---------------- 首页 ---------------- */
section('首页');
ok(readApp().includes('塔罗对战') && readApp().includes('创建房间'), '首页渲染出创建/加入入口');
ok(!readApp().includes('加载失败'), 'boot 没有报错');
ok((readApp().match(/class="level-pick"/g) || []).length === 1, '首页只显示一套人机难度选择器（无重复）');
ok(readApp().includes('data-act="home-mode"'), '首页使用 PvP / PvE 模式切换 Tab');
{
    vm.runInContext('S.homeMode = "pve"; document.querySelector("#app").innerHTML = homeHTML();', ctx);
    const pveHome = readApp();
    ok(pveHome.includes('data-act="pve-create"') && pveHome.includes('data-act="pve-solo"'), '切到 PvE Tab 显示港口建房与单人开打');
    ok(pveHome.includes('data-act="pve-info"'), 'PvE Tab 提供规则改动查看入口');
    ok((pveHome.match(/class="level-pick"/g) || []).length === 1, 'PvE Tab 也只保留一套人机难度');
    vm.runInContext('S.homeMode = "pvp"; document.querySelector("#app").innerHTML = homeHTML();', ctx);
}

/* ---------------- 大厅 ---------------- */
section('大厅（等待开局）');
let st = await stateFor(0);
let html = renderState(st);
ok(html.includes(st.code), '显示房间码');
ok(html.includes('开始游戏'), '显示开始按钮');
ok(html.includes('空位'), '空位提示');
ok(html.includes('阿甲') && html.includes('阿乙'), '玩家列表');
ok(!html.includes('undefined') && !html.includes('NaN'), '没有 undefined / NaN');
ok((html.match(/data-act="create"/g) || []).length === 0, '进入牌桌后不再渲染首页按钮');

/* ---------------- 选角色 ---------------- */
section('选角色');
await engine(['start'], P[0].token, P[0].name);
st = await stateFor(0);
html = renderState(st);
ok(st.phase === 'char', '阶段正确');
ok(html.includes('选择角色'), '显示角色网格');
ok(html.includes('char-btn'), '角色按钮存在');
ok(html.includes('char-preview') && html.includes('data-act="char-preview"'), '选角色支持先点开预览技能再确认锁定');
ok(html.includes('后手先选'), '显示选人顺序');
const order = st.charStage.order.map((o) => o.seat);
for (const seat of order) await engine(['char', ['clown', 'reader', 'brute'][seat - 1]], P[seat - 1].token, P[seat - 1].name);

/* ---------------- 大牌 ---------------- */
section('大牌阶段');
st = await stateFor(0);
html = renderState(st);
ok(st.phase === 'major', '阶段正确');
ok(html.includes('正位') && html.includes('逆位'), '正逆位按钮/文案');
ok(html.includes('/arcana/') && html.includes('.webp'), '卡面图片路径');
ok(html.includes('major-title'), '卡名标题');
ok(!html.includes('undefined') && !html.includes('NaN'), '没有 undefined / NaN');
// 盲人视角：大牌隐藏，但带单牌直觉标签且不泄露牌名
{
    const blind = JSON.parse(JSON.stringify(st));
    blind.major = { hidden: true, side: null, blindHint: '🌀 诡命' };
    const h = renderState(blind);
    ok(h.includes('？？？') && !h.includes('/arcana/00') && h.includes('🌀 诡命'),
        '盲人视角显示单牌直觉标签且不泄露牌面');
    renderState(st);
}

/* ---------------- 出牌阶段 ---------------- */
section('出牌阶段');
// 抽到「倒吊人·正位」会跳过出牌阶段，所以推进到真正的出牌阶段再断言
let guard = 0;
while (guard++ < 40 && st.phase !== 'minor' && st.phase !== 'ended') {
    const seat = st.currentSeat;
    if (!seat) break;
    const tok = P[seat - 1];
    if (st.phase === 'major') await engine(['a'], tok.token, tok.name);
    else if (st.phase === 'choice') await engine(['pick', '1'], tok.token, tok.name);
    else break;
    st = await stateFor(0);
}
const curSeat = st.currentSeat ?? 1;
const cur = P[curSeat - 1];
html = renderState(st);
ok(st.phase === 'minor', `阶段正确（${st.phase}）`);
ok(html.includes('出牌阶段'), '显示出牌阶段');
ok(html.includes('结束出牌'), '结束出牌按钮');
ok(html.includes('tile'), '手牌卡片渲染');
ok(html.includes('🖐 我的手牌'), '手牌计数');
ok(html.includes('play-major') || st.major?.hidden, '出牌阶段有大牌提醒条');
ok(!html.includes('undefined') && !html.includes('NaN'), '没有 undefined / NaN');

// 打一张牌
const me = st.players[curSeat - 1];
const playableCard = Object.keys(me.hand).find((id) => me.hand[id] > 0 && !meta().cards[id].unplayable);
if (playableCard) {
    await engine(['p', playableCard, '1'], cur.token, cur.name);
    st = await stateFor(0);
    html = renderState(st);
    ok(html.includes('tile'), '出牌后仍能渲染手牌');
}

/* ---------------- 命运之轮 / 结束（构造状态） ---------------- */
section('特殊画面');
let wheelSt = null;
{
    wheelSt = JSON.parse(JSON.stringify(st));
    wheelSt.phase = 'choice';
    wheelSt.wheel = {
        side: 'up', isMine: true,
        cards: meta().majors.slice(0, 3).map((m, i) => ({ n: i + 1, id: m.id, name: m.name, slug: m.slug, upText: m.upText, revText: m.revText })),
    };
    const h = renderState(wheelSt);
    ok(h.includes('命运之轮') && (h.match(/wheel-card/g) || []).length === 3, '命运之轮渲染 3 张');
    ok(h.includes('选这张'), '命运之轮有选择按钮');
}
{
    const endSt = JSON.parse(JSON.stringify(st));
    endSt.phase = 'ended';
    endSt.winner = '阿甲';
    const h = renderState(endSt);
    ok(h.includes('阿甲 获胜') && h.includes('再来一局'), '结算画面');
}
renderState(st);

/* ---------------- 盲人命运之轮（真实引擎 + 适配层 + 渲染） ---------------- */
section('盲人命运之轮');
{
    const CODE2 = 'UITES2';
    const Q = [{ token: 'q-a', name: '甲' }, { token: 'q-b', name: '乙' }];
    const e2 = (args, who) => runEngine({ token: who.token, name: who.name, code: CODE2, args });
    const patch2 = (fn) => {
        const file = path.join(DATA, 'tarot', 'rooms.json');
        const all = JSON.parse(fs.readFileSync(file, 'utf8'));
        fn(all[`group:${CODE2}`]);
        fs.writeFileSync(file, JSON.stringify(all, null, 2));
    };
    await e2(['create'], Q[0]);
    await e2(['join'], Q[1]);
    await e2(['start'], Q[0]);
    let s2 = await buildState(CODE2, Q[0].token);
    for (const o of s2.charStage.order) {
        await e2(['char', o.seat === 1 ? 'blind' : 'clown'], Q[o.seat - 1]);
    }
    s2 = await buildState(CODE2, Q[0].token);
    const bi = s2.players.findIndex((p) => p.charId === 'blind');
    patch2((r) => { r.turnIndex = bi; r.phase = 'major'; r.major = { id: 10, side: null }; });
    const bp = (await buildState(CODE2, Q[0].token)).players[bi];
    const qTok = bp.isYou ? Q[0] : Q[1];
    await e2(['a'], qTok);                       // 盲人打命运之轮正位
    const blindState = await buildState(CODE2, qTok.token);
    ok(blindState.phase === 'choice' && blindState.wheel?.blind === true, '适配层标记盲人轮盘');
    ok(blindState.wheel.cards.every((c) => c.hidden && !c.name && !c.slug && !!c.hint),
        '适配层不下发翻出的牌名/卡面，但附带盲人直觉标签');
    const h1 = renderState(blindState);
    ok(h1.includes('wheel-back') && h1.includes('wc-hint'), '前端渲染牌面朝下且带直觉标签的轮盘');
    ok(!h1.includes('/arcana/'), '盲人轮盘不出现任何卡面地址');
    ok(h1.includes('还要选 2 次'), '提示还要选 2 次');

    // 其他人视角：牌名正常可见
    const otherTok = qTok.token === Q[0].token ? Q[1] : Q[0];
    const otherState = await buildState(CODE2, otherTok.token);
    ok(otherState.wheel.cards.every((c) => !c.hidden && c.name && c.slug),
        '其他玩家的状态里带完整牌名/卡面');
    const hOther = renderState(otherState);
    ok(hOther.includes('/arcana/') && !hOther.includes('wheel-back'), '其他人看到的是正常牌面');
    ok(hOther.includes('盲人在迷雾中选牌'), '其他人能看到「盲人看不清」的提示');

    // 未登录观战者也不能偷看盲人的命运之轮
    const specState = await buildState(CODE2, null);
    ok(specState.wheel.cards.every((c) => c.hidden && !c.slug), '未入座观战者看不到盲人命运之轮牌面');
    await e2(['pick', '1'], qTok);
    const afterPick = await buildState(CODE2, qTok.token);
    ok(afterPick.phase === 'choice' && afterPick.wheel?.picks === 1, '第一次选完仍在选择阶段');
    const h2 = renderState(afterPick);
    ok(h2.includes('还要选 1 次'), '第二次提示还要选 1 次');
    await e2(['pick', '2'], qTok);
    const doneState = await buildState(CODE2, qTok.token);
    ok(doneState.phase === 'minor' && !doneState.wheel, '两次选完进入出牌阶段');
    renderState(st);
}

/* ---------------- 弹窗 ---------------- */
section('弹窗');
ok(openModal({ type: 'help' }).includes('玩法说明'), '规则弹窗');
ok(openModal({ type: 'majors' }).includes('大阿卡纳图鉴') && openModal({ type: 'majors' }).includes('愚者') && openModal({ type: 'majors' }).includes('世界'), '大阿卡纳图鉴总览（22张）');
ok(openModal({ type: 'majors', focus: 17, mode: 'pve' }).includes('至多 4 张') && openModal({ type: 'majors', focus: 4, mode: 'pve' }).includes('PvE 觉醒效果'), '大阿卡纳详情展示正逆位与觉醒效果');
ok(openModal({ type: 'codex' }).includes('特殊卡牌'), '词条总览');
ok(openModal({ type: 'codex', focus: 'hope' }).includes('希望'), '词条详情（卡牌）');
ok(openModal({ type: 'codex', focus: 'weak' }).includes('虚弱'), '词条详情（状态）');
ok(openModal({ type: 'chars' }).includes('角色'), '角色列表');
ok(openModal({ type: 'trade' }).includes('行商交易'), '行商交易面板');
ok(openModal({ type: 'market' }).includes('恶魔交易'), '恶魔交易面板');
ok(openModal({ type: 'divine' }).includes('神启'), '圣女选牌面板');
ok(openModal({ type: 'leave' }).includes('退出房间'), '退出确认');
for (const m of [{ type: 'help' }, { type: 'codex' }, { type: 'chars' }, { type: 'trade' },
    { type: 'market' }, { type: 'divine' }, { type: 'leave' }]) {
    const h = openModal(m);
    ok(!h.includes('undefined') && !h.includes('NaN'), `${m.type} 弹窗没有 undefined / NaN`);
}

/* ---------------- 房主踢人 ---------------- */
section('房主踢人');
{
    const hostState = JSON.parse(JSON.stringify(st));
    hostState.players.forEach((p, i) => { p.isYou = i === 0; p.isHost = i === 0; p.alive = true; });
    hostState.you = { seat: 1, name: hostState.players[0].name, isHost: true, isPlayer: true };
    hostState.phase = 'minor';
    const h = renderState(hostState);
    const kickBtns = (h.match(/data-act="kick"/g) || []).length;
    ok(kickBtns === hostState.players.length - 1, `房主能看到其他 ${kickBtns} 个人的移出按钮`);
    ok(h.includes('房主'), '房主身份有标记');

    const guestState = JSON.parse(JSON.stringify(hostState));
    guestState.players.forEach((p, i) => { p.isYou = i === 1; p.isHost = i === 0; });
    guestState.you = { seat: 2, name: guestState.players[1].name, isHost: false, isPlayer: true };
    ok(!renderState(guestState).includes('data-act="kick"'), '非房主看不到移出按钮');

    renderState(hostState);
    const kickModalHtml = openModal({ type: 'kick', seat: 2 });
    ok(kickModalHtml.includes('移出') && kickModalHtml.includes('P2'), '移出确认弹窗显示目标座位');
    ok(kickModalHtml.includes('对局进行中'), '对局中踢人提示会说明后果');
    renderState(st);
}
section('观战');
{
    const spectator = await buildState(CODE, null);
    const h = renderState(spectator);
    ok(h.includes('观战中'), '观战提示');
    ok(!h.includes('tile'), '观战没有手牌');
}

/* ---------------- demo 角色 ---------------- */
section('demo 角色');
{
    const charState = JSON.parse(JSON.stringify(st));
    charState.phase = 'char';
    charState.charStage = {
        order: [{ seat: 1, name: '甲', picked: false, order: 1 }],
        waitingSeat: 1, waitingName: '甲', isMyPick: true,
    };
    charState.players.forEach((p) => { p.charId = null; p.charName = null; });
    const h = renderState(charState);
    ok(h.includes('圣胎（demo）') && h.includes('cb-demo'), '选角色界面标出 demo 角色（圣胎）');
    ok(meta().characters.some((c) => c.id === 'angel' && c.skill?.type === 'purify'), '天使的「净化」技能已接入');
    ok(meta().characters.some((c) => c.id === 'fallen') && meta().characters.some((c) => c.id === 'holy'),
        '圣胎 / 堕落天使也已进角色表');
    renderState(st);
}

/* ---------------- 人机入口 ---------------- */
section('人机入口');
{
    const waiting = JSON.parse(JSON.stringify(st));
    waiting.phase = 'waiting';
    waiting.players.forEach((p) => { p.charId = null; p.charName = null; p.isCurrent = false; p.alive = true; });
    waiting.you = { seat: 1, name: waiting.players[0].name, isHost: true, isPlayer: true };

    let h = renderState(waiting);
    ok(h.includes('data-act="add-bot"'), '大厅有「🤖 添加人机」按钮');
    ok(h.includes('data-level="hard"') && h.includes('data-level="easy"'), '大厅有难度选择器（简单/普通/困难）');

    vm.runInContext('renderHome()', ctx);
    const home = vm.runInContext('document.querySelector("#app").innerHTML', ctx);
    ok(home.includes('data-act="solo"'), '首页有「🤖 单机练习」按钮');
    ok(home.includes('data-level="normal"'), '首页也有难度选择器');

    const withBot = JSON.parse(JSON.stringify(waiting));
    withBot.players[1] = { ...withBot.players[1], name: '命运人偶', isBot: true, charId: null, charName: null };
    withBot.botLevel = 'hard';
    h = renderState(withBot);
    ok(h.includes('🤖 命运人偶') && h.includes('人机 · 困难'), '人机在座位上带 🤖 / 难度标记');

    renderState(st);
}

/* ---------------- 圣胎 / 手机折叠 / 角色公开 ---------------- */
section('圣胎与面板细节');
{
    // 宿命进度：两条路线分开显示
    const holySt = JSON.parse(JSON.stringify(st));
    holySt.priv.holy = {
        angel: [
            { id: 11, name: '正义', need: 'up', done: true },
            { id: 8, name: '力量', need: 'up', done: false },
            { id: 13, name: '死亡', need: 'rev', done: false },
            { id: 15, name: '恶魔', need: 'rev', done: false },
            { id: 20, name: '审判', need: 'up', done: false },
        ],
        fallen: [
            { id: 11, name: '正义', need: 'rev', done: false },
            { id: 8, name: '力量', need: 'rev', done: false },
            { id: 13, name: '死亡', need: 'up', done: false },
            { id: 15, name: '恶魔', need: 'up', done: false },
            { id: 20, name: '审判', need: 'rev', done: false },
        ],
    };
    let h = renderState(holySt);
    ok(h.includes('😇 天使 1/5 · 堕落 0/5'), '手牌栏显示天使/堕落两条进度');
    ok(h.includes('data-act="holy"'), '进度可以点开看详情');

    ctx.__holy = holySt;
    vm.runInContext('S.state = __holy', ctx);
    const hm = vm.runInContext('holyModal()', ctx);
    ok(hm.includes('天使路线 1/5') && hm.includes('正义正位 ✓') && hm.includes('力量正位 ✗'),
        '宿命弹窗列出每张牌缺不缺');

    // 移动端内联折叠按钮与阶段自动折叠手牌区
    h = renderState(st);
    ok(h.includes('data-act="toggle-players"') && h.includes('data-act="toggle-hand"'), '有玩家面板/手牌区的折叠按钮');
    ok(!h.includes('board-toggles'), '已移除遮挡内容的右侧悬浮按钮');
    ok((h.match(/data-act="done"/g) || []).length === 1, '出牌阶段「结束出牌」按钮仅出现一次（无重复）');
    ok(!h.includes('data-act="giveup"'), '底部手牌操作栏不再放容易误触的「认输」按钮');
    ok(openModal({ type: 'leave' }).includes('data-act="giveup"'), '「认输」入口已收纳到退出确认弹窗中');

    // 非出牌阶段自动折叠手牌，大厅/选角/结算隐藏空手牌区
    const majorSt = JSON.parse(JSON.stringify(st));
    majorSt.phase = 'major';
    majorSt.major = { hidden: false, id: 0, name: '愚者', slug: '00-the-fool', upText: '正', revText: '逆', side: null };
    const majorHtml = renderState(majorSt);
    ok(majorHtml.includes('handbar collapsed') && majorHtml.includes('hand-summary-chips'), '大牌阶段手牌自动折叠并保留迷你牌标摘要');
    ok((majorHtml.match(/data-act="skill"/g) || []).length <= 1, '大牌阶段主动技能按钮不重复渲染');

    const waitSt = JSON.parse(JSON.stringify(st));
    waitSt.phase = 'waiting';
    ok(renderState(waitSt).includes('hand-none') && !renderState(waitSt).includes('empty-hand'), '等待大厅不渲染空手牌栏');

    // 阅读类弹窗不受后台 state 重绘影响
    renderState(st);
    openModal({ type: 'chars' });
    vm.runInContext('document.querySelector("#modal-root")._writes = 0;', ctx);
    const modalRoot = els.get('#modal-root');
    let modalWrites = 0;
    const origDesc = Object.getOwnPropertyDescriptor(modalRoot, 'innerHTML');
    Object.defineProperty(modalRoot, 'innerHTML', {
        get() { return origDesc.get.call(this); },
        set(v) { modalWrites++; origDesc.set.call(this, v); },
        configurable: true,
    });
    renderState(st);
    ok(modalWrites === 0, '收到新状态时阅读类弹窗不重绘、不重置滚动位置');
    Object.defineProperty(modalRoot, 'innerHTML', origDesc);
    vm.runInContext('closeModal();', ctx);

    // 打几张浮层视口边界保护
    vm.runInContext('S.ui.picker = { cardId: "sword", max: 4, x: 10, y: 400 };', ctx);
    const pickHtml = vm.runInContext('pickerHTML()', ctx);
    const leftPx = Number(/left:(\d+)px/.exec(pickHtml)?.[1] ?? 0);
    ok(leftPx >= 100 && leftPx <= 275, `打几张浮层左边缘自动夹逼在视口内（left=${leftPx}px）`);
    vm.runInContext('S.ui.picker = null; syncPicker();', ctx);

    // rev 去重避免重复渲染
    ctx.__dupSt = st;
    const r1 = vm.runInContext('S.rev = 10; applyState(__dupSt, 10);', ctx);
    const r2 = vm.runInContext('applyState(__dupSt, 11);', ctx);
    ok(r1 === false && r2 === true, 'applyState 按版本号去重，跳过同版本重复渲染');

    // 角色信息：隐藏角色不在场时技能打码
    const cm = vm.runInContext('charsModal()', ctx);
    ok(cm.includes('天使（demo）') && cm.includes('？？？'), '未变身的形态只露名字，技能打码');

    // 第二阶段：移动端顶栏菜单、实时战报条、触屏详情弹窗、我的状态条
    renderState(st);
    const phase2Html = readApp();
    ok(phase2Html.includes('data-act="menu"'), '窄屏顶栏提供房间菜单入口');
    ok(phase2Html.includes('id="log-ticker"'), '窄屏顶部提供 1 行实时战报播报条');
    ok(phase2Html.includes('class="my-vitals only-narrow"'), '手牌栏顶部集成个人血量/格挡/攻防速览条');
    ok(phase2Html.includes('data-act="inspect-player"'), '玩家卡片支持触屏点击查看详情');
    ok(openModal({ type: 'menu' }).includes('房间菜单') && openModal({ type: 'menu' }).includes(st.code), '房间菜单弹窗包含房间码与常用功能');
    const ipHtml = openModal({ type: 'inspect-player', seat: 1 });
    ok(ipHtml.includes('手牌明细') && ipHtml.includes('当前状态') && !ipHtml.includes('undefined'), '玩家详情弹窗渲染完整状态与手牌');
    vm.runInContext('closeModal();', ctx);

    // 战报增量未读计数与播报条更新
    vm.runInContext('S.log = []; S.lastSeq = 0; S.unreadLog = 0; appendLog([{ seq: 1, text: "命运人偶 对你造成 5 点伤害" }]);', ctx);
    ok(vm.runInContext('S.unreadLog', ctx) === 1, '新战报到达时累计未读数');
    ok(els.get('#log-ticker').innerHTML.includes('命运人偶 对你造成 5 点伤害'), '战报播报条局部更新最新一条战报');

    // 第三阶段：单位血量/格挡增量计算（用于飘字与血条过渡动画）
    {
        const sBefore = JSON.parse(JSON.stringify(st));
        const sAfter = JSON.parse(JSON.stringify(st));
        sAfter.players[0].hp = Math.max(0, sBefore.players[0].hp - 7);
        sAfter.players[0].shield = (sBefore.players[0].shield ?? 0) + 3;
        ctx.__sb = sBefore;
        ctx.__sa = sAfter;
        vm.runInContext('S.prevUnits.clear(); computeUnitDeltas(__sb);', ctx);
        const delta = vm.runInContext('computeUnitDeltas(__sa).get("p-1")', ctx);
        ok(delta && delta.hpDelta === -7 && delta.shieldDelta === 3, '正确检测出单位掉血与加盾增量（供飘字动画使用）');
    }

    vm.runInContext('S.state = null', ctx);
}

/* ---------------- 公网地址展示 ---------------- */
section('公网地址展示');
{
    ctx.TUNNEL = 'https://demo-tunnel.trycloudflare.com';
    vm.runInContext('META.tunnel = TUNNEL; renderHome();', ctx);
    let h = vm.runInContext('document.querySelector("#app").innerHTML', ctx);
    ok(h.includes('demo-tunnel.trycloudflare.com'), '首页显示公网地址');
    ok(h.includes('data-act="copy-tunnel"'), '首页有「复制」按钮');

    const waiting = JSON.parse(JSON.stringify(st));
    waiting.phase = 'waiting';
    waiting.players.forEach((p) => { p.charId = null; p.isCurrent = false; });
    waiting.you = { seat: 1, name: waiting.players[0].name, isHost: true, isPlayer: true };
    h = renderState(waiting);
    ok(h.includes(`demo-tunnel.trycloudflare.com/?c=${waiting.code}`), '大厅分享链接用的是公网地址');

    vm.runInContext('META.tunnel = null;', ctx);
    renderState(st);
}

/* ---------------- PvE 渲染 ---------------- */
section('PvE 渲染');
let pveSt = null;
const pveRenderStates = [];
{
    const CODE3 = 'UITEP';
    const Q = [{ token: 'p-a', name: '船长' }, { token: 'p-b', name: '水手' }];
    const e3 = (args, who) => runEngine({ token: who.token, name: who.name, code: CODE3, args });
    const patch3 = (fn) => {
        const file = path.join(DATA, 'tarot', 'rooms.json');
        const all = JSON.parse(fs.readFileSync(file, 'utf8'));
        fn(all[`group:${CODE3}`]);
        fs.writeFileSync(file, JSON.stringify(all, null, 2));
    };
    await e3(['create', 'pve', 'harbor'], Q[0]);
    const lobbyState = await buildState(CODE3, Q[0].token);
    let h = renderState(lobbyState);
    ok(h.includes('PvE') && h.includes('港口') && h.includes('码头水手'), 'PvE 大厅显示地图与阶段');
    ok(h.includes('data-act="pve-solo"') === false, '进入房间后不再显示首页 PvE 入口');
    await e3(['join'], Q[1]);
    await e3(['start'], Q[0]);
    let s3 = await buildState(CODE3, Q[0].token);
    for (const o of s3.charStage.order) await e3(['char', o.seat === 1 ? 'paladin' : 'assassin'], Q[o.seat - 1]);
    s3 = await buildState(CODE3, Q[0].token);
    pveSt = s3;
    h = renderState(s3);
    ok(s3.mode === 'pve' && s3.foes.length === 1, 'PvE 状态带怪物');
    ok(h.includes('码头水手') && h.includes('foe'), '渲染怪物卡');
    ok(h.includes('pill stage') && h.includes('/3'), '显示阶段进度');
    ok(!!s3.foes[0].intent, '适配层带敌人意图');
    ok(h.includes('敌人意图') && h.includes(s3.foes[0].intent.name), '敌人意图单独一行显示');
    ok(!h.includes('undefined') && !h.includes('NaN'), 'PvE 战斗界面没有 undefined / NaN');

    // PvE 的权杖是 3 格挡，手牌说明要跟着变
    const wandState = JSON.parse(JSON.stringify(s3));
    const meIdx = wandState.you.seat - 1;
    wandState.players[meIdx].hand = { wand: 2, cup: 1 };
    wandState.players[meIdx].handTotal = 3;
    h = renderState(wandState);
    ok(h.includes('获得 3 点格挡'), 'PvE 权杖说明显示 3 格挡（而不是 2）');
    ok(h.includes('回复 2 点生命（可以给队友）'), 'PvE 圣杯说明可以给队友');
    renderState(s3);

    // 觉醒投票
    const awakenState = JSON.parse(JSON.stringify(s3));
    awakenState.phase = 'awaken';
    awakenState.awaken = {
        options: meta().awakenable.map((a) => ({ id: a.id, name: a.name, upText: a.upText, revText: a.revText })),
        picked: [{ seat: 2, name: '水手', cardId: 3, cardName: '皇后' }],
        waiting: [{ seat: 1, name: '船长' }],
        isMine: true,
        myPick: null,
    };
    awakenState.you = { ...awakenState.you, seat: 1 };
    awakenState.players.forEach((p, i) => { p.isYou = i === 0; p.isCurrent = false; });
    pveRenderStates.push(awakenState);
    h = renderState(awakenState);
    ok(h.includes('觉醒') && h.includes('awaken-card'), '觉醒投票界面');
    ok(h.includes('水手 →') && h.includes('皇后'), '显示别人的选择');
    ok(h.includes('ac-votes') && h.includes('👥 水手'), '每张觉醒牌下面显示队友投票');
    ok(h.includes('ac-count') && h.includes('1 票'), '觉醒牌显示票数');
    ok(!h.includes('undefined') && !h.includes('NaN'), '觉醒界面没有 undefined / NaN');

    // 选目标 / 视为 / 弃牌
    const targetState = JSON.parse(JSON.stringify(s3));
    targetState.phase = 'target';
    targetState.pick = {
        kind: 'target', isMine: true, cardId: 'cup', cardName: '圣杯', as: null, count: 1,
        options: targetState.players.map((p) => ({ seat: p.seat, name: p.name, hp: p.hp, maxHp: p.maxHp })),
    };
    pveRenderStates.push(targetState);
    h = renderState(targetState);
    ok(h.includes('选一个目标') && h.includes('data-act="target"'), '选队友目标界面');
    ok(h.includes('pick-target') && h.includes('🎯 选择'), '选目标时直接高亮上方场上可选单位卡片');
    ok(h.includes('给目标回复 2 点生命'), '选目标时显示圣杯效果');

    const suitState = JSON.parse(JSON.stringify(s3));
    suitState.phase = 'suit';
    suitState.pick = { kind: 'suit', isMine: true, cardId: 'sword', cardName: '宝剑', as: null, count: 1 };
    pveRenderStates.push(suitState);
    h = renderState(suitState);
    ok(h.includes('魔术师') && h.includes('data-act="suit"'), '视为任意小牌界面');

    const discardState = JSON.parse(JSON.stringify(s3));
    discardState.phase = 'discard';
    discardState.players[discardState.you.seat - 1].hand = { sword: 2, cup: 1 };
    discardState.pick = {
        kind: 'discard', isMine: true, cfg: { atkPer: 3 }, selected: {}, cardId: null, cardName: null,
    };
    pveRenderStates.push(discardState);
    h = renderState(discardState);
    ok(h.includes('选择要丢弃的手牌') && h.includes('data-act="sel-card"'), '觉醒弃牌界面');
    ok(h.includes('data-act="sel-done"') && h.includes('data-act="sel-undo"') && h.includes('data-act="sel-all"'), '弃牌有确认/清空/全选');
    vm.runInContext('S.ui.localDiscard = { sword: 2 };', ctx);
    const discardSelHtml = renderState(discardState);
    ok(discardSelHtml.includes('预计效果：本回合攻击力 +6') && discardSelHtml.includes('data-act="sel-dec"'), '本地多选弃牌实时预览收益并提供单张减 1 按钮');
    vm.runInContext('S.ui.localDiscard = {};', ctx);

    const convertState = JSON.parse(JSON.stringify(s3));
    convertState.phase = 'discard';
    convertState.players[convertState.you.seat - 1].hand = { sword: 4, wand: 4 };
    convertState.pick = { kind: 'convert', isMine: true, cfg: { to: 'hope', max: 4 }, selected: {} };
    pveRenderStates.push(convertState);
    const convertHtml = renderState(convertState);
    ok(convertHtml.includes('选择至多 4 张手牌转化为「希望」') && convertHtml.includes('确认转化'), '星星正位渲染至多 4 张本地多选转化界面');

    // 结算
    const endState = JSON.parse(JSON.stringify(s3));
    endState.phase = 'ended';
    endState.pve = {
        ...endState.pve, won: true, stageIndex: 2,
        ranking: [
            { name: '船长', alive: true, dealt: 120, taken: 60, blocked: 25, healed: 30, score: 224 },
            { name: '水手', alive: true, dealt: 90, taken: 40, blocked: 10, healed: 10, score: 142 },
        ],
    };
    h = renderState(endState);
    pveRenderStates.push(endState);
    ok(h.includes('通关') && h.includes('rank-table') && h.includes('格挡'), 'PvE 结算排行榜包含格挡列');
    ok(h.includes('224') && h.includes('142'), '排行榜显示含格挡的综合分');

    // 圣女弹窗仅展示本场战斗用过的牌
    const saintSt = JSON.parse(JSON.stringify(s3));
    saintSt.priv.usedMajors = [3, 6];
    renderState(saintSt);
    const dmHtml = openModal({ type: 'divine' });
    ok(dmHtml.includes('皇后') && dmHtml.includes('恋人') && !dmHtml.includes('审判'),
        '圣女神启弹窗仅列出本场战斗自己用过的塔罗牌');
    vm.runInContext('closeModal();', ctx);

    // PvE 规则弹窗与怪物详情弹窗
    const helpHtml = openModal({ type: 'help' });
    ok(helpHtml.includes('PvE 玩法说明'), 'PvE 规则弹窗');
    ok(openModal({ type: 'chars' }).includes('嘲讽') && openModal({ type: 'chars' }).includes('猎物标记'),
        '角色弹窗包含新技能');
    const foeInspectHtml = openModal({ type: 'inspect-foe', i: 0 });
    ok(foeInspectHtml.includes(s3.foes[0].name) && foeInspectHtml.includes('下回合意图'), '怪物详情弹窗显示名称与下回合意图');
    // 首页（S.state === null）点「查看 PvE 专属改动与规则」不能崩溃
    vm.runInContext('S.state = null;', ctx);
    const homePveHelp = openModal({ type: 'help', mode: 'pve' });
    ok(homePveHelp.includes('PvE 玩法说明') && homePveHelp.includes('港口'), '首页未进房间时打开 PvE 规则弹窗不报错');
    vm.runInContext('closeModal();', ctx);

    // 首页 PvE 地图切换（港口 / 失时钟楼）与新手教学入口
    vm.runInContext('S.homeMode = "pve"; S.pveMap = "clocktower"; renderHome();', ctx);
    const ctHome = readApp();
    ok(ctHome.includes('data-act="home-map"') && ctHome.includes('失时钟楼') && ctHome.includes('钟卫与调音师')
        && ctHome.includes('永停主宰·司时巨钟'), '首页 PvE 模式展示双地图选择器与失时钟楼阶段');
    ok(ctHome.includes('data-act="tutorial-pvp"') && ctHome.includes('data-act="tutorial-pve"'),
        '首页展示 PvP / PvE 互动教学入口');

    // PvE 支援目标（单击玩家卡切换 + 右上角 ℹ 看详情 + 手牌区支援提示条）
    const allySt = JSON.parse(JSON.stringify(s3));
    allySt.phase = 'minor';
    allySt.players[0].allySeat = 2;
    pveRenderStates.push(allySt);
    const allyHtml = renderState(allySt);
    ok(allyHtml.includes('data-act="focus-ally"') && allyHtml.includes('✚ 支援')
        && allyHtml.includes('data-act="inspect-player"') && allyHtml.includes('ally-bar other'),
        'PvE 多人局玩家卡单击切换支援目标、右上角保留 ℹ 详情按钮并在手牌区显示支援提示条');

    // 互动教学引导条与高亮渲染
    const tutSt = JSON.parse(JSON.stringify(s3));
    tutSt.phase = 'major';
    tutSt.currentSeat = 1;
    tutSt.players.forEach((p, i) => { p.isCurrent = i === 0; });
    tutSt.major = { hidden: false, id: 7, name: '战车', slug: '07-the-chariot', upText: '晕眩', revText: '判定', side: null };
    tutSt.tutorial = {
        mode: 'pve', step: 1, total: 6, done: false,
        title: '第 1 步：敌人意图 & 切换集火目标',
        body: '测试引导内容',
        action: '👉 点击目标',
        highlight: 'side-up',
    };
    pveRenderStates.push(tutSt);
    const tutHtml = renderState(tutSt);
    ok(tutHtml.includes('tut-banner') && tutHtml.includes('data-act="tutorial-exit"') && tutHtml.includes('tut-hl'),
        '互动教学局渲染顶部引导条、退出按钮与目标按钮高亮');

    // 失时钟楼多怪同场 & Boss 蓄力/破招意图渲染
    const multiSt = JSON.parse(JSON.stringify(s3));
    multiSt.map = { id: 'clocktower', name: '失时钟楼', subtitle: '', desc: '', stages: [] };
    multiSt.pve = { ...multiSt.pve, mapId: 'clocktower', mapName: '失时钟楼', target: 0 };
    multiSt.foes = [
        {
            i: 0, id: 'clockboss', name: '永停主宰·司时巨钟', title: '摆锤', desc: '', isBoss: true, kind: 'boss',
            hp: 150, maxHp: 170, atk: 8, def: 2, dmgReduce: 1, shield: 18, alive: true, phase: 0,
            intent: { name: '⚠️ 午夜钟鸣', desc: '击破当前 18 点格挡可打断！', phase: 0, stunned: false, extra: false, charging: true },
            statuses: [{ key: 'clockCharge', name: '⚠️ 零点蓄力', kind: 'buff', text: '', stacks: 1, turns: 0 }],
        },
        {
            i: 1, id: 'riftgear', name: '裂隙发条', title: '助推齿轮', desc: '', isBoss: false, kind: 'minion',
            hp: 26, maxHp: 26, atk: 2, def: 0, dmgReduce: 0, shield: 0, alive: true, phase: 0,
            intent: { name: '注入动能', desc: '叠加速', phase: 0, stunned: false, extra: false },
            statuses: [],
        },
    ];
    pveRenderStates.push(multiSt);
    const multiHtml = renderState(multiSt);
    ok(multiHtml.includes('data-act="focus-foe"') && multiHtml.includes('裂隙发条')
        && multiHtml.includes('intent-item boss charging') && multiHtml.includes('午夜钟鸣'),
        '双怪同场渲染集火切换与 Boss 蓄力破招高亮意图');

    const brokenSt = JSON.parse(JSON.stringify(multiSt));
    brokenSt.foes[0].shield = 0;
    brokenSt.foes[0].intent = { name: '💥 齿轮卡死', desc: '蓄力格挡已被击破！', phase: 0, stunned: false, extra: false, broken: true };
    const brokenHtml = renderState(brokenSt);
    ok(brokenHtml.includes('intent-item boss broken') && brokenHtml.includes('齿轮卡死'),
        '击破蓄力格挡后意图高亮切换为「齿轮卡死」');

    // 觉醒星星逆位：2 张感受绝望文案
    const corrupt2St = JSON.parse(JSON.stringify(s3));
    corrupt2St.phase = 'discard';
    corrupt2St.pick = { kind: 'corrupt', isMine: true, feelCount: 2 };
    ok(renderState(corrupt2St).includes('获得 2 张「感受绝望」'), '觉醒星星逆位提示获得 2 张感受绝望');

    renderState(s3);
}

/* ---------------- 按钮一致性 ---------------- */
section('按钮与处理函数');
const acts = new Set();
for (const m of [st, { ...st, phase: 'ended', winner: '阿甲' }, wheelSt, ...pveRenderStates]) {
    const h = renderState(m);
    for (const mm of h.matchAll(/data-act="([^"]+)"/g)) acts.add(mm[1]);
}
const handled = new Set(['modal-close', 'create', 'join', 'spectate', 'copy-code', 'copy-link', 'help',
    'majors', 'majors-item', 'majors-mode',
    'codex', 'codex-back', 'codex-item', 'chars', 'leave', 'leave-confirm', 'start', 'char', 'char-preview', 'side',
    'done', 'pick', 'skill', 'trade', 'deal-open', 'deal', 'deal-exit', 'pour', 'restart', 'giveup',
    'giveup-confirm', 'kick', 'kick-confirm', 'copy-tunnel', 'solo', 'add-bot', 'level', 'log-toggle', 'divine-card', 'divine-reset', 'divine-side',
    'pick-count', 'tile', 'holy', 'toggle-players', 'toggle-hand',
    'pve-create', 'pve-solo', 'awaken', 'target', 'target-cancel', 'suit', 'suit-cancel',
    'sel-card', 'sel-dec', 'sel-all', 'sel-done', 'sel-undo', 'sel-cancel', 'focus-foe', 'focus-pvp', 'focus-ally',
    'tutorial-pvp', 'tutorial-pve', 'tutorial-exit',
    'home-mode', 'home-map', 'pve-info', 'menu', 'inspect-player', 'inspect-foe', 'reload']);
const unknown = [...acts].filter((a) => !handled.has(a));
ok(unknown.length === 0, '所有按钮都有处理函数', unknown.join(', '));

/* ---------------- 房间回收 ---------------- */
section('房间回收');
{
    const { reapRooms } = await import('./server/adapter.js');
    const file = path.join(DATA, 'tarot', 'rooms.json');
    const mk = (ts, phase = 'waiting') => ({
        key: 'x', createdAt: ts, lastActive: ts, phase, round: 1, turnIndex: 0,
        players: [], major: null, wheel: null, hiddenFor: null, turn: {},
    });
    const old = Date.now() - 5 * 3600 * 1000;
    const fresh = Date.now() - 60 * 1000;
    fs.writeFileSync(file, JSON.stringify({
        'group:OLD1': mk(old), 'group:OLD2': mk(old), 'group:END1': mk(old, 'ended'),
        'group:NEW1': mk(fresh), 'group:NEW2': mk(fresh), 'group:NEW3': mk(fresh),
    }, null, 2));

    // TTL 回收：过期的删；已结束的即使有人看着也删；新鲜的不动
    let r = reapRooms({ ttl: 2 * 3600 * 1000, maxRooms: 100, isBusy: (c) => c === 'END1' });
    ok(r.dropped.length === 3 && r.remaining === 3, `TTL 回收：删 ${r.dropped.length} 个、剩 ${r.remaining} 个（期望 3 / 3）`);
    ok(!r.dropped.includes('group:NEW1'), '新鲜的房间不会被回收');

    // 数量上限：超了就按最久未活动清到上限
    r = reapRooms({ ttl: 24 * 3600 * 1000, maxRooms: 2, isBusy: () => false });
    ok(r.remaining === 2, `数量上限：清到 ${r.remaining} 个（期望 2）`);

    // 有人在线且没打完的房间不回收
    fs.writeFileSync(file, JSON.stringify({ 'group:BUSY': mk(old) }, null, 2));
    r = reapRooms({ ttl: 1000, maxRooms: 100, isBusy: () => true });
    ok(r.dropped.length === 0 && r.remaining === 1, '有人在线且在打牌的房间不回收');
}

fs.rmSync(DATA, { recursive: true, force: true });
console.log(`\n${fail === 0 ? '🎉' : '⚠️'} 通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
