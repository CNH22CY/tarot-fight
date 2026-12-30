/* ===========================================================
   塔罗对战 · 联机版  —  前端
   原版规则引擎在服务端，这里只负责「看得懂、点得动」
   =========================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
const normCode = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

/** 卡牌/角色的图标与短名 */
const ICON = {
    sword: '🗡', cup: '🏺', coin: '🪙', wand: '🪄', pistol: '🔫',
    hope: '✨', despair: '🖤', justice: '⚔️', potion: '🧪',
    gaze: '👁️', guard: '🛡️', blood: '🩸', contract: '📜',
    iSword: '🗡', iCup: '🏺', iCoin: '🪙', iWand: '🪄',
    despairFeel: '🖤', junk: '💧',
};

const S = {
    code: null,
    token: null,
    name: '',
    botLevel: 'normal',
    homeMode: 'pvp',
    pveMap: 'harbor',
    pveBots: 2,
    state: null,
    log: [],
    lastSeq: 0,
    unreadLog: 0,
    rev: -1,
    es: null,
    sseOk: false,
    sseFallbackTimer: null,
    pollTimer: null,
    pollingInFlight: false,
    busy: false,
    spectator: false,
    pendingCode: '',
    pendingState: null,
    majorKey: null,
    renderedLog: { el: null, firstSeq: 0, lastSeq: 0, len: 0 },
    ui: {
        modal: null,
        picker: null,
        divineId: null,
        showPlayers: true,
        handOpenOverride: null,
        lastPhase: null,
        lastModalHtml: '',
        previewChar: null,
        localDiscard: {},
    },
    prevUnits: new Map(),
    prevMyTurn: null,
    slots: {},
    unitCache: new Map(),
};

let META = null;
const card = (id) => META.cards[id] ?? { name: id, short: id, text: '', kind: 'minor' };
/** 卡牌说明按当前模式与状态显示（含星币当前实时伤害与衰减提示） */
function cardText(id) {
    const c = card(id);
    if (S.state?.mode === 'pve') {
        if (id === 'wand') return '获得 3 点格挡（可以给队友）';
        if (id === 'cup') return '回复 2 点生命（可以给队友）';
        if (id === 'pistol') return '无视格挡造成 12 点奇迹伤害（PvE）';
    }
    if ((id === 'coin' || id === 'iCoin') && S.state?.priv) {
        const you = youOf(S.state);
        const coinBonus = S.state.priv.coinBonus ?? 0;
        const coinUp = (you?.statuses ?? []).find((s) => s.key === 'coinUp')?.stacks ?? 0;
        const dmg = 1 + coinBonus + coinUp;
        const idle = S.state.priv.coinIdleTurns ?? 0;
        const warn = coinBonus > 0 && idle % 2 === 1 ? ' · 本回合不出将 -1' : '';
        return `${id === 'iCoin' ? '免出牌 · ' : ''}当前单张 ${dmg} 点奇迹伤害${warn}`;
    }
    return c.text || '';
}
const charOf = (id) => META.characters.find((c) => c.id === id) ?? null;
const youOf = (st) => st?.players?.find((p) => p.isYou) ?? null;

/* ---------------- 网络 ---------------- */
async function getJSON(url) {
    const r = await fetch(url, { cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
}
async function postJSON(url, body) {
    const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { error: j.error || `请求失败（HTTP ${r.status}）` };
    return j;
}

/* ---------------- 小工具 ---------------- */
function toast(msg, isErr = false) {
    if (!msg) return;
    const root = $('#toast-root');
    if (!root) return;
    const el = document.createElement('div');
    el.className = `toast${isErr ? ' err' : ''}`;
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => el.remove(), 3400);
}

function turnToast(msg) {
    if (!msg) return;
    const root = $('#toast-root');
    if (!root) return;
    const el = document.createElement('div');
    el.className = 'toast turn-toast';
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => el.remove(), 2000);
}

let kickedNotified = false;
/** 被房主移出 / 出局时提示一次 */
function noteKicked() {
    if (kickedNotified || !S.token || !S.state?.you) return;
    const me = youOf(S.state);
    if (!me) {
        kickedNotified = true;
        toast('你已被房主移出房间', true);
        return;
    }
    if (!me.alive) {
        kickedNotified = true;
        toast(S.state?.mode === 'pve' ? '你已经倒下了，队友还在战斗' : '你已经出局了', true);
    }
}

async function copyText(text) {
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
        } else {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
        }
        toast('已复制');
    } catch {
        toast(text);
    }
}

/* ===========================================================
   启动
   =========================================================== */
async function boot() {
    META = await getJSON('/api/meta');
    S.name = localStorage.getItem('tarot.nick') || '';
    S.botLevel = localStorage.getItem('tarot.botLevel') || 'normal';
    const code = normCode(new URLSearchParams(location.search).get('c'));
    if (code) await resumeOrPrompt(code);
    else renderHome();
}

async function resumeOrPrompt(code) {
    const token = localStorage.getItem(`tarot.token.${code}`);
    if (token) {
        try {
            const r = await getJSON(`/api/state?code=${encodeURIComponent(code)}&token=${encodeURIComponent(token)}`);
            if (r.state?.you?.isPlayer) return attach(code, token, r.state, r.log);
            if (r.state) { S.pendingState = r.state; }
        } catch { /* 房间没了 */ }
    }
    S.pendingCode = code;
    renderHome();
}

async function attach(code, token, state, log) {
    S.code = code;
    S.token = token || null;
    S.state = state;
    S.rev = -1;
    S.prevUnits.clear();
    S.prevMyTurn = null;
    S.slots = {};
    S.unitCache.clear();
    S.ui.previewChar = null;
    S.ui.localDiscard = {};
    kickedNotified = false;
    S.spectator = !!state?.isSpectator;
    if (token) localStorage.setItem(`tarot.token.${code}`, token);
    if (S.name) localStorage.setItem('tarot.nick', S.name);
    history.replaceState(null, '', `/?c=${code}`);
    if (!log) {
        try {
            const r = await getJSON(`/api/state?code=${encodeURIComponent(code)}${token ? `&token=${encodeURIComponent(token)}` : ''}`);
            if (r.state) S.state = r.state;
            if (typeof r.rev === 'number') S.rev = r.rev;
            log = r.log || [];
        } catch { log = []; }
    }
    await refreshTunnel();
    setLog(log);
    connect();
    render();
}

/** 隧道地址可能是在页面加载之后才起来的，进房间时再取一次 */
async function refreshTunnel() {
    try {
        const m = await getJSON('/api/meta');
        if (m && 'tunnel' in m && m.tunnel !== META.tunnel) META.tunnel = m.tunnel;
    } catch { /* ignore */ }
}

function setLog(list) {
    const prevLast = S.lastSeq;
    const hadLog = S.log.length > 0;
    S.log = list || [];
    S.lastSeq = S.log.length ? S.log[S.log.length - 1].seq : 0;
    if (!hadLog) {
        S.unreadLog = 0;
    } else if (!document.body.classList.contains('log-open')) {
        const freshCount = S.log.filter((e) => e.seq > prevLast).length;
        if (freshCount > 0) S.unreadLog += freshCount;
    }
    renderLog(true);
}

function appendLog(entries) {
    const fresh = (entries || []).filter((e) => e.seq > S.lastSeq);
    if (!fresh.length) return;
    S.log.push(...fresh);
    if (S.log.length > 500) S.log.splice(0, S.log.length - 500);
    S.lastSeq = fresh[fresh.length - 1].seq;
    if (!document.body.classList.contains('log-open')) {
        S.unreadLog += fresh.length;
    }
    renderLog();
}

/** 按版本号去重地应用新状态，避免 SSE + HTTP 响应在一次操作后重复整页重绘 */
function applyState(state, rev, { force = false } = {}) {
    if (!state) return false;
    if (!force && typeof rev === 'number' && rev <= S.rev && S.state) {
        return false;
    }
    if (typeof rev === 'number') S.rev = rev;
    S.state = state;
    S.spectator = !!state.isSpectator;
    render();
    return true;
}

function safeParseJSON(raw) {
    try { return JSON.parse(raw); } catch { return null; }
}

function connect() {
    if (S.es) { S.es.close(); S.es = null; }
    if (S.sseFallbackTimer) { clearTimeout(S.sseFallbackTimer); S.sseFallbackTimer = null; }
    if (!S.code) return;
    const myCode = S.code;
    const url = `/api/events?code=${encodeURIComponent(myCode)}${S.token ? `&token=${encodeURIComponent(S.token)}` : ''}`;
    const es = new EventSource(url);
    S.es = es;
    S.sseOk = false;

    const healthy = () => { S.sseOk = true; stopPolling(); };

    es.addEventListener('hello', (ev) => {
        healthy();
        const d = safeParseJSON(ev.data);
        if (!d) return;
        setLog(d.log || []);
        if (d.state) applyState(d.state, d.rev);
    });
    es.addEventListener('state', (ev) => {
        healthy();
        const d = safeParseJSON(ev.data);
        if (!d?.state) return;
        applyState(d.state, d.rev);
    });
    es.addEventListener('log', (ev) => {
        healthy();
        const d = safeParseJSON(ev.data);
        if (d?.entries) appendLog(d.entries);
    });
    es.addEventListener('gone', () => {
        if (S.code) {
            try { localStorage.removeItem(`tarot.token.${S.code}`); } catch { /* ignore */ }
        }
        S.code = null;
        S.token = null;
        S.state = null;
        render();
        toast('房间已结束或不存在', true);
    });
    es.onerror = () => { if (S.code === myCode) startPolling(); };

    // 反向代理（例如 Cloudflare 隧道）可能把 SSE 整段缓冲：
    // 2.5 秒内一个事件都没收到，就改用轮询，保证别人动了你能看到
    S.sseFallbackTimer = setTimeout(() => {
        S.sseFallbackTimer = null;
        if (S.code === myCode && !S.sseOk) startPolling();
    }, 2500);
}

/* ---------------- 兜底通道：带版本号的轮询 ---------------- */
function startPolling() {
    if (S.pollTimer || !S.code) return;
    S.pollTimer = setInterval(pollOnce, 1200);
    pollOnce();
}

function stopPolling() {
    if (S.sseFallbackTimer) {
        clearTimeout(S.sseFallbackTimer);
        S.sseFallbackTimer = null;
    }
    if (S.pollTimer) {
        clearInterval(S.pollTimer);
        S.pollTimer = null;
    }
}

async function pollOnce() {
    if (!S.code || document.hidden || S.pollingInFlight) return;
    const reqCode = S.code;
    S.pollingInFlight = true;
    try {
        const r = await getJSON(`/api/state?code=${encodeURIComponent(reqCode)}${S.token ? `&token=${encodeURIComponent(S.token)}` : ''}&since=${S.rev}`);
        if (S.code !== reqCode || r.unchanged) return;
        if (r.state) {
            if (typeof r.rev === 'number' && r.rev <= S.rev && S.state) return;
            setLog(r.log || []);
            applyState(r.state, r.rev);
        }
    } catch { /* 单次失败忽略，下次再试 */ } finally {
        S.pollingInFlight = false;
    }
}

/* ===========================================================
   首页
   =========================================================== */
/** 人机难度选择 */
const LEVEL_LABEL = { easy: '简单', normal: '普通', hard: '困难' };
function levelPickHTML() {
    return `
      <div class="level-pick">
        <span class="dim">人机难度</span>
        ${['easy', 'normal', 'hard'].map((lv) => `
          <button class="lv ${S.botLevel === lv ? 'on' : ''}" data-act="level" data-level="${lv}">${LEVEL_LABEL[lv]}</button>
        `).join('')}
      </div>`;
}

/** 分享链接：优先用隧道公网地址（这样从本机打开也能把链接发给朋友） */
function shareLink(code = S.code) {
    const base = (META.tunnel || location.origin).replace(/\/+$/, '');
    return code ? `${base}/?c=${code}` : base;
}

function homeHTML() {
    const p = S.pendingCode;
    const joinable = S.pendingState && S.pendingState.phase !== 'waiting';
    const isPve = S.homeMode === 'pve';
    const maps = META.maps ?? [];
    const curMap = maps.find((m) => m.id === S.pveMap) ?? maps[0] ?? { id: 'harbor', name: '港口', desc: '', stages: [] };
    S.pveMap = curMap.id;
    const stages = curMap.stages ?? [];
    const mapIcon = (id) => (id === 'clocktower' ? '🕰️' : '🌊');
    return `
<div class="home">
  <div class="home-inner">
    <div class="hero">
      <div class="sigil">🃏</div>
      <h1>塔罗对战</h1>
      <p>22 张大阿卡纳 · 15 位角色 · 双地图 PvE 合作 · 免注册即开即玩</p>
      ${META.tunnel ? `
      <div class="tunnel-line">
        <span class="dim">公网地址</span>
        <b>${esc(META.tunnel)}</b>
        <button class="btn ghost" data-act="copy-tunnel">复制</button>
      </div>` : ''}
    </div>

    <div class="panel home-card name-bar">
      <label for="nick">你的名字</label>
      <input id="nick" type="text" maxlength="12" placeholder="无名占卜者" value="${esc(S.name)}">
      <span class="dim">其他人看到的名字</span>
    </div>

    <div class="home-grid">
      <div class="panel home-card create-card">
        <div class="home-card-head">
          <h2>创建房间</h2>
          <div class="mode-tabs" role="tablist" aria-label="游戏模式">
            <button class="mode-tab ${!isPve ? 'on' : ''}" data-act="home-mode" data-mode="pvp" role="tab" aria-selected="${!isPve}">🃏 PvP 混战</button>
            <button class="mode-tab ${isPve ? 'on' : ''}" data-act="home-mode" data-mode="pve" role="tab" aria-selected="${isPve}">🗺️ PvE 冒险</button>
          </div>
        </div>

        ${!isPve ? `
          <p>2~4 人混战，最后存活者获胜；可随时加人机陪打。</p>
          <button class="btn primary big wide" data-act="create">🃏 创建 PvP 房间</button>
          <button class="btn ghost wide" data-act="solo">🤖 单机练习（1v1 打人机）</button>
        ` : `
          <div class="map-pick" role="radiogroup" aria-label="选择地图">
            ${maps.map((m) => `
              <button type="button" class="map-opt ${m.id === curMap.id ? 'on' : ''}" data-act="home-map" data-map="${esc(m.id)}">
                <span class="map-opt-name">${mapIcon(m.id)} ${esc(m.name)}</span>
                <span class="map-opt-sub">${esc(m.subtitle || '')}</span>
              </button>
            `).join('')}
          </div>
          <p>${esc(curMap.desc || `1~4 人合作闯「${curMap.name}」：小怪 ×2 → 投票觉醒 → Boss。`)}</p>
          <div class="pve-stages">
            ${stages.map((sg, i) => `<span class="pve-stage ${sg.boss ? 'boss' : ''}">${i + 1}. ${esc(sg.name)}</span>`).join('')}
          </div>
          <button class="btn primary big wide" data-act="pve-create">${mapIcon(curMap.id)} 创建 PvE 房间（${esc(curMap.name)}）</button>
          <div class="pve-solo-line">
            <button class="btn ghost" style="flex:1" data-act="pve-solo">🤖 单人 + 人机开打</button>
            <select id="pve-bots" class="pve-bots" title="人机数量">
              <option value="1" ${S.pveBots === 1 ? 'selected' : ''}>1 个人机</option>
              <option value="2" ${S.pveBots === 2 ? 'selected' : ''}>2 个人机</option>
              <option value="3" ${S.pveBots === 3 ? 'selected' : ''}>3 个人机</option>
            </select>
          </div>
          <button class="link-btn" data-act="pve-info">查看 PvE 专属改动与规则 ▸</button>
        `}
        ${levelPickHTML()}
      </div>

      <div class="panel home-card">
        <h2>加入房间</h2>
        <p>输入朋友给你的 5 位房间码${p ? `：<b>${esc(p)}</b>` : ''}</p>
        <div class="field"><label>房间码</label><input id="code" class="code-input" type="text" maxlength="6" placeholder="ABCDE" value="${esc(p)}"></div>
        <button class="btn big wide" data-act="join">➡️ 加入房间</button>
        ${joinable ? `<button class="btn ghost wide" data-act="spectate">👀 这局已开始 · 观战</button>` : ''}
      </div>
    </div>

    <div class="panel home-card tutorial-card">
      <div class="tut-home-text">
        <h2>🎓 新手互动教学</h2>
        <p>固定牌序手把手演练，1 分钟亲自上手基础操作与进阶机制。</p>
      </div>
      <div class="tut-home-btns">
        <button class="btn primary" data-act="tutorial-pvp">🃏 PvP 互动教学</button>
        <button class="btn primary" data-act="tutorial-pve">🗺️ PvE 互动教学</button>
      </div>
    </div>

    <div class="home-foot">
      <div class="home-links">
        <button class="link-btn" data-act="majors">🃏 22张大牌图鉴</button>
        <span class="dim">·</span>
        <button class="link-btn" data-act="chars">🧙 角色图鉴</button>
        <span class="dim">·</span>
        <button class="link-btn" data-act="codex">📖 状态词条</button>
        <span class="dim">·</span>
        <button class="link-btn" data-act="help">❓ 玩法规则</button>
      </div>
      同一 WiFi 下打开局域网地址就能连 · 手机/电脑混着玩也没问题
    </div>
  </div>
</div>`;
}

function renderHome() {
    if (S.es) { S.es.close(); S.es = null; }
    stopPolling();
    S.code = null;
    S.token = null;
    S.rev = -1;
    S.ui.lastPhase = null;
    S.ui.handOpenOverride = null;
    S.ui.picker = null;
    S.ui.previewChar = null;
    S.ui.localDiscard = {};
    S.prevUnits.clear();
    S.prevMyTurn = null;
    S.slots = {};
    S.unitCache.clear();
    S.renderedLog = { el: null, firstSeq: 0, lastSeq: 0, len: 0 };
    document.body.classList.remove('in-room');
    document.body.classList.remove('log-open');
    $('#app').innerHTML = homeHTML();
    renderLog(true);
    closeModal();
    syncPicker();
}

/* ===========================================================
   游戏主界面
   =========================================================== */
/** 计算场上单位血量与格挡增量（用于局部刷新时的飘字与受击反馈） */
function computeUnitDeltas(st) {
    const deltas = new Map();
    const next = new Map();
    const visit = (key, hp, shield, alive) => {
        const prev = S.prevUnits.get(key);
        if (prev) {
            const hpDelta = hp - prev.hp;
            const shieldDelta = shield - prev.shield;
            if (hpDelta !== 0 || shieldDelta !== 0) {
                deltas.set(key, { hpDelta, shieldDelta });
            }
        }
        next.set(key, { hp, shield, alive });
    };
    if (st.mode === 'pve') {
        for (const f of st.foes ?? []) visit(`f-${f.i}`, f.hp, f.shield, f.alive);
    }
    for (const p of st.players ?? []) visit(`p-${p.seat}`, p.hp, p.shield, p.alive);
    S.prevUnits = next;
    return deltas;
}

/** 轮到自己行动时弹一次非阻塞回合提示 */
function checkTurnBanner(st) {
    const you = youOf(st);
    const active = ['char', 'major', 'minor', 'choice', 'awaken', 'target', 'suit', 'discard'].includes(st.phase);
    const isMine = active && !!(you && (
        (st.phase === 'char' && st.charStage?.isMyPick)
        || (st.phase === 'awaken' && st.awaken?.isMine)
        || (st.phase === 'choice' && st.wheel?.isMine)
        || (['target', 'suit', 'discard'].includes(st.phase) && st.pick?.isMine)
        || (['major', 'minor'].includes(st.phase) && you.isCurrent)
    ));
    if (S.prevMyTurn === false && isMine) {
        if (st.phase === 'char') turnToast('🧙 轮到你选择角色了');
        else if (st.phase === 'awaken') turnToast('🏅 战斗胜利！请投票觉醒塔罗牌');
        else if (st.phase === 'major') turnToast('✨ 轮到你的回合了！');
    }
    S.prevMyTurn = active ? isMine : null;
}

/** 手牌区显示模式：'none' 隐藏 / 'expanded' 展开 / 'collapsed' 折叠摘要 */
function handbarMode(st) {
    if (!st) return 'none';
    if (['waiting', 'char', 'awaken', 'ended'].includes(st.phase)) return 'none';
    if (!youOf(st)) return 'expanded';
    if (S.ui.handOpenOverride === true) return 'expanded';
    if (S.ui.handOpenOverride === false) return 'collapsed';
    return st.phase === 'minor' ? 'expanded' : 'collapsed';
}

function gameClassName(st, hMode, showPlayers) {
    return [
        'game',
        showPlayers ? '' : 'players-off',
        hMode === 'none' ? 'hand-none' : '',
        st.mode === 'pve' ? 'pve' : '',
        st.phase === 'target' && st.pick?.isMine ? 'picking-target' : '',
    ].filter(Boolean).join(' ');
}

function playersBarHTML(st, unitCount, showPlayers) {
    if (unitCount <= 0) return '';
    const picking = st.phase === 'target' && st.pick?.isMine;
    return `<div class="players-bar">
      <span class="dim">${picking ? '🎯 点击下方高亮卡片选择目标' : `${st.mode === 'pve' ? '场上单位' : '玩家'}（${unitCount}）· 点卡片看详情`}</span>
      <button class="collapse-btn" data-act="toggle-players" aria-expanded="${showPlayers ? 'true' : 'false'}">${showPlayers ? '收起 ▴' : '展开 ▾'}</button>
    </div>`;
}

function render() {
    const app = $('#app');
    if (!S.state) { renderHome(); return; }
    document.body.classList.add('in-room');

    if (S.state.phase !== S.ui.lastPhase) {
        S.ui.lastPhase = S.state.phase;
        S.ui.handOpenOverride = null;
        if (S.state.phase === 'discard') {
            S.ui.localDiscard = { ...(S.state.pick?.selected ?? {}) };
        } else {
            S.ui.localDiscard = {};
        }
        if (S.state.phase === 'char') {
            const mine = youOf(S.state)?.charId ?? null;
            if (mine) S.ui.previewChar = mine;
            else if (!S.ui.previewChar || !META.selectable.includes(S.ui.previewChar)) {
                S.ui.previewChar = META.selectable[0] ?? null;
            }
        }
        if (S.ui.picker) {
            S.ui.picker = null;
            syncPicker();
        }
    } else if (S.ui.picker && (!youOf(S.state)?.isCurrent || S.state.phase !== 'minor')) {
        S.ui.picker = null;
        syncPicker();
    }

    const deltas = computeUnitDeltas(S.state);
    checkTurnBanner(S.state);

    const key = S.state.major?.hidden ? 'hidden' : (S.state.major ? `m${S.state.major.id}` : 'none');
    const justDrew = key !== S.majorKey;
    S.majorKey = key;

    const st = S.state;
    const hMode = handbarMode(st);
    const forceShowPlayers = st.phase === 'target' && !!st.pick?.isMine;
    const showPlayers = forceShowPlayers || S.ui.showPlayers !== false;
    const unitCount = (st.players?.length ?? 0) + (st.mode === 'pve' ? (st.foes?.length ?? 0) : 0);

    const root = $('#game-root');
    if (root) {
        // 局部增量更新：保留已有 DOM 节点，使血条过渡动画生效并支持受击/治疗飘字
        root.className = gameClassName(st, hMode, showPlayers);

        const patchSlot = (id, html, slotKey) => {
            if (S.slots[slotKey] === html) return false;
            const el = $(`#${id}`);
            if (!el) return false;
            el.innerHTML = html;
            S.slots[slotKey] = html;
            return true;
        };

        patchSlot('slot-topbar', topbarHTML(st), 'topbar');
        patchSlot('slot-intent', intentHTML(st), 'intent');
        patchSlot('slot-players-bar', playersBarHTML(st, unitCount, showPlayers), 'playersBar');
        patchSlot('slot-tutorial', tutorialHTML(st), 'tutorial');

        const playersEl = $('#slot-players');
        if (playersEl) patchPlayersDOM(playersEl, st, deltas);

        const stageEl = $('#slot-stage');
        const nextStageHtml = stageHTML(st, { justDrew });
        if (stageEl && S.slots.stage !== nextStageHtml) {
            const prevStage = stageEl.scrollTop ?? 0;
            stageEl.innerHTML = nextStageHtml;
            S.slots.stage = nextStageHtml;
            stageEl.scrollTop = prevStage;
        }

        const nextHandHtml = hMode === 'none' ? '' : handbarHTML(st, hMode === 'collapsed');
        if (S.slots.handbar !== nextHandHtml) {
            const prevHand = $('.hand')?.scrollLeft ?? 0;
            patchSlot('slot-handbar', nextHandHtml, 'handbar');
            const hand = $('.hand');
            if (hand) hand.scrollLeft = prevHand;
        }
    } else {
        const prevHand = $('.hand')?.scrollLeft ?? 0;
        const prevPlayers = $('.players')?.scrollLeft ?? 0;
        const prevStage = $('.stage')?.scrollTop ?? 0;

        const topHtml = topbarHTML(st);
        const intentHtml = intentHTML(st);
        const barHtml = playersBarHTML(st, unitCount, showPlayers);
        const tutHtml = tutorialHTML(st);
        const stageHtml = stageHTML(st, { justDrew });
        const handHtml = hMode === 'none' ? '' : handbarHTML(st, hMode === 'collapsed');
        const specs = buildUnitSpecs(st);

        app.innerHTML = `
<div class="${gameClassName(st, hMode, showPlayers)}" id="game-root">
  <div id="slot-topbar" class="slot-contents">${topHtml}</div>
  <div id="slot-ticker" class="slot-contents">${logTickerHTML()}</div>
  <div class="board">
    <div class="players-wrap">
      <div id="slot-intent" class="slot-contents">${intentHtml}</div>
      <div id="slot-players-bar" class="slot-contents">${barHtml}</div>
      <div class="players" id="slot-players">${specs.map((s) => s.html).join('')}</div>
    </div>
    <div id="slot-tutorial" class="slot-contents">${tutHtml}</div>
    <section class="stage" id="slot-stage">${stageHtml}</section>
    <div id="slot-handbar" class="slot-contents">${handHtml}</div>
  </div>
</div>`;

        S.slots = { topbar: topHtml, intent: intentHtml, playersBar: barHtml, tutorial: tutHtml, stage: stageHtml, handbar: handHtml };
        S.unitCache.clear();
        for (const s of specs) {
            S.unitCache.set(s.key, { head: s.headHtml, nums: s.numsHtml, body: s.bodyHtml });
        }

        const hand = $('.hand');
        if (hand) hand.scrollLeft = prevHand;
        const playersEl = $('.players');
        if (playersEl) playersEl.scrollLeft = prevPlayers;
        const stage = $('.stage');
        if (stage) stage.scrollTop = prevStage;
    }

    renderLog();
    syncModal({ fromRender: true });
    noteKicked();
}

function spawnFloat(article, delta) {
    if (!article || !delta) return;
    let offset = 0;
    const emit = (text, cls) => {
        const el = document.createElement('span');
        el.className = `float-num ${cls}`;
        el.textContent = text;
        if (offset) el.style.top = `${36 + offset * 20}%`;
        offset++;
        article.appendChild(el);
        setTimeout(() => el.remove(), 950);
    };
    if (delta.hpDelta < 0) {
        emit(`${delta.hpDelta}`, 'dmg');
        article.classList.remove('hit-shake');
        void article.offsetWidth;
        article.classList.add('hit-shake');
        setTimeout(() => article.classList.remove('hit-shake'), 460);
    } else if (delta.hpDelta > 0) {
        emit(`+${delta.hpDelta}`, 'heal');
        article.classList.remove('heal-glow');
        void article.offsetWidth;
        article.classList.add('heal-glow');
        setTimeout(() => article.classList.remove('heal-glow'), 520);
    }
    if (delta.shieldDelta > 0) {
        emit(`+${delta.shieldDelta} 🛡`, 'shield');
    }
}

function patchPlayersDOM(container, st, deltas) {
    const specs = buildUnitSpecs(st);
    const children = [...(container.children ?? [])];
    const sameOrder = children.length === specs.length
        && children.every((el, idx) => el.dataset?.unitKey === specs[idx].key);

    if (!sameOrder) {
        container.innerHTML = specs.map((s) => s.html).join('');
        S.unitCache.clear();
        for (const s of specs) {
            S.unitCache.set(s.key, { head: s.headHtml, nums: s.numsHtml, body: s.bodyHtml });
        }
        return;
    }

    for (let i = 0; i < specs.length; i++) {
        const spec = specs[i];
        const article = children[i];
        const cache = S.unitCache.get(spec.key) ?? {};

        const keepShake = article.classList?.contains?.('hit-shake');
        const keepHeal = article.classList?.contains?.('heal-glow');
        article.className = `${spec.cls}${keepShake ? ' hit-shake' : ''}${keepHeal ? ' heal-glow' : ''}`;
        article.dataset.act = spec.act;
        if (spec.attrName === 'seat') {
            article.dataset.seat = String(spec.attrVal);
            delete article.dataset.i;
        } else {
            article.dataset.i = String(spec.attrVal);
            delete article.dataset.seat;
        }
        if (spec.title !== undefined) article.title = spec.title;

        const bar = article.querySelector('.hpbar i');
        if (bar) {
            bar.className = spec.hpCls;
            bar.style.width = spec.hpPct;
        }
        if (cache.head !== spec.headHtml) {
            const headEl = article.querySelector('.p-head');
            if (headEl) headEl.innerHTML = spec.headHtml;
            cache.head = spec.headHtml;
        }
        if (cache.nums !== spec.numsHtml) {
            const numsEl = article.querySelector('.p-nums');
            if (numsEl) numsEl.innerHTML = spec.numsHtml;
            cache.nums = spec.numsHtml;
        }
        if (cache.body !== spec.bodyHtml) {
            const bodyEl = article.querySelector('.p-body');
            if (bodyEl) bodyEl.innerHTML = spec.bodyHtml;
            cache.body = spec.bodyHtml;
        }
        S.unitCache.set(spec.key, cache);
        spawnFloat(article, deltas.get(spec.key));
    }
}

function logTickerHTML() {
    const last = S.log.length ? S.log[S.log.length - 1] : null;
    const cls = last ? logClass(last.text) : 'sys';
    const text = last ? last.text : '战报会实时显示在这里…';
    const badge = S.unreadLog > 0 ? `<span class="ticker-badge">+${Math.min(S.unreadLog, 99)}</span>` : '<span class="ticker-more">战报 ▸</span>';
    return `<button class="log-ticker only-mobile" id="log-ticker" data-act="log-toggle" aria-label="展开战报">
      <span class="ticker-icon">📜</span>
      <span class="ticker-text ${cls}">${esc(text)}</span>
      ${badge}
    </button>`;
}

function topbarHTML(st) {
    const you = youOf(st);
    const myTurn = !!(you && you.isCurrent);
    const turnText = st.phase === 'ended' ? '本局结束'
        : st.phase === 'waiting' ? '等待开局'
            : st.phase === 'char' ? '选角色中'
                : st.phase === 'awaken' ? '觉醒投票'
                    : myTurn ? '轮到你' : `轮到 ${st.currentName ?? '—'}`;
    const pve = st.mode === 'pve' && st.pve;
    const unread = S.unreadLog > 0 ? `<i class="unread-dot" id="log-unread">${Math.min(S.unreadLog, 99)}</i>` : '';
    return `
<header class="topbar">
  <div class="brand">${pve ? '🗺️' : '🃏'} <span class="brand-text">塔罗对战</span><small>${st.tutorial ? 'TUTORIAL' : (pve ? 'PVE' : 'ONLINE')}</small></div>
  ${st.tutorial ? `<div class="pill tut-pill">🎓 教学 ${st.tutorial.step}/${st.tutorial.total}</div>` : ''}
  ${pve && !st.tutorial ? `<div class="pill stage">${esc(pve.mapName)} <b>${Math.min(pve.stageIndex + 1, pve.stageTotal)}</b>/${pve.stageTotal}</div>` : ''}
  <div class="pill round-pill"><span class="round-full">第 ${st.round} 回合</span><span class="round-short">R${st.round}</span></div>
  <div class="pill turn ${myTurn ? 'mine' : ''}">${esc(turnText)}</div>
  <div class="room-pill pill only-wide">房间 <b>${esc(st.code)}</b>
    <button class="icon-btn" data-act="copy-code" title="复制房间码">📋</button>
  </div>
  <nav class="top-actions">
    <button class="btn ghost only-wide" data-act="help" title="规则">❓<span class="lbl"> 规则</span></button>
    <button class="btn ghost only-wide" data-act="majors" title="大牌图鉴">🃏<span class="lbl"> 牌库</span></button>
    <button class="btn ghost only-wide" data-act="codex" title="词条">📖<span class="lbl"> 词条</span></button>
    <button class="btn ghost only-wide" data-act="chars" title="角色">🧙<span class="lbl"> 角色</span></button>
    <button class="btn ghost only-mobile log-btn" data-act="log-toggle" title="战报">📜<span class="lbl"> 战报</span>${unread}</button>
    <button class="btn ghost only-wide" data-act="leave" title="退出">🚪<span class="lbl"> 退出</span></button>
    <button class="btn ghost only-narrow" data-act="menu" title="菜单" aria-label="房间菜单">☰</button>
  </nav>
</header>`;
}

function hpClass(p) {
    const r = p.hp / Math.max(1, p.maxHp);
    return r <= 0.3 ? 'low' : r <= 0.6 ? 'mid' : '';
}

function handChips(hand) {
    const entries = Object.entries(hand).filter(([, n]) => n > 0);
    if (!entries.length) return '<span class="dim">无牌</span>';
    return entries.map(([id, n]) => {
        const c = card(id);
        return `<span class="chip" title="${esc(c.name)}：${esc(cardText(id))}">${ICON[id] ?? '•'}${n > 1 ? ` <b>${n}</b>` : ''}</span>`;
    }).join('');
}

function statusChipHTML(s) {
    const extra = [];
    if (s.stacks > 1) extra.push(`×${s.stacks}`);
    if (s.turns > 0) extra.push(`${s.turns}回合`);
    return `<button type="button" class="status ${s.kind}" data-act="codex-item" data-id="${esc(s.key)}" title="${esc(s.text)}">${esc(s.name)}${extra.length ? ` ${extra.join(' ')}` : ''}</button>`;
}

function targetSeatForPlayer(p, st) {
    if (st.phase !== 'target' || !st.pick?.isMine) return null;
    const opt = (st.pick.options ?? []).find((o) => !o.foe && o.seat === p.seat);
    return opt ? opt.seat : null;
}

function targetSeatForFoe(f, st) {
    if (st.phase !== 'target' || !st.pick?.isMine || !f.alive) return null;
    const aliveIdx = (st.foes ?? []).filter((x) => x.alive).findIndex((x) => x.i === f.i);
    if (aliveIdx < 0) return null;
    const opt = (st.pick.options ?? []).find((o) => o.foe && o.seat === aliveIdx + 1);
    return opt ? opt.seat : null;
}

function buildUnitSpecs(st) {
    const list = [];
    if (st.mode === 'pve') {
        for (const f of st.foes ?? []) list.push(foeSpec(f, st));
    }
    for (const p of st.players ?? []) list.push(playerSpec(p, st));
    return list;
}

function playerSpec(p, st) {
    const tSeat = targetSeatForPlayer(p, st);
    const isTarget = tSeat != null;
    const you = youOf(st);
    const pvpActive = st.mode !== 'pve' && !['waiting', 'char', 'ended'].includes(st.phase);
    const pveActive = st.mode === 'pve' && !['waiting', 'char', 'ended'].includes(st.phase);
    const aliveCount = (st.players ?? []).filter((x) => x.alive).length;
    const isMyPvpTarget = pvpActive && !!you?.alive && !p.isYou && p.alive && you.targetSeat === p.seat;
    const canPvpTarget = pvpActive && aliveCount > 2 && !!you?.alive && !p.isYou && p.alive && !isTarget;
    const canAllyTarget = pveActive && aliveCount > 1 && !!you?.alive && p.alive && !isTarget;
    const isMyAllyTarget = canAllyTarget && (you.allySeat ?? you.seat) === p.seat;
    const tutHl = st.tutorial?.highlight === `ally-${p.seat}`;
    const cls = [
        'player',
        'clickable',
        (p.isCurrent || p.isPicking) ? 'current' : '',
        p.isYou ? 'you' : '',
        p.alive ? '' : 'dead',
        isMyPvpTarget ? 'focused' : '',
        isMyAllyTarget ? 'ally-focused' : '',
        isTarget ? 'pick-target' : '',
        tutHl ? 'tut-hl' : '',
    ].filter(Boolean).join(' ');
    const statuses = p.statuses.map(statusChipHTML).join('');
    const beast = p.beast ? `
    <div class="pet-row">🐺 猛兽 ${p.beast.alive ? `${p.beast.hp}/${p.beast.maxHp} · 攻${p.beast.atk}/防${p.beast.def}` : '已倒下'}${p.beast.full ? ' · 完全体' : ''}</div>` : '';
    const mimic = p.mimicChar ? `<div class="mimic-row">🎭 模仿中：${esc(p.mimicChar.name)}</div>` : '';
    // 房主可以移出其他人：等待阶段释放座位，对局中直接出局（教学局不显示移出）
    const canKick = !st.tutorial && !!st.you?.isHost && !p.isYou && st.phase !== 'ended' && p.alive && !isTarget;
    const hpPct = `${Math.max(0, Math.min(100, p.hp / Math.max(1, p.maxHp) * 100))}%`;
    const hpCls = hpClass(p);

    const headHtml = `
    <span class="p-seat">P${p.seat}</span>
    <span class="p-name" title="${esc(p.name)}">${p.isBot ? '🤖 ' : ''}${esc(p.name)}</span>
    ${p.isBot ? `<span class="p-you-tag p-bot-tag">${st.tutorial ? '教学' : `人机 · ${LEVEL_LABEL[st.botLevel] ?? '普通'}`}</span>` : ''}
    ${p.isYou ? '<span class="p-you-tag">你</span>' : ''}
    ${p.isHost && !st.tutorial ? '<span class="p-host">房主</span>' : ''}
    ${isMyPvpTarget ? '<span class="p-you-tag pvp-target-tag">🎯 目标</span>' : ''}
    ${isMyAllyTarget ? '<span class="p-you-tag ally-target-tag">✚ 支援</span>' : ''}
    ${isTarget ? '<span class="pick-badge">🎯 选择</span>' : (p.isPicking ? '<span class="p-you-tag">选角色</span>' : (p.isCurrent ? '<span class="p-you-tag">行动中</span>' : ''))}
    <span class="p-char">${esc(p.charName ?? '未选')}</span>
    ${canPvpTarget && !isMyPvpTarget ? `<button type="button" class="target-lock-btn" data-act="focus-pvp" data-seat="${p.seat}" title="切换攻击目标为 ${esc(p.name)}">🎯</button>` : ''}
    ${canAllyTarget ? `<button type="button" class="info-btn" data-act="inspect-player" data-seat="${p.seat}" title="查看玩家详情" aria-label="查看玩家详情">ℹ</button>` : ''}
    ${canKick ? `<button class="kick-btn" data-act="kick" data-seat="${p.seat}" title="把 ${esc(p.name)} 移出房间">✕</button>` : ''}`;
    const numsHtml = `
    <span><b>${p.hp}</b>/${p.maxHp}</span>
    <span title="格挡">🛡 <b>${p.shield}</b></span>
    <span title="攻击/防御">⚔ <b>${p.atkEff ?? p.atk}</b> / <b>${p.def}</b></span>
    <span title="手牌">🖐 <b>${p.handTotal}</b>/${META.handLimit}</span>`;
    const bodyHtml = `
  <div class="hand-chips">${handChips(p.hand)}</div>
  ${statuses ? `<div class="status-row">${statuses}</div>` : ''}
  ${beast}${mimic}
  ${st.mode === 'pve' ? `<div class="p-stats" title="本局贡献：伤害 / 承伤 / 格挡 / 治疗">
    <span>⚔ ${p.stats?.dealt ?? 0}</span><span>🩸 ${p.stats?.taken ?? 0}</span><span>🛡 ${p.stats?.blocked ?? 0}</span><span>✚ ${p.stats?.healed ?? 0}</span></div>` : ''}
  ${p.alive ? '' : '<div class="dim" style="margin-top:4px">已出局</div>'}`;

    const act = isTarget ? 'target' : (canAllyTarget ? 'focus-ally' : 'inspect-player');
    const seatVal = isTarget ? tSeat : p.seat;
    const html = `
<article class="${cls}" data-unit-key="p-${p.seat}" data-act="${act}" data-seat="${seatVal}">
  <div class="p-head">${headHtml}</div>
  <div class="hpbar"><i class="${hpCls}" style="width:${hpPct}"></i></div>
  <div class="p-nums">${numsHtml}</div>
  <div class="p-body">${bodyHtml}</div>
</article>`;
    return {
        key: `p-${p.seat}`, cls, act, attrName: 'seat', attrVal: seatVal, title: '',
        hpPct, hpCls, headHtml, numsHtml, bodyHtml, html,
    };
}

/** PvE 敌人意图：单独一行，放在玩家/怪物面板最上面 */
function intentHTML(st) {
    if (st.mode !== 'pve') return '';
    const foes = (st.foes ?? []).filter((f) => f.alive && f.intent);
    if (!foes.length) return '';
    return `
<div class="intent-row">
  <span class="intent-title">👁 敌人意图</span>
  ${foes.map((f) => `
    <span class="${['intent-item', f.isBoss ? 'boss' : '', f.intent.charging ? 'charging' : '', f.intent.broken ? 'broken' : ''].filter(Boolean).join(' ')}">
      <b>${esc(f.name)}</b>
      <span class="intent-move">${esc(f.intent.stunned ? '晕眩 · 跳过下回合' : (f.intent.name ?? '—'))}</span>
      ${!f.intent.stunned && f.intent.desc ? `<i>${esc(f.intent.desc)}</i>` : ''}
      ${f.intent.extra ? '<em class="intent-extra">⚡ 追加行动</em>' : ''}
    </span>`).join('')}
</div>`;
}

/** 互动新手教学引导条（放在玩家区与舞台之间，实时随状态推进） */
function tutorialHTML(st) {
    const t = st?.tutorial;
    if (!t) return '';
    return `
<div class="tut-banner ${t.done ? 'done' : ''}">
  <div class="tut-head">
    <span class="tut-step">🎓 ${t.mode === 'pve' ? 'PvE' : 'PvP'} 教学 ${t.step}/${t.total}</span>
    <b class="tut-title">${esc(t.title)}</b>
    <button type="button" class="btn ghost xs tut-exit" data-act="tutorial-exit">退出教学</button>
  </div>
  <p class="tut-body">${esc(t.body)}</p>
  <div class="tut-action">${esc(t.action)}</div>
</div>`;
}

/** PvE 怪物卡 */
function foeSpec(f, st) {
    const aliveFoes = (st.foes ?? []).filter((x) => x.alive);
    const multiFoe = aliveFoes.length > 1;
    const tSeat = targetSeatForFoe(f, st);
    const isTarget = tSeat != null;
    const tutHl = st.tutorial?.highlight === `foe-${f.i}`;
    const cls = [
        'player', 'foe', 'clickable',
        f.alive ? '' : 'dead',
        f.isBoss ? 'boss' : '',
        f.alive && st.pve?.target === f.i ? 'focused' : '',
        isTarget ? 'pick-target' : '',
        tutHl ? 'tut-hl' : '',
    ].filter(Boolean).join(' ');
    const statuses = (f.statuses ?? []).map(statusChipHTML).join('');
    const act = isTarget ? 'target' : (multiFoe && f.alive ? 'focus-foe' : 'inspect-foe');
    const attrName = isTarget ? 'seat' : 'i';
    const attrVal = isTarget ? tSeat : f.i;
    const hpPct = `${Math.max(0, Math.min(100, f.hp / Math.max(1, f.maxHp) * 100))}%`;
    const hpCls = hpClass(f);

    const headHtml = `
    <span class="p-seat">${f.isBoss ? '👑' : '👹'}</span>
    <span class="p-name">${esc(f.name)}</span>
    ${f.isBoss ? '<span class="p-you-tag boss-tag">Boss</span>' : ''}
    ${isTarget ? '<span class="pick-badge">🎯 选择</span>' : (st.pve?.target === f.i && multiFoe ? '<span class="p-you-tag">集火</span>' : '')}
    <span class="p-char">${esc(f.title ?? '')}</span>
    ${isTarget ? '' : `<button type="button" class="info-btn" data-act="inspect-foe" data-i="${f.i}" title="查看怪物详情" aria-label="查看怪物详情">ℹ</button>`}`;
    const numsHtml = `
    <span><b>${f.hp}</b>/${f.maxHp}</span>
    <span title="格挡">🛡 <b>${f.shield}</b></span>
    <span title="攻击/防御">⚔ <b>${f.atk}</b> / <b>${f.def}</b></span>
    ${f.dmgReduce ? `<span title="受到的所有伤害减少">🪨 减伤 <b>${f.dmgReduce}</b></span>` : ''}`;
    const bodyHtml = `
  ${statuses ? `<div class="status-row">${statuses}</div>` : ''}
  ${f.alive ? '' : '<div class="dim" style="margin-top:4px">已被击败</div>'}`;

    const html = `
<article class="${cls}" data-unit-key="f-${f.i}" data-act="${act}" data-${attrName}="${attrVal}" title="${esc(f.desc || '')}">
  <div class="p-head">${headHtml}</div>
  <div class="hpbar"><i class="${hpCls}" style="width:${hpPct}"></i></div>
  <div class="p-nums">${numsHtml}</div>
  <div class="p-body">${bodyHtml}</div>
</article>`;
    return {
        key: `f-${f.i}`, cls, act, attrName, attrVal, title: f.desc || '',
        hpPct, hpCls, headHtml, numsHtml, bodyHtml, html,
    };
}

/* ---------------- 舞台 ---------------- */
function stageHTML(st, opts) {
    switch (st.phase) {
        case 'waiting': return lobbyHTML(st);
        case 'char': return charpickHTML(st);
        case 'major': return majorHTML(st, opts);
        case 'choice': return wheelHTML(st);
        case 'minor': return minorHTML(st);
        case 'awaken': return awakenHTML(st);
        case 'target': return targetHTML(st);
        case 'suit': return suitHTML(st);
        case 'discard': return discardHTML(st);
        case 'ended': return endHTML(st);
        default: return `<div class="panel lobby"><h2>同步中…</h2><p class="muted">${esc(st.phase)}</p></div>`;
    }
}

function lobbyHTML(st) {
    const you = youOf(st);
    const link = shareLink(st.code);
    const slots = Array.from({ length: META.maxPlayers }, (_, i) => st.players[i] ?? null);
    const pve = st.mode === 'pve';
    const need = pve ? 1 : 2;
    const hasBot = st.players.some((p) => p.isBot);
    const canBot = st.players.length < META.maxPlayers && (pve || !hasBot);
    const map = st.map;
    return `
<div class="panel lobby">
  <h2>${pve ? `🗺️ PvE · ${esc(map?.name ?? '港口')}` : '等待开局'}</h2>
  ${pve ? `<p class="muted">${esc(map?.desc ?? '')}</p>
  <div class="lobby-stages">
    ${(map?.stages ?? []).map((sg, i) => `<span class="pve-stage ${sg.boss ? 'boss' : ''}">${i + 1}. ${esc(sg.name)}${sg.boss ? ' · Boss' : ''}</span>`).join('')}
  </div>` : ''}
  <div class="code-big">${esc(st.code)}</div>
  <p class="muted">把房间码或链接发给朋友 · ${pve ? '1~4 人合作（可以加人机）' : `2 人即可开，最多 ${META.maxPlayers} 人`} · 开局随机决定先后手</p>
  <div class="share-link" id="share-link">${esc(link)}</div>
  <div class="stage-actions">
    <button class="btn" data-act="copy-link">🔗 复制链接</button>
    <button class="btn" data-act="copy-code">📋 复制房间码</button>
    ${you?.isHost && canBot
        ? `<button class="btn ghost" data-act="add-bot">🤖 添加人机${pve && hasBot ? '（再来一个）' : ''}</button>${levelPickHTML()}` : ''}
  </div>
  ${META.tunnel ? `<p class="dim">链接用的是公网地址（隧道开着才有效）</p>` : ''}
  <div class="seat-row">
    ${slots.map((p) => p
        ? `<span class="seat-chip">${p.isBot ? '🤖 ' : ''}${esc(p.name)}${p.isYou ? ' · 你' : ''}${p.isHost ? ' · 房主' : ''}</span>`
        : '<span class="seat-chip empty">空位</span>').join('')}
  </div>
  ${st.players.length >= need
            ? `<button class="btn primary big" data-act="start" ${you ? '' : 'disabled'}>🚀 开始游戏</button>`
            : `<p class="muted">至少需要 ${need} 人才能开始${pve ? '（可以加人机）' : ''}</p>`}
</div>`;
}

function charpickHTML(st) {
    const you = youOf(st);
    const cs = st.charStage;
    const mine = you?.charId ?? null;
    const myTurn = !!cs?.isMyPick;
    const previewId = mine || S.ui.previewChar || META.selectable[0];
    const preview = charOf(previewId);
    const order = (cs?.order ?? []).map((o) => `
    <span class="o ${o.picked ? 'picked' : ''} ${o.seat === cs.waitingSeat ? 'waiting' : ''}">
      ${o.order}. ${esc(o.name)}${o.picked ? ` ✓${o.charName ? ` ${esc(o.charName)}` : ''}` : ''}
    </span>`).join('');

    return `
<div class="charpick">
  <h2>选择角色</h2>
  <p class="muted" style="text-align:center">
    ${myTurn ? '👉 轮到你了：点角色预览技能，确认后锁定' : `现在轮到 ${esc(cs?.waitingName ?? '—')} · 等待期间可点角色查看技能`}
  </p>
  <p class="dim" style="text-align:center;margin:-4px 0 8px">后手先选，越靠后越先选</p>
  <div class="char-order">${order}</div>
  ${mine ? `<p style="text-align:center;color:var(--heal);margin:0 0 10px">你已锁定：${esc(charOf(mine)?.name ?? mine)}，等待其他人…</p>` : ''}
  ${preview ? `
  <div class="panel char-preview">
    <div class="cp-head">
      <div class="cp-title">
        <b>${esc(preview.name)}</b>${preview.demo ? ' <span class="cb-demo">demo</span>' : ''}
        <span class="cp-stats">⚔ 攻 ${preview.atk} · 🛡 防 ${preview.def} · ♥ 血 ${preview.hp}${preview.skill ? ` · ✨ 主动技 CD${preview.skill.cd || '—'}` : ' · 被动型'}</span>
      </div>
      ${!mine ? `<button class="btn primary cp-confirm" data-act="char" data-char="${preview.id}" ${myTurn ? '' : 'disabled'}>${myTurn ? `🔒 确认选择「${esc(preview.name)}」` : '等待轮到你…'}</button>` : '<span class="cp-locked">✓ 已锁定</span>'}
    </div>
    <p class="cp-desc">${esc(preview.desc)}</p>
  </div>` : ''}
  <div class="char-grid">
    ${META.selectable.map((id) => {
        const c = charOf(id);
        const selected = previewId === id;
        return `<button class="char-btn ${selected ? 'selected' : ''} ${mine === id ? 'locked-mine' : ''}" data-act="char-preview" data-char="${id}">
          <div class="cb-name">${esc(c.name)}${mine === id ? ' ✓' : ''}${c.demo ? ' <span class="cb-demo">demo</span>' : ''}</div>
          <div class="cb-stat">攻 ${c.atk} · 防 ${c.def} · 血 ${c.hp}</div>
          ${c.skill ? `<div class="cb-mine">✨ 主动技 · CD${c.skill.cd || '—'}</div>` : '<div class="cb-passive">被动</div>'}
        </button>`;
    }).join('')}
  </div>
  <div class="stage-actions" style="margin-top:12px">
    <button class="btn ghost" data-act="chars">📖 全部角色图鉴</button>
  </div>
</div>`;
}

function majorHTML(st, opts) {
    const m = st.major;
    const you = youOf(st);
    const myTurn = !!(you && you.isCurrent);
    if (!m) return '<div class="panel lobby"><h2>抽牌中…</h2></div>';

    if (m.hidden) {
        const bh = m.blindHint;
        return `
<div class="major-wrap">
  <div class="major-card ${opts.justDrew ? 'flip-in' : ''}">
    <div class="major-art"><div class="veil">？</div></div>
    <div class="major-body">
      <h2 class="major-title">？？？</h2>
      <p class="major-sub">${bh ? '盲人的直觉' : '命运遮蔽'}</p>
      <div class="effect">诡谲的命运遮蔽了你的视线，你无法看清这张牌。</div>
      ${bh ? `<div class="effect">👁 盲人的直觉：这张牌隐约散发着 <b>${esc(bh)}</b> 的气息</div>`
            : '<div class="effect">但选择仍然有效：正位或逆位，全凭直觉。</div>'}
    </div>
  </div>
  ${majorActions(st, myTurn)}
</div>`;
    }

    return `
<div class="major-wrap">
  <div class="major-card ${opts.justDrew ? 'flip-in' : ''}">
    <div class="major-art">
      <img src="/arcana/med/${encodeURIComponent(m.slug)}.webp" alt="${esc(m.name)}" loading="eager" decoding="async">
    </div>
    <div class="major-body">
      <h2 class="major-title">${esc(m.name)}${m.awakened ? ' <span class="awaken-badge">✨ 觉醒</span>' : ''}</h2>
      <p class="major-sub">大阿卡纳 · ${String(m.id).padStart(2, '0')}${m.awakened ? ' · 已觉醒' : ''}</p>
      <div class="effect up"><span class="tag">正位</span>${esc(m.upText)}</div>
      <div class="effect rev"><span class="tag">逆位</span>${esc(m.revText)}</div>
      ${you?.isYou && st.priv?.peekName ? `<div class="effect">🔮 你下一张会抽到：<b>${esc(st.priv.peekName)}</b></div>` : ''}
      ${st.pve?.teamPeek?.length ? `<div class="effect">🔮 团队下一轮：${esc(st.pve.teamPeek.join('　'))}</div>` : ''}
    </div>
  </div>
  ${majorActions(st, myTurn)}
</div>`;
}

function majorActions(st, myTurn) {
    const sk = skillInfo(st);
    const dis = myTurn ? '' : 'disabled';
    const hl = myTurn ? st.tutorial?.highlight : null;
    return `
<div class="stage-actions">
  <button class="btn primary big ${hl === 'side-up' ? 'tut-hl' : ''}" data-act="side" data-side="up" ${dis}>▶ 正位</button>
  <button class="btn primary big ${hl === 'side-rev' ? 'tut-hl' : ''}" data-act="side" data-side="rev" ${dis}>◀ 逆位</button>
  ${sk && sk.phaseOk
            ? `<button class="btn big ${hl === 'skill' ? 'tut-hl' : ''}" data-act="skill" ${myTurn && sk.ready ? '' : 'disabled'}>${esc(sk.label)}</button>` : ''}
</div>
${myTurn ? '<p class="dim" style="text-align:center">选一个方向触发这张大牌</p>'
            : `<p class="dim" style="text-align:center">等待 ${esc(st.currentName)} 选择…</p>`}`;
}

function wheelHTML(st) {
    const w = st.wheel;
    if (!w) return '<div class="panel lobby"><h2>命运之轮</h2><p class="muted">翻牌中…</p></div>';
    const sideName = w.side === 'up' ? '正位' : '逆位';
    const remain = Math.max(1, (w.times || 2) - (w.picks ?? 0));
    const cards = w.cards.map((c) => (c.hidden
        ? `<div class="wheel-card blind">
            <div class="wheel-back">？</div>
            <div class="wc-name">${c.n}</div>
            ${c.hint ? `<div class="wc-hint">${esc(c.hint)}</div>` : ''}
            <button class="btn ${w.isMine ? 'primary' : ''}" data-act="pick" data-n="${c.n}" ${w.isMine ? '' : 'disabled'}>选 ${c.n}</button>
          </div>`
        : `<div class="wheel-card">
            <img src="/arcana/thumb/${encodeURIComponent(c.slug)}.webp" alt="${esc(c.name)}" loading="lazy" decoding="async">
            <div class="wc-name">${c.n}. ${esc(c.name)}${c.awakened ? ' ✨' : ''}</div>
            <div class="wc-text">${esc(w.side === 'up' ? c.upText : c.revText)}</div>
            <button class="btn ${w.isMine ? 'primary' : ''}" data-act="pick" data-n="${c.n}" ${w.isMine ? '' : 'disabled'}>选这张</button>
          </div>`)).join('');

    return `
<div class="wheel">
  <h2>${w.times ? '🎡✨ 觉醒·命运之轮' : '🎡 命运之轮'}</h2>
  <p class="muted">触发${sideName}效果，选一张 · ${w.isMine ? '这是你的选择' : '等待对方选择…'}${w.times ? ` · 选中者效果触发 ${w.times} 次` : ''}</p>
  ${w.blind ? `<p class="dim">${w.isMine
            ? `🕶 迷雾遮蔽：你看不到翻出的牌，还要选 ${remain} 次`
            : `🕶 盲人在迷雾中选牌，他还要选 ${remain} 次`}</p>` : ''}
  <div class="wheel-grid ${w.cards.length > 3 ? 'many' : ''}">${cards}</div>
</div>`;
}

/* ---------------- PvE：觉醒 / 选目标 / 视为 / 弃牌 ---------------- */

function awakenHTML(st) {
    const a = st.awaken;
    if (!a) return '<div class="panel lobby"><h2>觉醒</h2></div>';
    // 每张牌下面直接显示谁选了它
    const voters = {};
    for (const p of a.picked) {
        if (p.cardId == null) continue;
        (voters[p.cardId] ??= []).push(p.seat === st.you?.seat ? `${p.name}（你）` : p.name);
    }
    const maxVotes = Math.max(0, ...Object.values(voters).map((x) => x.length));
    const tutAwk = st.tutorial?.highlight === 'awaken' && a.isMine;
    const opts = a.options.map((o) => {
        const mine = a.myPick?.cardId === o.id;
        const names = voters[o.id] ?? [];
        return `<button class="awaken-card ${mine ? 'on' : ''} ${names.length && names.length === maxVotes ? 'leading' : ''} ${tutAwk ? 'tut-hl' : ''}"
      data-act="awaken" data-id="${o.id}" ${a.isMine ? '' : 'disabled'}>
      <span class="ac-name">${esc(o.name)}${names.length ? `<span class="ac-count">${names.length} 票</span>` : ''}</span>
      <span class="ac-line up"><b>正位</b>${esc(o.upText)}</span>
      <span class="ac-line rev"><b>逆位</b>${esc(o.revText)}</span>
      ${names.length ? `<span class="ac-votes">👥 ${names.map(esc).join('、')}</span>` : '<span class="ac-votes dim">还没有人选</span>'}
      ${mine ? '<span class="ac-mine">✓ 你的选择</span>' : ''}
    </button>`;
    }).join('');
    return `
<div class="awaken">
  <h2>🏅 战斗胜利 · 选择一张塔罗牌觉醒</h2>
  <p class="muted">所有人各选一张，票数最多的生效；平票随机。觉醒后抽到这张牌就是觉醒牌。</p>
  <div class="awaken-summary">
    ${a.picked.length ? a.picked.map((p) => `<span class="picked-chip">${esc(p.name)} → <b>${esc(p.cardName)}</b></span>`).join('') : '<span class="dim">还没有人选，先选一张吧</span>'}
  </div>
  <div class="awaken-grid">${opts}</div>
  <div class="awaken-status">
    ${a.waiting.length ? `<span class="waiting">等待：${a.waiting.map((p) => esc(p.name)).join('、')}</span>` : '<span class="ready">所有人都选好了…</span>'}
  </div>
</div>`;
}

function targetHTML(st) {
    const pick = st.pick;
    if (!pick) return '<div class="panel lobby"><h2>选择目标</h2></div>';
    const purge = pick.kind === 'purge';
    const give = pick.as ?? pick.cardId;
    const effect = purge
        ? (pick.purgeKind === 'buff' ? '清除这名敌人的所有增益' : '清除这名玩家的所有负面效果')
        : give === 'wand' ? '给目标 3 点格挡' : give === 'cup' ? '给目标回复 2 点生命' : '指定使用对象';
    const aliveFoes = (st.foes ?? []).filter((f) => f.alive);
    const opts = (pick.options ?? []).map((o) => {
        const unit = o.foe ? aliveFoes[o.seat - 1] : st.players?.find((p) => p.seat === o.seat);
        const shield = unit?.shield ?? 0;
        const stCount = unit?.statuses?.length ?? 0;
        return `
    <button class="target-btn" data-act="target" data-seat="${o.seat}" ${pick.isMine ? '' : 'disabled'}>
      <span class="tb-name">${o.foe ? `👹 ${esc(o.name)}` : (o.seat === st.you?.seat ? `${esc(o.name)}（你）` : esc(o.name))}</span>
      <span class="tb-stat">♥ ${o.hp}/${o.maxHp}${shield ? ` · 🛡 ${shield}` : ''}${stCount ? ` · 状态×${stCount}` : ''}</span>
    </button>`;
    }).join('');
    const title = purge ? (pick.side === 'enemy' ? '🎯 选择要净化的敌人' : '🎯 选择要净化的玩家') : '🎯 选一个目标';
    return `
<div class="target-pick panel">
  <h2>${title}</h2>
  <p class="muted">${purge ? '太阳' : esc(pick.cardName ?? '')}${!purge && pick.asName ? `（视为${esc(pick.asName)}）` : ''}${!purge && pick.count > 1 ? ` ×${pick.count}` : ''} · ${esc(effect)}</p>
  ${pick.isMine ? `<p class="dim">👉 可直接点击上方高亮卡片，或点下方快捷选择</p>
  <div class="target-grid">${opts}</div>
  <div class="stage-actions"><button class="btn ghost" data-act="target-cancel">✖ 取消</button></div>`
            : '<p class="dim">等待对方选择目标…</p>'}
</div>`;
}

function suitHTML(st) {
    const pick = st.pick;
    if (!pick) return '<div class="panel lobby"><h2>选择花色</h2></div>';
    const suits = ['sword', 'cup', 'coin', 'wand'];
    return `
<div class="target-pick">
  <h2>🎩 魔术师 · 逆位</h2>
  <p class="muted">「${esc(pick.cardName ?? '')}」本回合可以当成任意小牌使用，选一种：</p>
  ${pick.isMine ? `<div class="suit-grid">
    ${suits.map((s) => `<button class="suit-btn" data-act="suit" data-suit="${s}">
      <span class="s-icon">${ICON[s]}</span><span class="s-name">${esc(card(s).name)}</span>
      <span class="s-text">${esc(card(s).text)}</span>
    </button>`).join('')}
  </div>
  <div class="stage-actions"><button class="btn ghost" data-act="suit-cancel">✖ 取消出牌</button></div>`
            : '<p class="dim">等待对方选择…</p>'}
</div>`;
}

/** 计算当前弃牌阶段每张牌可用的最大张数（兼容服务端已预选的牌） */
function discardAvailMap(st) {
    const you = youOf(st);
    const serverSel = st.pick?.selected ?? {};
    const avail = {};
    for (const [id, n] of Object.entries(you?.hand ?? {})) {
        if (n > 0) avail[id] = (avail[id] ?? 0) + n;
    }
    for (const [id, n] of Object.entries(serverSel)) {
        if (n > 0) avail[id] = (avail[id] ?? 0) + n;
    }
    return avail;
}

function discardHTML(st) {
    const pick = st.pick;
    if (!pick) return '<div class="panel lobby"><h2>弃牌</h2></div>';
    const cfg = pick.cfg ?? {};
    const corrupt = pick.kind === 'corrupt';
    const convert = pick.kind === 'convert';
    const maxPick = convert ? (cfg.max ?? 6) : null;
    const toName = convert ? card(cfg.to ?? 'hope').name : '';
    const avail = discardAvailMap(st);
    const sel = corrupt ? {} : (S.ui.localDiscard ?? {});
    const entries = Object.entries(avail).filter(([, n]) => n > 0);
    const totalAvail = entries.reduce((sum, [, n]) => sum + n, 0);
    const selCount = entries.reduce((sum, [id, n]) => sum + Math.min(n, sel[id] ?? 0), 0);
    const capLimit = maxPick != null ? Math.min(maxPick, totalAvail) : totalAvail;

    const feelCount = pick.feelCount ?? 1;
    const effect = corrupt ? `点一张手牌，把它变成「绝望」，并获得 ${feelCount} 张「感受绝望」`
        : convert ? `选择至多 ${maxPick} 张手牌转化为「${toName}」（可留着不想转的牌）`
            : cfg.atkPer ? `每丢 1 张，本回合攻击力 +${cfg.atkPer}`
                : `每丢 1 张获得 ${cfg.shieldPer ?? 0} 点格挡${cfg.emptySlotDmg ? `；最后每个手牌空位造成 ${cfg.emptySlotDmg} 点奇迹伤害` : ''}`;

    let previewText = '';
    if (convert) {
        previewText = `预计结果：将 ${selCount} 张手牌转化为「${toName}」`;
    } else if (!corrupt) {
        if (cfg.atkPer) {
            previewText = `预计效果：本回合攻击力 +${selCount * cfg.atkPer}`;
        } else {
            const shieldGain = selCount * (cfg.shieldPer ?? 0);
            const emptySlots = Math.max(0, META.handLimit - (totalAvail - selCount));
            previewText = `预计效果：+${shieldGain} 格挡${cfg.emptySlotDmg ? ` · 空位奇迹伤 ${emptySlots * cfg.emptySlotDmg}` : ''}`;
        }
    }

    const tiles = entries.map(([id, n]) => {
        const picked = Math.min(n, sel[id] ?? 0);
        return `
    <div class="sel-tile-wrap">
      <button class="sel-tile ${picked ? 'on' : ''}" data-act="sel-card" data-card="${id}" ${pick.isMine ? '' : 'disabled'}>
        <span class="t-icon">${ICON[id] ?? '•'}</span>
        <span class="t-name">${esc(card(id).name)}</span>
        <span class="t-count">${corrupt ? `×${n}` : `共 ${n} 张${picked ? ` · 已选 ${picked}` : ''}`}</span>
      </button>
      ${!corrupt && pick.isMine && picked > 0 ? `<button class="sel-dec" data-act="sel-dec" data-card="${id}" title="减少 1 张" aria-label="减少 1 张">−</button>` : ''}
    </div>`;
    }).join('');

    return `
<div class="discard-pick">
  <h2>${corrupt ? '🖤 选择一张手牌变成「绝望」' : convert ? `✨ 选择至多 ${maxPick} 张手牌转化为「${esc(toName)}」` : '🗂 选择要丢弃的手牌'}</h2>
  <p class="muted">${esc(effect)}${corrupt ? '' : ` · 已选 <b>${selCount}</b>/${capLimit} 张`}</p>
  ${previewText ? `<div class="discard-preview">${esc(previewText)}</div>` : ''}
  ${pick.isMine ? `
  <div class="sel-grid">${tiles || '<span class="dim">手牌空了</span>'}</div>
  ${corrupt ? '<div class="stage-actions"><button class="btn ghost" data-act="sel-cancel">✖ 取消</button></div>' : `
  <div class="stage-actions">
    <button class="btn ghost" data-act="sel-undo" ${selCount ? '' : 'disabled'}>↩ 清空</button>
    <button class="btn ghost" data-act="sel-all" ${capLimit > 0 && selCount < capLimit ? '' : 'disabled'}>⚡ ${convert && totalAvail > maxPick ? `选满 ${maxPick} 张` : '全选'}</button>
    <button class="btn primary" data-act="sel-done">✅ ${convert ? '确认转化' : '确认丢弃'}${selCount ? `（${selCount}）` : ''}</button>
  </div>`}` : '<p class="dim">等待对方选择…</p>'}
</div>`;
}

function minorHTML(st) {
    const you = youOf(st);
    const myTurn = !!(you && you.isCurrent);
    const info = st.turnInfo ?? { played: 0, limit: 0 };
    const pve = st.mode === 'pve';
    const multiPvp = !pve && (st.players ?? []).filter((x) => x.alive).length > 2;
    return `
<div class="play-wrap">
  ${majorReminder(st)}
  <div class="minor-hint">
    <div class="muted">出牌阶段</div>
    <div class="big-num">${info.played}<small> / ${info.limit}</small></div>
    <p class="muted">点下方手牌打出 · 出牌数用尽会自动攻击${pve ? '敌人' : ''}</p>
    ${pve ? '<p class="dim">🏺 圣杯 / 🪄 权杖 默认给自己，点玩家卡切换支援目标；点怪物卡切换集火目标；点 ℹ 看详情</p>' : ''}
    ${multiPvp ? '<p class="dim">🎯 3~4 人混战：点其他玩家卡片上的 🎯 可切换攻击目标（默认顺时针）</p>' : ''}
    ${myTurn ? '' : `<p class="dim">等待 ${esc(st.currentName)} 行动…</p>`}
  </div>
</div>`;
}

/** 出牌阶段顶部的「本回合大牌」提醒 */
function majorReminder(st) {
    const m = st.major;
    if (!m) return '';
    if (m.hidden) return '';
    const sideName = m.side === 'up' ? '正位' : m.side === 'rev' ? '逆位'
        : m.side === 'both' ? '正逆双位' : '已炼成';
    const text = m.side === 'both' ? `${m.upText}；${m.revText}`
        : m.side === 'rev' ? m.revText
            : m.side === 'up' ? m.upText : '';
    return `
<div class="play-major">
  <img src="/arcana/thumb/${encodeURIComponent(m.slug)}.webp" alt="${esc(m.name)}" loading="lazy" decoding="async">
  <div>
    <div class="pm-name">${esc(m.name)}${m.awakened ? ' ✨觉醒' : ''} · ${sideName}</div>
    <div class="pm-text">${esc(text)}</div>
    ${st.pve?.teamPeek?.length ? `<div class="pm-text">🔮 团队下一轮：${esc(st.pve.teamPeek.join('　'))}</div>` : ''}
  </div>
</div>`;
}

function endHTML(st) {
    const you = youOf(st);
    if (st.mode === 'pve') {
        const pve = st.pve ?? {};
        const rows = pve.ranking ?? [];
        const stage = Math.min((pve.stageIndex ?? 0) + 1, pve.stageTotal ?? 3);
        return `
<div class="end-card pve-end">
  <div class="crown">${pve.won ? '🏆' : '💀'}</div>
  <h2>${pve.won ? '通关！' : '全员倒下'}</h2>
  <p class="muted">${esc(pve.mapName ?? '港口')} · 打到第 ${stage}/${pve.stageTotal ?? 3} 战${pve.won && you ? ' · 你们活着走了出来' : ''}</p>
  <div class="rank-table">
    <div class="rank-head"><span>#</span><span>玩家</span><span>伤害</span><span>承伤</span><span>格挡</span><span>治疗</span><span>综合</span></div>
    ${rows.length ? rows.map((r, i) => `
      <div class="rank-row ${r.name === you?.name ? 'me' : ''}">
        <span class="rk">${i + 1}</span>
        <span class="rn">${esc(r.name)}${r.alive ? '' : ' ✖'}</span>
        <span>${r.dealt}</span><span>${r.taken}</span><span>${r.blocked ?? 0}</span><span>${r.healed}</span>
        <span class="rs">${r.score}</span>
      </div>`).join('') : '<p class="dim">没有统计数据</p>'}
  </div>
  <p class="dim">综合分 = 伤害 + 承伤×0.8 + 格挡×0.8 + 治疗×1.2</p>
  <div class="stage-actions">
    ${st.tutorial ? `
      <button class="btn primary big" data-act="tutorial-${st.tutorial.mode === 'pve' ? 'pvp' : 'pve'}">🎓 体验 ${st.tutorial.mode === 'pve' ? 'PvP' : 'PvE'} 教学</button>
      <button class="btn" data-act="tutorial-${st.tutorial.mode}">🔄 再练一次</button>
      <button class="btn ghost" data-act="tutorial-exit">🏠 返回首页</button>
    ` : `
      <button class="btn primary big" data-act="restart" ${you ? '' : 'disabled'}>🔄 再来一局</button>
      <button class="btn ghost" data-act="leave">🚪 离开</button>
    `}
  </div>
</div>`;
    }
    const alive = st.players.filter((p) => p.alive);
    const win = st.winner ?? alive[0]?.name ?? null;
    return `
<div class="end-card">
  <div class="crown">🏆</div>
  <h2>${win ? `${esc(win)} 获胜` : '无人存活'}</h2>
  <p class="muted">第 ${st.round} 回合结束${you && you.name === win ? ' · 你笑到了最后' : ''}</p>
  <div class="stage-actions">
    ${st.tutorial ? `
      <button class="btn primary big" data-act="tutorial-${st.tutorial.mode === 'pve' ? 'pvp' : 'pve'}">🎓 体验 ${st.tutorial.mode === 'pve' ? 'PvP' : 'PvE'} 教学</button>
      <button class="btn" data-act="tutorial-${st.tutorial.mode}">🔄 再练一次</button>
      <button class="btn ghost" data-act="tutorial-exit">🏠 返回首页</button>
    ` : `
      <button class="btn primary big" data-act="restart" ${you ? '' : 'disabled'}>🔄 再来一局</button>
      <button class="btn ghost" data-act="leave">🚪 离开</button>
    `}
  </div>
  ${st.tutorial ? '' : '<p class="dim">同一批人、同一个房间码，直接开新局</p>'}
</div>`;
}

/* ---------------- 手牌区 ---------------- */
function handbarHTML(st, collapsed = false) {
    const you = youOf(st);
    if (!you) {
        return `<div class="handbar"><div class="spectator-note">👀 观战中 · 玩家结束前不能操作</div></div>`;
    }
    const info = st.turnInfo;
    const myTurn = you.isCurrent && st.phase === 'minor';
    const limit = info?.limit ?? 0;
    const played = info?.played ?? 0;
    const entries = Object.entries(you.hand).filter(([, n]) => n > 0);
    const tiles = entries.length
        ? entries.map(([id, n]) => tileHTML(id, n, st, myTurn)).join('')
        : '<div class="empty-hand">手牌空了 · 结束出牌吧</div>';

    const limitCls = info ? (played >= limit ? 'full' : 'live') : '';
    const tutHl = myTurn ? st.tutorial?.highlight : null;
    // 大牌阶段的技能按钮已经在舞台「正/逆位」旁显示，底部只在出牌阶段显示，避免重复
    const sk = st.phase === 'minor' ? skillInfo(st) : null;
    const skillBtn = sk ? `<button class="btn ${tutHl === 'skill' && sk.ready ? 'tut-hl' : ''}" data-act="skill" ${sk.ready ? '' : 'disabled'}>${esc(sk.label)}</button>` : '';
    const hasDeal = !!(st.priv?.market || (st.priv?.devilDeals ?? 0) > 0);
    const dealBtn = hasDeal
        ? `<button class="btn" data-act="deal-open">😈 恶魔交易${st.priv?.devilDeals ? ` ×${st.priv.devilDeals}` : ''}</button>` : '';
    const doneBtn = st.phase === 'minor'
        ? `<button class="btn primary ${tutHl === 'done' ? 'tut-hl' : ''}" data-act="done" ${myTurn ? '' : 'disabled'}>✅ 结束出牌</button>` : '';
    const hasActions = !!(skillBtn || dealBtn || doneBtn);
    const aliveAllies = (st.players ?? []).filter((x) => x.alive);
    const allyTgt = st.mode === 'pve' && aliveAllies.length > 1 && you.alive
        ? (aliveAllies.find((x) => x.seat === (you.allySeat ?? you.seat)) ?? you)
        : null;
    const allyBar = allyTgt ? `
  <div class="ally-bar ${allyTgt.isYou ? '' : 'other'}">
    <span>✚ 圣杯 / 权杖目标：<b>${allyTgt.isYou ? '自己' : `P${allyTgt.seat} ${esc(allyTgt.name)}`}</b></span>
    ${allyTgt.isYou ? '<span class="dim">点队友卡片可切换支援目标</span>' : `<button type="button" class="btn ghost xs" data-act="focus-ally" data-seat="${you.seat}">切回自己</button>`}
  </div>` : '';

    const pour = st.priv?.cupConvert
        ? `<div class="pour-row">🧪 圣杯 → 化合物
        ${Array.from({ length: Math.min(st.priv.cupConvert.max, 4) }, (_, i) => i + 1)
                .map((n) => `<button class="btn" data-act="pour" data-n="${n}">炼 ${n} 瓶</button>`).join('')}
      </div>` : '';

    const myVitals = `
  <div class="my-vitals only-narrow">
    <button type="button" class="mv-char" data-act="inspect-player" data-seat="${you.seat}">${esc(you.charName ?? you.name)} ℹ</button>
    <span class="mv-hp ${hpClass(you)}">♥ <b>${you.hp}</b>/${you.maxHp}</span>
    <span>🛡 <b>${you.shield}</b></span>
    <span>⚔ <b>${you.atkEff ?? you.atk}</b>/${you.def}</span>
    ${you.statuses.length ? `<span class="mv-statuses">${you.statuses.slice(0, 2).map(statusChipHTML).join('')}${you.statuses.length > 2 ? `<button type="button" class="status more" data-act="inspect-player" data-seat="${you.seat}">+${you.statuses.length - 2}</button>` : ''}</span>` : ''}
  </div>`;

    return `
<div class="handbar${collapsed ? ' collapsed' : ''}">
  ${myVitals}
  <div class="hand-head">
    <span class="hand-title">🖐 我的手牌 <b>${you.handTotal}</b>/${META.handLimit}</span>
    ${collapsed ? `<span class="hand-summary-chips">${handChips(you.hand)}</span>` : (you.charName ? `<button type="button" class="dim char-link" data-act="inspect-player" data-seat="${you.seat}">${esc(you.charName)}</button>` : '')}
    ${st.priv?.holy ? `<button class="holy-chip" data-act="holy">😇 天使 ${st.priv.holy.angel.filter((x) => x.done).length}/5 · 堕落 ${st.priv.holy.fallen.filter((x) => x.done).length}/5</button>` : ''}
    ${collapsed && hasDeal ? `<button class="holy-chip" data-act="deal-open">😈 交易${st.priv?.devilDeals ? ` ×${st.priv.devilDeals}` : ''}</button>` : ''}
    ${info && st.phase === 'minor' ? `<span class="limit ${limitCls}">出牌 ${played}/${limit}</span>` : ''}
    <button class="collapse-btn hand-toggle" data-act="toggle-hand" aria-expanded="${collapsed ? 'false' : 'true'}">${collapsed ? '展开 ▴' : '收起 ▾'}</button>
  </div>
  ${allyBar}
  <div class="hand">${tiles}</div>
  ${pour}
  ${hasActions ? `<div class="actions">
    ${skillBtn}
    ${dealBtn}
    <span class="spacer"></span>
    ${doneBtn}
  </div>` : ''}
</div>`;
}

function tileHTML(id, n, st, myTurn) {
    const c = card(id);
    const noCost = !!c.noPlayCost;
    const unplayable = !!c.unplayable;
    const info = st.turnInfo;
    const outOfPlays = info && info.played >= info.limit;
    const locked = unplayable || (outOfPlays && !noCost);
    const tutHl = myTurn && !locked && st.tutorial?.highlight === `tile-${id}`;
    const cls = ['tile', noCost ? 'free' : '', locked ? 'locked' : '', tutHl ? 'tut-hl' : ''].filter(Boolean).join(' ');
    return `<button class="${cls}" data-act="tile" data-card="${id}" ${myTurn ? '' : 'disabled'}
      title="${esc(c.name)}：${esc(cardText(id))}">
    <span class="t-icon">${ICON[id] ?? '•'}</span>
    <span class="t-name">${esc(c.name)}</span>
    <span class="t-count">×${n}</span>
    <span class="t-text">${esc(cardText(id))}</span>
  </button>`;
}

/** 当前角色的主动技能（模仿者用模仿来的那个） */
function skillInfo(st) {
    const you = youOf(st);
    if (!you) return null;
    let ch = charOf(you.charId);
    if (you.passive === 'mimic' && you.mimicChar) ch = charOf(you.mimicChar.id);
    const skill = ch?.skill;
    if (!skill) return null;
    const phase = st.phase;
    const cd = skill.type === 'bite' ? (st.priv?.beastSkillCd ?? 0) : (st.priv?.skillCd ?? 0);
    const label = {
        both: '📖 正逆双位',
        buy: `💰 交易${st.priv?.trade ? ` ${st.priv.trade.value}/3` : ''}`,
        divine: '✨ 神启',
        coin: '🪙 抛硬币',
        transmute: '⚗️ 炼成',
        breath: '🔥 恶魔吐息',
        bite: '🐺 撕咬',
        purify: '🧹 净化',
        doom: '😈 堕落之力',
        taunt: '🛡 嘲讽',
        mark: '🎯 猎物标记',
        reroll: '🎭 戏谑',
        warcry: '📣 战吼',
    }[skill.type] ?? '✨ 技能';
    const phaseOk = (skill.type === 'both' || skill.type === 'transmute')
        ? phase === 'major'
        : (skill.type === 'buy' || skill.type === 'breath' || skill.type === 'bite' || skill.type === 'doom')
            ? phase === 'minor'
            : phase === 'major' || phase === 'minor';
    const pveOnly = skill.type === 'warcry';
    const hasUsedMajors = skill.type !== 'divine' || (st.priv?.usedMajors?.length ?? 0) > 0;
    const notUsed = skill.type !== 'divine' || !st.priv?.usedOnce;
    const beastOk = skill.type !== 'bite' || (you.beast?.full && you.beast?.alive);
    const ready = !!you.isCurrent && phaseOk && notUsed && hasUsedMajors && beastOk && cd === 0 && (!pveOnly || st.mode === 'pve');
    const hint = cd > 0 ? `（冷却 ${cd}）` : (!hasUsedMajors && notUsed ? '（先用大牌）' : '');
    return { type: skill.type, ready, label: hint ? `${label} ${hint}` : label, cd, phaseOk };
}

/* ---------------- 战报 ---------------- */
function logClass(text) {
    if (/倒下|死亡|魂飞魄散|直接死亡|审判降临/.test(text)) return 'death';
    if (/伤害|攻击|开火|撕咬|闪避|免疫/.test(text)) return 'dmg';
    if (/回复|格挡/.test(text)) return 'heal';
    if (/回合|先手/.test(text)) return 'turn';
    if (/创建了房间|加入了房间|新的一局|认输|离开/.test(text)) return 'sys';
    if (/使用【|选中|抽到/.test(text)) return 'big';
    return '';
}

function renderLog(forceScroll = false) {
    const list = $('#log-list');
    if (list) {
        const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
        const firstSeq = S.log.length ? S.log[0].seq : 0;
        const lastSeq = S.log.length ? S.log[S.log.length - 1].seq : 0;
        const prev = S.renderedLog;
        const unchanged = list === prev.el && S.log.length === prev.len && firstSeq === prev.firstSeq && lastSeq === prev.lastSeq;
        if (!unchanged) {
            const canAppend = list === prev.el && prev.len > 0 && S.log.length > prev.len && firstSeq === prev.firstSeq
                && typeof list.appendChild === 'function' && typeof document.createElement === 'function';
            if (canAppend) {
                for (let i = prev.len; i < S.log.length; i++) {
                    const e = S.log[i];
                    const div = document.createElement('div');
                    div.className = `log-line ${logClass(e.text)}`;
                    div.textContent = e.text;
                    list.appendChild(div);
                }
            } else {
                list.innerHTML = S.log.length
                    ? S.log.map((e) => `<div class="log-line ${logClass(e.text)}">${esc(e.text)}</div>`).join('')
                    : '<div class="log-line sys">还没有战报…</div>';
            }
            S.renderedLog = { el: list, firstSeq, lastSeq, len: S.log.length };
            if (forceScroll || atBottom) list.scrollTop = list.scrollHeight;
        } else if (forceScroll) {
            list.scrollTop = list.scrollHeight;
        }
    }
    renderLogTicker();
}

/** 局部更新手机端顶部「最新战报播报条」与未读角标，不触发整页重绘 */
function renderLogTicker() {
    const ticker = $('#log-ticker');
    if (ticker) {
        const last = S.log.length ? S.log[S.log.length - 1] : null;
        const cls = last ? logClass(last.text) : 'sys';
        const text = last ? last.text : '战报会实时显示在这里…';
        const badge = S.unreadLog > 0
            ? `<span class="ticker-badge">+${Math.min(S.unreadLog, 99)}</span>`
            : '<span class="ticker-more">战报 ▸</span>';
        ticker.innerHTML = `<span class="ticker-icon">📜</span><span class="ticker-text ${cls}">${esc(text)}</span>${badge}`;
    }
    const logBtn = $('.top-actions .log-btn');
    if (logBtn) {
        let dot = logBtn.querySelector('.unread-dot');
        if (S.unreadLog > 0) {
            if (!dot) {
                dot = document.createElement('i');
                dot.className = 'unread-dot';
                logBtn.appendChild(dot);
            }
            dot.textContent = String(Math.min(S.unreadLog, 99));
        } else if (dot) {
            dot.remove();
        }
    }
}

/* ---------------- 弹窗 ---------------- */
/** 阅读/确认类弹窗：不随他人回合状态推送重绘，避免滚动条跳回顶部或闪屏 */
const STATIC_MODALS = new Set(['help', 'codex', 'chars', 'majors', 'leave', 'giveup', 'kick', 'menu']);

function closeModal() {
    S.ui.modal = null;
    S.ui.divineId = null;
    S.ui.lastModalHtml = '';
    syncModal();
}

function openModal(modal) {
    S.ui.modal = modal;
    S.ui.lastModalHtml = '';
    syncModal();
}

function syncModal({ fromRender = false } = {}) {
    const root = $('#modal-root');
    if (!root) return;
    const m = S.ui.modal;
    if (!m) {
        if (S.ui.lastModalHtml !== '' || root.innerHTML !== '') {
            root.innerHTML = '';
            S.ui.lastModalHtml = '';
        }
        return;
    }
    if (fromRender && STATIC_MODALS.has(m.type) && S.ui.lastModalHtml) return;

    const nextHtml = `<div class="modal-mask" data-act="modal-close"></div><div class="modal">${modalHTML(m)}</div>`;
    if (nextHtml === S.ui.lastModalHtml) return;

    const prevScroll = root.querySelector('.modal')?.scrollTop ?? 0;
    root.innerHTML = nextHtml;
    S.ui.lastModalHtml = nextHtml;
    const nextModal = root.querySelector('.modal');
    if (nextModal && prevScroll > 0) nextModal.scrollTop = prevScroll;
}

function syncPicker() {
    const root = $('#picker-root');
    if (!root) return;
    root.innerHTML = pickerHTML();
}

function modalHTML(m) {
    switch (m.type) {
        case 'help': return helpModal(m);
        case 'codex': return codexModal(m);
        case 'majors': return majorsModal(m);
        case 'chars': return charsModal();
        case 'holy': return holyModal();
        case 'trade': return tradeModal();
        case 'market': return marketModal();
        case 'divine': return divineModal();
        case 'leave': return leaveModal();
        case 'giveup': return giveupModal();
        case 'kick': return kickModal(m);
        case 'menu': return menuModal();
        case 'inspect-player': return inspectPlayerModal(m);
        case 'inspect-foe': return inspectFoeModal(m);
        default: return '';
    }
}

const closeBtn = '<button class="icon-btn close-x" data-act="modal-close" aria-label="关闭">✕</button>';

function helpModal(m) {
    if (m?.mode === 'pve' || S.state?.mode === 'pve') {
        const pve = S.state?.pve ?? {};
        return `
<h2>❓ PvE 玩法说明</h2>${closeBtn}
<div class="modal-list">
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">目标</div>
    <div class="mr-desc">2~4 人合作闯「${esc(pve.mapName ?? '港口')}」：先打两个小怪，再打 Boss。全员倒下就失败。</div>
  </div></div>
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">阶段</div>
    <div class="mr-desc">
      部分关卡会有双怪协同，怪物会在所有玩家行动完之后行动，下一招会显示在「敌人意图」那一行。<br>
      跨战斗只保留血量和角色进度（状态、星币累计、技能 CD 每战重置）；每打完一小关，所有人投票觉醒一张塔罗牌（票数最多者生效，平票随机）。<br>
      觉醒后，之后抽到那张塔罗牌就是「觉醒牌」；Boss 残血会进入强化阶段（如铁锚巨像追加行动、司时巨钟召唤与暴走加速）。
    </div>
  </div></div>
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">和 PvP 不同的规则</div>
    <div class="mr-desc">
      · 自动攻击打当前集火敌人；点怪物卡可切换集火目标，点卡片右上角 ℹ 查看详情<br>
      · 🏺 圣杯 / 🪄 权杖 默认给自己，点玩家卡切换「✚ 支援」目标（新回合自动重置回自己），支持一次连出多张<br>
      · 魔术师逆位：本回合所有小牌可以当任意小牌用（出牌时选）<br>
      · 魔术师逆 / 女祭司逆 / 皇后逆 / 恋人逆 / 战车正逆 / 塔正 / 星星逆 / 月亮正逆 / 太阳正逆 / 审判正 都改了效果（太阳正位选队友清负面、逆位选敌人清增益；星星逆位把一张手牌变成「绝望」并获得 1 张「感受绝望」）<br>
      · 每场战斗重置手牌；Boss 会塞「浸水的货单」（只占手牌位、无法打出、拆不掉），还会用「涤罪潮」移除各 1 层普通增益并回血（觉醒专属增益不会被清除）<br>
      · 圣女神启从本场战斗自己使用过的塔罗牌中选一张（含觉醒牌），Boss 战会补一次；小丑「戏谑」在 PvP/PvE 均可用；莽夫「战吼」、活尸自爆、驯兽师撕咬 6、炼金爆牌 3、行商手枪 12 等加强已生效<br>
      · 圣骑士主动技「嘲讽」（承伤且按存活队友数每名 -15% 减伤），刺客主动技「猎物标记」
    </div>
  </div></div>
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">结算</div>
    <div class="mr-desc">通关 / 失败后按综合分排名：伤害 + 承伤×0.8 + 格挡×0.8 + 治疗×1.2。</div>
  </div></div>
</div>`;
    }
    return `
<h2>❓ 玩法说明</h2>${closeBtn}
<div class="modal-list">
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">目标</div>
    <div class="mr-desc">2~4 人混战，最后活着的人获胜。</div>
  </div></div>
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">每回合流程</div>
    <div class="mr-desc">
      1. 回合开始：格挡减半 → 抽 2 张小牌 → 抽 1 张大牌并公开<br>
      2. 选「正位」或「逆位」触发大牌效果<br>
      3. 出牌阶段：打出手牌（基础 2 张）<br>
      4. 自动攻击：默认对下一位存活玩家（3~4 人混战可点对方卡片 🎯 切换攻击目标）造成 攻击力＋加伤－格挡－防御 的物理伤害<br>
      5. 轮到下一位（出牌数用尽会自动攻击）
    </div>
  </div></div>
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">小牌效果</div>
    <div class="mr-desc">
      🗡 宝剑：本次攻击伤害 +3（可叠加）<br>
      🏺 圣杯：回复 2 点生命<br>
      🪙 星币：即时奇迹伤害，每使用两张单张伤害 +2；连续每 2 个自己回合未打出则加成 -1（不低于 1 点）<br>
      🪄 权杖：获得 3 点格挡
    </div>
  </div></div>
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">伤害分两类</div>
    <div class="mr-desc">
      · 物理＝自动攻击：吃格挡、吃防御，可能被闪避<br>
      · 奇迹＝星币/大牌直伤：只吃格挡，<b>无视防御</b>
    </div>
  </div></div>
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">其他</div>
    <div class="mr-desc">
      格挡是池子，自己回合开始时减半；手牌上限 ${META.handLimit}，超出的牌丢弃并每张扣 1 血；
      选角色顺序是「后手先选」。
    </div>
  </div></div>
</div>`;
}

function codexModal(m) {
    if (m.focus) {
        const c = META.cards[m.focus];
        const s = META.statuses[m.focus];
        const isCard = !!c;
        const item = c ?? s;
        if (!item) {
            return `<h2>📖 词条</h2>${closeBtn}<p class="muted">未找到该词条</p>
<div class="stage-actions" style="margin-top:14px"><button class="btn" data-act="codex-back">⬅️ 返回词条</button></div>`;
        }
        return `
<h2>📖 词条</h2>${closeBtn}
<div class="codex-detail">
  <div class="cd-name">${esc(item.name)}${isCard ? '' : `（${item.kind === 'buff' ? '增益' : '负面'}）`}</div>
  <div class="cd-text">${esc(isCard ? cardText(m.focus) : item.text)}</div>
</div>
<div class="stage-actions" style="margin-top:14px">
  <button class="btn" data-act="codex-back">⬅️ 返回词条</button>
</div>`;
    }
    const tokens = Object.entries(META.cards).filter(([, c]) => c.kind === 'token');
    const buffs = Object.entries(META.statuses).filter(([, s]) => s.kind === 'buff');
    const debuffs = Object.entries(META.statuses).filter(([, s]) => s.kind === 'debuff');
    const chips = (list) => list.map(([id, s]) => `<button class="chip-btn ${s.kind}" data-act="codex-item" data-id="${id}">${esc(s.name)}</button>`).join('');
    return `
<h2>📖 词条</h2>${closeBtn}
<p class="sub">点一下看说明</p>
<h3>特殊卡牌</h3>
<div class="chip-grid">
  ${tokens.map(([id, c]) => `<button class="chip-btn" data-act="codex-item" data-id="${id}">${ICON[id] ?? ''} ${esc(c.name)}</button>`).join('')}
</div>
<h3>正面状态 <span class="dim">（${buffs.length}）</span></h3>
<div class="chip-grid">${chips(buffs)}</div>
<h3>负面状态 <span class="dim">（${debuffs.length}）</span></h3>
<div class="chip-grid">${chips(debuffs)}</div>`;
}

function charsModal() {
    const st = S.state;
    const you = youOf(st);
    // 圣胎可选；天使/堕落天使/恶魔常驻列表，但能力要等场上真的出现才公开
    const SPECIAL = ['angel', 'fallen', 'devil'];
    const inPlay = new Set((st?.players ?? []).map((p) => p.charId).filter(Boolean));
    const list = META.characters.filter((c) => !c.hidden || SPECIAL.includes(c.id));
    const shown = list.map((c) => ({ ...c, revealed: !c.hidden || inPlay.has(c.id) }));
    const count = shown.filter((c) => !c.hidden).length;
    return `
<h2>🧙 角色</h2>${closeBtn}
<p class="sub">攻 / 防 / 血 · 共 ${count} 位可选；特殊形态出现后才会公开能力</p>
<div class="modal-list">
  ${shown.map((c) => `
    <div class="modal-row ${you?.charId === c.id ? 'mine' : ''}">
      <div class="mr-main">
        <div class="mr-title">${esc(c.name)}${you?.charId === c.id ? ' · 你' : ''}</div>
        <div class="mr-stat">${c.atk} / ${c.def} / ${c.hp}${c.revealed && c.skill ? ` · 主动技 CD${c.skill.cd || '—'}` : ''}${c.revealed && c.passive ? ' · 被动' : ''}</div>
        <div class="mr-desc">${c.revealed ? esc(c.desc) : '？？？ 有玩家变身为该形态后才会公开能力'}</div>
      </div>
    </div>`).join('')}
</div>`;
}

/** 圣胎的宿命进度：两条路线分开列，玩家能看清自己缺哪张 */
function holyModal() {
    const h = S.state?.priv?.holy;
    if (!h) return `<h2>😇 宿命</h2>${closeBtn}<p class="muted">已完成转化或当前角色无宿命路线</p>`;
    const sideName = (s) => (s === 'up' ? '正位' : '逆位');
    const total = (list) => list.filter((x) => x.done).length;
    const line = (list) => list.map((x) => `${esc(x.name)}${sideName(x.need)}${x.done ? ' ✓' : ' ✗'}`).join('　');
    return `
<h2>😇 圣胎的宿命</h2>${closeBtn}
<p class="sub">两条路线分开计数：先凑齐哪条，就变成哪个形态（同名大牌的正逆位互不影响）</p>
<div class="modal-list">
  <div class="modal-row">
    <div class="mr-main">
      <div class="mr-title">天使路线 ${total(h.angel)}/5</div>
      <div class="mr-desc">${line(h.angel)}</div>
    </div>
  </div>
  <div class="modal-row">
    <div class="mr-main">
      <div class="mr-title">堕落天使路线 ${total(h.fallen)}/5</div>
      <div class="mr-desc">${line(h.fallen)}</div>
    </div>
  </div>
  <div class="modal-row">
    <div class="mr-main">
      <div class="mr-desc">PvP 每 3 个 / PvE 每 4 个自己的回合，必定抽到五张里你还没用过的一张（含命运之轮）；变身时生命上限 80 → 90 并补满差值。</div>
    </div>
  </div>
</div>`;
}

function tradeModal() {
    const st = S.state;
    const you = youOf(st);
    const priv = st.priv ?? {};
    const value = priv.trade?.value ?? 0;
    const base = ['sword', 'cup', 'coin', 'wand'].filter((id) => (you?.hand?.[id] ?? 0) > 0);
    return `
<h2>💰 行商交易</h2>${closeBtn}
<p class="sub">用基础卡牌凑够 <b>3 点</b> 价值（星币算 2 点）换一把「手枪」——无视格挡的 ${st.mode === 'pve' ? 12 : 10} 点奇迹伤害</p>
<div class="codex-detail" style="text-align:center">
  <div class="cd-name">${value} / 3</div>
  <div class="cd-text">已交出的牌：${priv.trade?.picked?.length ? priv.trade.picked.map((id) => esc(card(id).name)).join('、') : '还没有'}</div>
</div>
<div class="chip-grid" style="margin-top:14px">
  ${base.length ? base.map((id) => `<button class="chip-btn buy" data-act="trade" data-card="${id}">交出 ${esc(card(id).name)} ×${you.hand[id]}（${card(id).value} 点）</button>`).join('')
            : '<span class="dim">手上没有可用于交易的基础卡牌</span>'}
</div>
<div class="stage-actions" style="margin-top:16px">
  <button class="btn ghost" data-act="modal-close">关闭</button>
</div>`;
}

function marketModal() {
    const st = S.state;
    const priv = st.priv ?? {};
    const you = youOf(st);
    const market = priv.market;
    return `
<h2>😈 恶魔交易</h2>${closeBtn}
<p class="sub">以生命为代价兑换特殊卡牌 · 80% 开 1 格，20% 开 2 格</p>
${!market ? `
  <div class="codex-detail" style="text-align:center">
    <div class="cd-name">剩余机会 ${priv.devilDeals ?? 0}</div>
    <div class="cd-text">开启后按卡定价（精血 8 / 凝视 6 / 护体 6 / 契约 5 血），可以只买一部分</div>
  </div>
  <div class="stage-actions" style="margin-top:14px">
    <button class="btn primary" data-act="deal-open" ${(priv.devilDeals ?? 0) > 0 && you?.isCurrent ? '' : 'disabled'}>开启交易</button>
  </div>`
        : `
  <div class="modal-list">
    ${market.slots.map((s) => `
      <div class="modal-row">
        <div class="mr-main">
          <div class="mr-title">${esc(s.name)}</div>
          <div class="mr-stat">代价 ${s.cost} 点生命</div>
          <div class="mr-desc">${esc(card(s.card).text ?? '')}</div>
        </div>
        <button class="btn ${s.sold ? '' : 'primary'}" data-act="deal" data-n="${s.n}"
          ${s.sold || !you?.isCurrent || you.hp <= s.cost ? 'disabled' : ''}>
          ${s.sold ? '已兑换' : '兑换'}
        </button>
      </div>`).join('')}
  </div>
  <div class="stage-actions" style="margin-top:16px">
    <button class="btn ghost" data-act="deal-exit">🚪 离开交易</button>
  </div>`}`;
}

function divineModal() {
    const st = S.state;
    const id = S.ui.divineId;
    const awakenedIds = (st?.pve?.awakened ?? []).map((a) => a.id);
    const usedIds = st?.priv?.usedMajors ?? [];
    const pool = usedIds.map((uid) => META.majors.find((m) => m.id === uid)).filter(Boolean);
    if (id == null) {
        return `
<h2>✨ 圣女 · 神启</h2>${closeBtn}
<p class="sub">一局只能使用一次：从本场战斗自己使用过的塔罗牌中选一张（觉醒牌也可以），再决定正位或逆位</p>
${pool.length ? `<div class="divine-grid">
  ${pool.map((m) => `
    <button class="divine-card ${awakenedIds.includes(m.id) ? 'awakened' : ''}" data-act="divine-card" data-id="${m.id}">
      <img src="/arcana/thumb/${encodeURIComponent(m.slug)}.webp" alt="${esc(m.name)}" loading="lazy" decoding="async">
      <span>${esc(m.name)}${awakenedIds.includes(m.id) ? ' ✨' : ''}</span>
    </button>`).join('')}
</div>` : '<div class="codex-detail"><div class="cd-text">本场战斗中你还没有使用过塔罗牌，先使用一张大牌后再发动神启。</div></div>'}`;
    }
    const m = META.majors.find((x) => x.id === Number(id));
    const pve = S.state?.mode === 'pve';
    const awakened = awakenedIds.includes(m.id);
    const upText = awakened ? m.awakenUpText : (pve ? (m.pveUpText ?? m.upText) : m.upText);
    const revText = awakened ? m.awakenRevText : (pve ? (m.pveRevText ?? m.revText) : m.revText);
    const ready = !!youOf(st)?.isCurrent && !st.priv?.usedOnce;
    return `
<h2>✨ ${esc(m.name)}${awakened ? ' · 觉醒' : ''}</h2>${closeBtn}
<div class="modal-list">
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">正位</div>
    <div class="mr-desc">${esc(upText)}</div>
  </div></div>
  <div class="modal-row"><div class="mr-main">
    <div class="mr-title">逆位</div>
    <div class="mr-desc">${esc(revText)}</div>
  </div></div>
</div>
<div class="stage-actions" style="margin-top:16px">
  <button class="btn primary" data-act="divine-side" data-side="up" ${ready ? '' : 'disabled'}>▶ 正位</button>
  <button class="btn primary" data-act="divine-side" data-side="rev" ${ready ? '' : 'disabled'}>◀ 逆位</button>
  <button class="btn ghost" data-act="divine-reset">⬅️ 重选牌</button>
</div>`;
}

function kickModal(m) {
    const st = S.state;
    const p = st?.players?.[m.seat - 1];
    if (!p) return `<h2>移出玩家</h2>${closeBtn}<p class="sub">这个座位上已经没人了。</p>`;
    const hint = st.phase === 'waiting'
        ? '还在等人，移出后座位立刻空出来，别人可以补位。'
        : st.phase === 'char'
            ? '选角色阶段：移出后剩下的玩家继续选；如果他正卡着不选，房间就能往下走了。'
            : '对局进行中：移出后他立即出局（视为认输），回合会继续推进，不会卡住。';
    return `
<h2>🚪 移出玩家</h2>${closeBtn}
<p class="sub">把 <b>${esc(p.name)}</b>（P${p.seat}）移出房间？</p>
<div class="codex-detail"><div class="cd-text">${esc(hint)}</div></div>
<div class="stage-actions" style="margin-top:16px">
  <button class="btn danger" data-act="kick-confirm" data-seat="${p.seat}">确认移出</button>
  <button class="btn ghost" data-act="modal-close">取消</button>
</div>`;
}

function giveupModal() {
    return `
<h2>🏳 认输</h2>${closeBtn}
<p class="sub">认输后你立刻出局，这局剩下的玩家继续。确定吗？</p>
<div class="stage-actions">
  <button class="btn danger" data-act="giveup-confirm">确认认输</button>
  <button class="btn ghost" data-act="modal-close">再坚持一下</button>
</div>`;
}

function majorsModal(m) {
    const mode = m.mode ?? (S.state?.mode ?? S.homeMode ?? 'pvp');
    const isPve = mode === 'pve';
    const awakenedIds = new Set((S.state?.pve?.awakened ?? []).map((a) => a.id));
    if (m.focus != null) {
        const id = Number(m.focus);
        const cardObj = META.majors.find((x) => x.id === id);
        if (!cardObj) return `<h2>🃏 大牌图鉴</h2>${closeBtn}<p class="sub">找不到这张塔罗牌。</p>`;
        const upText = isPve ? (cardObj.pveUpText ?? cardObj.upText) : cardObj.upText;
        const revText = isPve ? (cardObj.pveRevText ?? cardObj.revText) : cardObj.revText;
        const pveChanged = isPve && (upText !== cardObj.upText || revText !== cardObj.revText);
        const isAwakened = awakenedIds.has(cardObj.id);
        const prevId = (id + META.majors.length - 1) % META.majors.length;
        const nextId = (id + 1) % META.majors.length;
        return `
<h2>🃏 ${String(cardObj.id).padStart(2, '0')} · ${esc(cardObj.name)}${isAwakened ? ' <span class="awaken-badge">✨ 已觉醒</span>' : ''}</h2>${closeBtn}
<div class="majors-toolbar">
  <span class="pill">${esc(cardObj.blindHint ?? '')}</span>
  ${pveChanged ? '<span class="pill turn">PvE 专属改版</span>' : ''}
  <div class="mode-tabs" style="margin-left:auto">
    <button class="mode-tab ${!isPve ? 'on' : ''}" data-act="majors-mode" data-mode="pvp" data-id="${id}">PvP</button>
    <button class="mode-tab ${isPve ? 'on' : ''}" data-act="majors-mode" data-mode="pve" data-id="${id}">PvE</button>
  </div>
</div>
<div class="major-detail-card">
  <div class="major-art"><img src="/arcana/med/${encodeURIComponent(cardObj.slug)}.webp" alt="${esc(cardObj.name)}" decoding="async"></div>
  <div class="major-body">
    <div class="effect up"><span class="tag">正位</span>${esc(upText)}</div>
    <div class="effect rev"><span class="tag">逆位</span>${esc(revText)}</div>
    ${cardObj.awakenUpText ? `
    <div class="awaken-detail-box">
      <div class="adb-title">✨ PvE 觉醒效果${isAwakened ? '（本局已觉醒）' : '（战后投票可觉醒）'}</div>
      <div class="adb-line"><b>正位：</b>${esc(cardObj.awakenUpText)}</div>
      <div class="adb-line"><b>逆位：</b>${esc(cardObj.awakenRevText)}</div>
    </div>` : ''}
  </div>
</div>
<div class="stage-actions" style="margin-top:14px">
  <button class="btn ghost" data-act="majors-item" data-id="${prevId}" data-mode="${mode}">⬅ 上一张</button>
  <button class="btn" data-act="majors" data-mode="${mode}">🃏 返回牌库</button>
  <button class="btn ghost" data-act="majors-item" data-id="${nextId}" data-mode="${mode}">下一张 ➡</button>
</div>`;
    }
    return `
<h2>🃏 大阿卡纳图鉴（22 张）</h2>${closeBtn}
<div class="majors-toolbar">
  <span class="dim">点任意牌面查看正逆位与觉醒效果</span>
  <div class="mode-tabs" style="margin-left:auto">
    <button class="mode-tab ${!isPve ? 'on' : ''}" data-act="majors-mode" data-mode="pvp">PvP 原版</button>
    <button class="mode-tab ${isPve ? 'on' : ''}" data-act="majors-mode" data-mode="pve">PvE 港口</button>
  </div>
</div>
<div class="majors-grid">
  ${META.majors.map((c) => {
        const up = isPve ? (c.pveUpText ?? c.upText) : c.upText;
        const rev = isPve ? (c.pveRevText ?? c.revText) : c.revText;
        const changed = isPve && (up !== c.upText || rev !== c.revText);
        const awk = isPve && !!c.awakenUpText;
        const activeAwk = awakenedIds.has(c.id);
        return `
    <button class="major-thumb ${activeAwk ? 'awakened' : ''}" data-act="majors-item" data-id="${c.id}" data-mode="${mode}">
      <div class="mt-art">
        <img src="/arcana/thumb/${encodeURIComponent(c.slug)}.webp" alt="${esc(c.name)}" loading="lazy" decoding="async">
        <span class="mt-num">${String(c.id).padStart(2, '0')}</span>
        ${activeAwk ? '<span class="mt-tag awk">✨已觉醒</span>' : (awk ? '<span class="mt-tag">可觉醒</span>' : (changed ? '<span class="mt-tag mod">PvE改</span>' : ''))}
      </div>
      <div class="mt-name">${esc(c.name)}</div>
      <div class="mt-hint">${esc(c.blindHint ?? '')}</div>
    </button>`;
    }).join('')}
</div>`;
}

function menuModal() {
    const st = S.state;
    if (!st) return `<h2>☰ 菜单</h2>${closeBtn}`;
    const waiting = st.phase === 'waiting';
    const ended = st.phase === 'ended';
    const canGiveup = !waiting && !ended && !!youOf(st)?.alive;
    return `
<h2>☰ 房间菜单</h2>${closeBtn}
<div class="menu-room">
  <div>
    <div class="dim">当前房间码</div>
    <div class="menu-code">${esc(st.code)}</div>
  </div>
  <div class="menu-copy-btns">
    <button class="btn ghost" data-act="copy-code">📋 复制码</button>
    <button class="btn ghost" data-act="copy-link">🔗 复制链接</button>
  </div>
</div>
<div class="menu-grid">
  <button class="btn" data-act="majors">🃏 大牌图鉴</button>
  <button class="btn" data-act="chars">🧙 角色图鉴</button>
  <button class="btn" data-act="codex">📖 状态词条</button>
  <button class="btn" data-act="help">❓ 玩法规则</button>
  <button class="btn" data-act="log-toggle">📜 完整战报</button>
  ${canGiveup ? '<button class="btn danger" data-act="giveup">🏳 认输并出局</button>' : ''}
  <button class="btn ghost" data-act="leave">🚪 退出房间</button>
</div>`;
}

function inspectPlayerModal(m) {
    const st = S.state;
    const p = st?.players?.find((x) => x.seat === m.seat);
    if (!p) return `<h2>玩家详情</h2>${closeBtn}<p class="sub">找不到这位玩家。</p>`;
    const ch = p.charId ? charOf(p.charId) : null;
    const mimic = p.mimicChar ? charOf(p.mimicChar.id) : null;
    const handEntries = Object.entries(p.hand ?? {}).filter(([, n]) => n > 0);
    const canKick = !!st.you?.isHost && !p.isYou && st.phase !== 'ended' && p.alive;
    const you = youOf(st);
    const canPvpTarget = st.mode !== 'pve' && !['waiting', 'char', 'ended'].includes(st.phase)
        && !!you?.alive && !p.isYou && p.alive && (st.players ?? []).filter((x) => x.alive).length > 2;
    const isMyPvpTarget = canPvpTarget && you.targetSeat === p.seat;
    const canAllyTarget = st.mode === 'pve' && !['waiting', 'char', 'ended'].includes(st.phase)
        && !!you?.alive && p.alive && (st.players ?? []).filter((x) => x.alive).length > 1;
    const isMyAllyTarget = canAllyTarget && (you.allySeat ?? you.seat) === p.seat;
    return `
<h2>P${p.seat} · ${p.isBot ? '🤖 ' : ''}${esc(p.name)}${p.isYou ? '（你）' : ''}</h2>${closeBtn}
<p class="sub">${p.alive ? (p.isCurrent ? '当前行动中' : '存活') : '已出局'}${p.isHost ? ' · 房主' : ''}${p.isBot ? ` · 人机（${LEVEL_LABEL[st.botLevel] ?? '普通'}）` : ''}</p>
<div class="inspect-stats">
  <div class="is-box"><span class="dim">生命</span><b>${p.hp}/${p.maxHp}</b></div>
  <div class="is-box"><span class="dim">格挡</span><b>🛡 ${p.shield}</b></div>
  <div class="is-box"><span class="dim">攻 / 防</span><b>⚔ ${p.atkEff ?? p.atk}/${p.def}</b></div>
  <div class="is-box"><span class="dim">手牌</span><b>🖐 ${p.handTotal}/${META.handLimit}</b></div>
</div>
${ch ? `
<div class="modal-list" style="margin-top:12px">
  <div class="modal-row">
    <div class="mr-main">
      <div class="mr-title">🧙 ${esc(ch.name)}${ch.skill ? ` · 主动技 CD${ch.skill.cd || '—'}` : ''}</div>
      <div class="mr-desc">${esc(ch.desc)}</div>
    </div>
  </div>
  ${mimic ? `<div class="modal-row"><div class="mr-main">
    <div class="mr-title">🎭 正在模仿：${esc(mimic.name)}</div>
    <div class="mr-desc">${esc(mimic.desc)}</div>
  </div></div>` : ''}
  ${p.beast ? `<div class="modal-row"><div class="mr-main">
    <div class="mr-title">🐺 猛兽${p.beast.full ? ' · 完全体' : ''}${p.beast.alive ? '' : '（已倒下）'}</div>
    <div class="mr-desc">生命 ${p.beast.hp}/${p.beast.maxHp} · 攻 ${p.beast.atk} / 防 ${p.beast.def}</div>
  </div></div>` : ''}
</div>` : ''}
<h3>当前状态 ${p.statuses.length ? `<span class="dim">（${p.statuses.length}）</span>` : ''}</h3>
${p.statuses.length ? `<div class="modal-list">
  ${p.statuses.map((s) => `<div class="modal-row"><div class="mr-main">
    <div class="mr-title"><span class="status ${s.kind}">${esc(s.name)}${s.stacks > 1 ? ` ×${s.stacks}` : ''}${s.turns > 0 ? ` · ${s.turns}回合` : ''}</span></div>
    <div class="mr-desc">${esc(s.text)}</div>
  </div></div>`).join('')}
</div>` : '<p class="dim">目前没有任何状态</p>'}
<h3>手牌明细</h3>
${handEntries.length ? `<div class="inspect-hand">
  ${handEntries.map(([id, n]) => `<div class="ih-item">
    <span class="ih-head">${ICON[id] ?? '•'} <b>${esc(card(id).name)}</b> ×${n}</span>
    <span class="dim">${esc(cardText(id))}</span>
  </div>`).join('')}
</div>` : '<p class="dim">当前无手牌</p>'}
${st.mode === 'pve' ? `<p class="dim" style="margin-top:12px">本局贡献：伤害 ${p.stats?.dealt ?? 0} · 承伤 ${p.stats?.taken ?? 0} · 格挡 ${p.stats?.blocked ?? 0} · 治疗 ${p.stats?.healed ?? 0}</p>` : ''}
${canPvpTarget || canAllyTarget || canKick ? `<div class="stage-actions" style="margin-top:14px">
  ${canPvpTarget && !isMyPvpTarget ? `<button class="btn primary" data-act="focus-pvp" data-seat="${p.seat}">🎯 设为攻击目标</button>` : ''}
  ${isMyPvpTarget ? '<span class="dim">🎯 当前已是你的攻击目标</span>' : ''}
  ${canAllyTarget && !isMyAllyTarget ? `<button class="btn primary" data-act="focus-ally" data-seat="${p.seat}">✚ 设为圣杯/权杖支援目标</button>` : ''}
  ${isMyAllyTarget ? '<span class="dim">✚ 当前已是你的圣杯/权杖支援目标</span>' : ''}
  ${canKick ? `<button class="btn danger" data-act="kick" data-seat="${p.seat}">移出该玩家</button>` : ''}
</div>` : ''}`;
}

function inspectFoeModal(m) {
    const st = S.state;
    const f = st?.foes?.find((x) => x.i === m.i);
    if (!f) return `<h2>敌人详情</h2>${closeBtn}<p class="sub">找不到该敌人。</p>`;
    const multiFoe = (st.foes ?? []).filter((x) => x.alive).length > 1;
    const focused = st.pve?.target === f.i;
    return `
<h2>${f.isBoss ? '👑 ' : '👹 '}${esc(f.name)}</h2>${closeBtn}
<p class="sub">${esc(f.title || (f.isBoss ? '地图 Boss' : '敌方单位'))}${f.alive ? '' : ' · 已被击败'}</p>
<div class="inspect-stats">
  <div class="is-box"><span class="dim">生命</span><b>${f.hp}/${f.maxHp}</b></div>
  <div class="is-box"><span class="dim">格挡</span><b>🛡 ${f.shield}</b></div>
  <div class="is-box"><span class="dim">攻 / 防</span><b>⚔ ${f.atk}/${f.def}</b></div>
  <div class="is-box"><span class="dim">减伤</span><b>🪨 ${f.dmgReduce ?? 0}</b></div>
</div>
${f.desc ? `<div class="codex-detail" style="margin-top:12px"><div class="cd-text">${esc(f.desc)}</div></div>` : ''}
${f.alive && f.intent ? `
<h3>下回合意图</h3>
<div class="modal-list"><div class="modal-row"><div class="mr-main">
  <div class="mr-title">${esc(f.intent.stunned ? '晕眩 · 跳过下回合' : (f.intent.name ?? '—'))}${f.intent.extra ? ' · 追加行动' : ''}</div>
  ${!f.intent.stunned && f.intent.desc ? `<div class="mr-desc">${esc(f.intent.desc)}</div>` : ''}
</div></div></div>` : ''}
<h3>当前状态 ${f.statuses?.length ? `<span class="dim">（${f.statuses.length}）</span>` : ''}</h3>
${f.statuses?.length ? `<div class="modal-list">
  ${f.statuses.map((s) => `<div class="modal-row"><div class="mr-main">
    <div class="mr-title"><span class="status ${s.kind}">${esc(s.name)}${s.stacks > 1 ? ` ×${s.stacks}` : ''}${s.turns > 0 ? ` · ${s.turns}回合` : ''}</span></div>
    <div class="mr-desc">${esc(s.text)}</div>
  </div></div>`).join('')}
</div>` : '<p class="dim">目前没有任何状态</p>'}
${multiFoe && f.alive && !focused ? `<div class="stage-actions" style="margin-top:14px">
  <button class="btn primary" data-act="focus-foe" data-i="${f.i}">🎯 设为集火目标</button>
</div>` : ''}`;
}

function leaveModal() {
    const st = S.state;
    const waiting = st?.phase === 'waiting';
    const ended = st?.phase === 'ended';
    const canGiveup = !waiting && !ended && !!youOf(st)?.alive;
    return `
<h2>🚪 退出房间</h2>${closeBtn}
<p class="sub">${waiting
            ? '现在还在等人，退出会释放你的座位。'
            : ended
                ? '本局已经结束，退出后将返回首页。'
                : '你可以「暂离」回到首页（保留座位，下次用同一个链接还能回来），或者「认输」直接出局让其他玩家继续。'}</p>
<div class="stage-actions">
  ${canGiveup ? '<button class="btn danger" data-act="giveup">🏳 认输并出局</button>' : ''}
  <button class="btn ${canGiveup ? 'ghost' : 'danger'}" data-act="leave-confirm">${waiting || ended ? '确认退出' : '🚪 暂离（保留座位）'}</button>
  <button class="btn ghost" data-act="modal-close">继续玩</button>
</div>`;
}

/* ---------------- 「打几张」浮层 ---------------- */
function pickerHTML() {
    const p = S.ui.picker;
    if (!p) return '';
    const c = card(p.cardId);
    const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 390;
    const estWidth = Math.min(vw - 24, Math.max(196, p.max * 52 + 32));
    const half = estWidth / 2;
    const x = Math.round(Math.max(half + 12, Math.min(vw - half - 12, p.x)));
    const y = Math.round(Math.max(100, p.y));
    return `
<div class="picker" style="left:${x}px;top:${y}px">
  <div class="picker-title">${esc(c.name)} ×${p.max}</div>
  <div class="picker-row">
    ${Array.from({ length: p.max }, (_, i) => i + 1)
            .map((n) => `<button class="btn ${n === p.max ? 'all' : ''}" data-act="pick-count" data-n="${n}">${n === p.max ? `全部 ${n}` : n}</button>`)
            .join('')}
  </div>
</div>`;
}

/* ===========================================================
   操作
   =========================================================== */
async function send(args) {
    if (!S.code) return;
    if (!S.token) return toast('你正在观战，不能操作', true);
    if (S.busy) return;
    S.busy = true;
    document.body.classList.add('is-busy');
    try {
        const r = await postJSON('/api/action', { code: S.code, token: S.token, args });
        if (r.error) toast(r.error, true);
        else if (r.notice) toast(r.notice);
        if (r.state) applyState(r.state, r.rev);
    } catch (err) {
        toast(`网络异常：${err.message}`, true);
    } finally {
        S.busy = false;
        document.body.classList.remove('is-busy');
    }
}

/** 按顺序提交一组引擎指令（用于本地多选弃牌、圣女神启等），全程持有一个 busy 锁 */
async function sendBatch(cmdList) {
    if (!S.code) return false;
    if (!S.token) { toast('你正在观战，不能操作', true); return false; }
    if (S.busy) return false;
    S.busy = true;
    document.body.classList.add('is-busy');
    let lastRes = null;
    try {
        for (const args of cmdList) {
            const r = await postJSON('/api/action', { code: S.code, token: S.token, args });
            if (r.error) { toast(r.error, true); return false; }
            lastRes = r;
        }
        if (lastRes?.notice) toast(lastRes.notice);
        if (lastRes?.state) applyState(lastRes.state, lastRes.rev);
        return true;
    } catch (err) {
        toast(`网络异常：${err.message}`, true);
        return false;
    } finally {
        S.busy = false;
        document.body.classList.remove('is-busy');
    }
}

async function submitDiscard() {
    const st = S.state;
    if (!st || st.phase !== 'discard' || !st.pick?.isMine) return;
    const avail = discardAvailMap(st);
    const serverSel = st.pick.selected ?? {};
    const cmds = [];
    if (Object.values(serverSel).some((n) => n > 0)) {
        cmds.push(['sel', 'undo']);
    }
    for (const [id, raw] of Object.entries(S.ui.localDiscard ?? {})) {
        const count = Math.min(avail[id] ?? 0, Number(raw) || 0);
        if (count > 0) cmds.push(['sel', id, String(count)]);
    }
    cmds.push(['sel', 'done']);
    const ok = await sendBatch(cmds);
    if (ok) S.ui.localDiscard = {};
}

/** 防止建房/加入/重开/踢人等操作双击重复提交 */
async function withBusy(fn) {
    if (S.busy) return false;
    S.busy = true;
    document.body.classList.add('is-busy');
    try {
        return await fn();
    } catch (err) {
        toast(`网络异常：${err?.message ?? err}`, true);
        return false;
    } finally {
        S.busy = false;
        document.body.classList.remove('is-busy');
    }
}

async function doCreate() {
    await withBusy(async () => {
        const name = ($('#nick')?.value ?? S.name).trim() || '无名占卜者';
        S.name = name;
        const r = await postJSON('/api/create', { name });
        if (r.error) return toast(r.error, true);
        await attach(r.code, r.token, r.state, null);
        toast(`房间 ${r.code} 已创建，把链接发给朋友吧`);
    });
}

async function doJoin() {
    await withBusy(async () => {
        const inputs = [...document.querySelectorAll('#code')];
        const code = normCode(inputs.map((i) => i.value).find((v) => normCode(v).length >= 5) ?? S.pendingCode);
        if (code.length < 4) return toast('房间码不对，检查一下', true);
        const name = ($('#nick')?.value ?? S.name).trim() || '无名占卜者';
        S.name = name;
        const r = await postJSON('/api/join', { code, name });
        if (r.error) return toast(r.error, true);
        if (r.spectator) {
            await attach(code, '', r.state, null);
            toast('房间已开赛，你以观战身份进入');
        } else {
            await attach(code, r.token, r.state, null);
        }
    });
}

async function doSpectate() {
    await withBusy(async () => {
        const code = normCode(S.pendingCode);
        if (!code) return;
        const r = await postJSON('/api/join', { code, name: S.name || '观众' });
        if (r.error) return toast(r.error, true);
        await attach(code, r.spectator ? '' : r.token, r.state, null);
    });
}

/** 启动互动新手教学局（PvP / PvE） */
async function doTutorial(mode) {
    await withBusy(async () => {
        const name = ($('#nick')?.value ?? S.name).trim() || '新晋占卜者';
        S.name = name;
        closeModal();
        const r = await postJSON('/api/tutorial', { name, mode });
        if (r.error) return toast(r.error, true);
        await attach(r.code, r.token, r.state, r.log);
        toast(`🎓 已进入 ${mode === 'pve' ? 'PvE' : 'PvP'} 互动教学局`);
    });
}

/** 单机练习：建房 + 加人机 + 直接开局 */
async function doSolo() {
    await withBusy(async () => {
        const name = ($('#nick')?.value ?? S.name).trim() || '无名占卜者';
        S.name = name;
        const r = await postJSON('/api/solo', { name, difficulty: S.botLevel });
        if (r.error) return toast(r.error, true);
        await attach(r.code, r.token, r.state, r.log);
        toast(`人机「命运人偶」已就位（${LEVEL_LABEL[S.botLevel]}），选个角色开打`);
    });
}

/** PvE：建一个合作房间（使用选中的地图） */
async function doPveCreate() {
    await withBusy(async () => {
        const name = ($('#nick')?.value ?? S.name).trim() || '无名占卜者';
        S.name = name;
        const mapId = S.pveMap || 'harbor';
        const mapName = (META.maps ?? []).find((m) => m.id === mapId)?.name ?? '港口';
        const r = await postJSON('/api/create', { name, mode: 'pve', map: mapId });
        if (r.error) return toast(r.error, true);
        await attach(r.code, r.token, r.state, null);
        toast(`PvE 房间 ${r.code} 已创建 · ${mapName}（1~4 人，可以加人机）`);
    });
}

/** PvE：单人 + N 个人机直接开打 */
async function doPveSolo() {
    await withBusy(async () => {
        const name = ($('#nick')?.value ?? S.name).trim() || '无名占卜者';
        S.name = name;
        const bots = Number($('#pve-bots')?.value || S.pveBots || 2);
        S.pveBots = bots;
        const mapId = S.pveMap || 'harbor';
        const mapName = (META.maps ?? []).find((m) => m.id === mapId)?.name ?? '港口';
        const r = await postJSON('/api/solo', { name, mode: 'pve', map: mapId, difficulty: S.botLevel, bots });
        if (r.error) return toast(r.error, true);
        await attach(r.code, r.token, r.state, r.log);
        toast(`${mapName} · 你和 ${bots} 个人机（${LEVEL_LABEL[S.botLevel]}）出发了`);
    });
}

/** 房主在大厅添加人机 */
async function doAddBot() {
    await withBusy(async () => {
        const r = await postJSON('/api/bot', { code: S.code, token: S.token, difficulty: S.botLevel });
        if (r.error) return toast(r.error, true);
        if (r.state) applyState(r.state, r.rev);
        toast(`人机「命运人偶」（${LEVEL_LABEL[S.botLevel]}）加入了房间`);
    });
}

/** 切换人机难度 */
function doLevel(el) {
    const lv = el.dataset.level;
    if (!LEVEL_LABEL[lv]) return;
    const nick = document.querySelector('#nick');
    if (nick) S.name = nick.value;
    const codeInput = document.querySelector('#code');
    if (codeInput && codeInput.value) S.pendingCode = normCode(codeInput.value);
    const botsSel = document.querySelector('#pve-bots');
    if (botsSel && botsSel.value) S.pveBots = Number(botsSel.value) || S.pveBots;
    S.botLevel = lv;
    try { localStorage.setItem('tarot.botLevel', lv); } catch { /* ignore */ }
    render();
}

async function doLeave() {
    await withBusy(async () => {
        const code = S.code;
        const token = S.token;
        if (code && token) {
            try {
                const r = await postJSON('/api/leave', { code, token });
                if (!r.error) {
                    try { localStorage.removeItem(`tarot.token.${code}`); } catch { /* ignore */ }
                }
            } catch { /* ignore */ }
        }
        S.code = null;
        S.token = null;
        S.state = null;
        S.log = [];
        S.lastSeq = 0;
        S.unreadLog = 0;
        S.rev = -1;
        S.majorKey = null;
        S.pendingCode = '';
        S.pendingState = null;
        kickedNotified = false;
        if (S.es) { S.es.close(); S.es = null; }
        stopPolling();
        history.replaceState(null, '', '/');
        renderHome();
        toast('已退出房间');
    });
}

async function doSkill() {
    const st = S.state;
    const sk = skillInfo(st);
    if (!sk) return;
    if (sk.type === 'buy') {
        openModal({ type: 'trade' });
        return;
    }
    if (sk.type === 'divine') {
        S.ui.divineId = st.priv?.divine?.id ?? null;
        openModal({ type: 'divine' });
        return;
    }
    await send(['skill']);
}

/* ===========================================================
   事件
   =========================================================== */
document.addEventListener('click', async (ev) => {
    const el = ev.target.closest('[data-act]');
    if (!el) {
        if (S.ui.picker) { S.ui.picker = null; syncPicker(); }
        return;
    }
    const act = el.dataset.act;

    switch (act) {
        case 'modal-close':
            closeModal();
            return;
        case 'home-mode': {
            const nick = $('#nick');
            if (nick) S.name = nick.value;
            const codeInput = $('#code');
            if (codeInput && codeInput.value) S.pendingCode = normCode(codeInput.value);
            S.homeMode = el.dataset.mode === 'pve' ? 'pve' : 'pvp';
            $('#app').innerHTML = homeHTML();
            return;
        }
        case 'home-map': {
            const nick = $('#nick');
            if (nick) S.name = nick.value;
            const codeInput = $('#code');
            if (codeInput && codeInput.value) S.pendingCode = normCode(codeInput.value);
            const botsSel = $('#pve-bots');
            if (botsSel && botsSel.value) S.pveBots = Number(botsSel.value) || S.pveBots;
            S.pveMap = el.dataset.map || 'harbor';
            $('#app').innerHTML = homeHTML();
            return;
        }
        case 'pve-info': openModal({ type: 'help', mode: 'pve' }); return;
        case 'menu': openModal({ type: 'menu' }); return;
        case 'inspect-player': openModal({ type: 'inspect-player', seat: Number(el.dataset.seat) }); return;
        case 'inspect-foe': openModal({ type: 'inspect-foe', i: Number(el.dataset.i) }); return;
        case 'create': await doCreate(); return;
        case 'solo': await doSolo(); return;
        case 'pve-create': await doPveCreate(); return;
        case 'pve-solo': await doPveSolo(); return;
        case 'awaken': await send(['awk', el.dataset.id]); return;
        case 'target': await send(['t', el.dataset.seat]); return;
        case 'target-cancel': await send(['t', 'cancel']); return;
        case 'suit': await send(['as', el.dataset.suit]); return;
        case 'suit-cancel': await send(['as', 'cancel']); return;
        case 'sel-card': {
            const st = S.state;
            if (!st?.pick?.isMine) return;
            const id = el.dataset.card;
            if (st.pick.kind === 'corrupt') {
                await send(['sel', id, '1']);
                return;
            }
            const avail = discardAvailMap(st);
            const max = avail[id] ?? 0;
            if (max <= 0) return;
            const cur = S.ui.localDiscard[id] ?? 0;
            const cap = st.pick.kind === 'convert' ? (st.pick.cfg?.max ?? 6) : Infinity;
            const totalSel = Object.values(S.ui.localDiscard).reduce((a, b) => a + b, 0);
            if (cur >= max) {
                delete S.ui.localDiscard[id];
            } else if (totalSel >= cap) {
                if (cur > 0) delete S.ui.localDiscard[id];
                else return toast(`最多只能选择 ${cap} 张手牌`, true);
            } else {
                S.ui.localDiscard[id] = cur + 1;
            }
            render();
            return;
        }
        case 'sel-dec': {
            const id = el.dataset.card;
            const cur = S.ui.localDiscard[id] ?? 0;
            if (cur <= 1) delete S.ui.localDiscard[id];
            else S.ui.localDiscard[id] = cur - 1;
            render();
            return;
        }
        case 'sel-all': {
            const st = S.state;
            if (!st?.pick?.isMine || st.pick.kind === 'corrupt') return;
            const avail = discardAvailMap(st);
            if (st.pick.kind === 'convert') {
                const cap = st.pick.cfg?.max ?? 6;
                const to = st.pick.cfg?.to ?? 'hope';
                let left = cap;
                const next = {};
                // 优先选废牌 / 绝望 / 基础牌，尽量避开已是目标牌或手枪
                const order = Object.entries(avail)
                    .filter(([, n]) => n > 0)
                    .sort((a, b) => {
                        const rank = (k) => (k === 'junk' || k === 'despair' ? 0 : (k === to || k === 'pistol' || k === 'guard' ? 2 : 1));
                        return rank(a[0]) - rank(b[0]);
                    });
                for (const [id, n] of order) {
                    if (left <= 0) break;
                    const take = Math.min(n, left);
                    if (take > 0) { next[id] = take; left -= take; }
                }
                S.ui.localDiscard = next;
            } else {
                S.ui.localDiscard = { ...avail };
            }
            render();
            return;
        }
        case 'sel-done': await submitDiscard(); return;
        case 'sel-undo': {
            S.ui.localDiscard = {};
            render();
            return;
        }
        case 'sel-cancel': await send(['sel', 'cancel']); return;
        case 'focus-foe': {
            if (S.state?.mode !== 'pve' || S.state.phase === 'ended') return;
            if (S.ui.modal?.type === 'inspect-foe') closeModal();
            const rawIdx = Number(el.dataset.i);
            const aliveFoes = (S.state.foes ?? []).filter((f) => f.alive);
            const alivePos = aliveFoes.findIndex((f) => f.i === rawIdx);
            if (alivePos < 0) return;
            await send(['target', String(alivePos + 1)]);
            return;
        }
        case 'focus-pvp': {
            if (S.state?.mode === 'pve' || S.state?.phase === 'ended') return;
            if (S.ui.modal?.type === 'inspect-player') closeModal();
            await send(['target', String(el.dataset.seat)]);
            return;
        }
        case 'focus-ally': {
            if (S.state?.mode !== 'pve' || S.state?.phase === 'ended') return;
            if (S.ui.modal?.type === 'inspect-player') closeModal();
            await send(['ally', String(el.dataset.seat)]);
            return;
        }
        case 'tutorial-pvp': await doTutorial('pvp'); return;
        case 'tutorial-pve': await doTutorial('pve'); return;
        case 'tutorial-exit': await doLeave(); return;
        case 'add-bot': await doAddBot(); return;
        case 'level': doLevel(el); return;
        case 'join': await doJoin(); return;
        case 'spectate': await doSpectate(); return;
        case 'copy-code':
            await copyText(S.code ?? '');
            return;
        case 'copy-link':
            await copyText(shareLink());
            return;
        case 'copy-tunnel':
            await copyText(META.tunnel || '');
            return;
        case 'help': openModal({ type: 'help' }); return;
        case 'majors': openModal({ type: 'majors', mode: el.dataset.mode || undefined }); return;
        case 'majors-item': openModal({ type: 'majors', focus: Number(el.dataset.id), mode: el.dataset.mode || undefined }); return;
        case 'majors-mode': openModal({
            type: 'majors',
            mode: el.dataset.mode,
            focus: el.dataset.id != null ? Number(el.dataset.id) : undefined,
        }); return;
        case 'codex': openModal({ type: 'codex' }); return;
        case 'codex-back': openModal({ type: 'codex' }); return;
        case 'codex-item': openModal({ type: 'codex', focus: el.dataset.id }); return;
        case 'chars': openModal({ type: 'chars' }); return;
        case 'leave': openModal({ type: 'leave' }); return;
        case 'giveup': openModal({ type: 'giveup' }); return;
        case 'kick': openModal({ type: 'kick', seat: Number(el.dataset.seat) }); return;
        case 'kick-confirm': {
            const seat = Number(el.dataset.seat);
            closeModal();
            if (!seat) return;
            await withBusy(async () => {
                const r = await postJSON('/api/kick', { code: S.code, token: S.token, seat });
                if (r.error) return toast(r.error, true);
                if (r.state) applyState(r.state, r.rev);
                toast('已移出该玩家');
            });
            return;
        }
        case 'log-toggle': {
            if (S.ui.modal?.type === 'menu') closeModal();
            const opened = document.body.classList.toggle('log-open');
            if (opened) {
                S.unreadLog = 0;
                renderLogTicker();
                const list = $('#log-list');
                if (list) list.scrollTop = list.scrollHeight;
            }
            return;
        }
        case 'holy': openModal({ type: 'holy' }); return;
        case 'toggle-players':
            S.ui.showPlayers = S.ui.showPlayers === false;
            render();
            return;
        case 'toggle-hand': {
            const curCollapsed = handbarMode(S.state) === 'collapsed';
            S.ui.handOpenOverride = curCollapsed;
            render();
            return;
        }
        case 'giveup-confirm':
            closeModal();
            await send(['giveup']);
            return;
        case 'leave-confirm': await doLeave(); return;
        case 'start': await send(['start']); return;
        case 'char-preview':
            S.ui.previewChar = el.dataset.char;
            render();
            return;
        case 'char': await send(['char', el.dataset.char]); return;
        case 'side': await send([el.dataset.side === 'up' ? 'a' : 'r']); return;
        case 'done': await send(['done']); return;
        case 'pick': await send(['pick', el.dataset.n]); return;
        case 'skill': await doSkill(); return;
        case 'trade': await send(['skill', el.dataset.card]); return;
        case 'deal-open': {
            if (!S.state?.priv?.market) {
                const ok = await send(['deal']);
                if (!ok) return;
            }
            openModal({ type: 'market' });
            return;
        }
        case 'deal': await send(['deal', el.dataset.n]); return;
        case 'deal-exit': {
            const ok = await send(['deal', 'exit']);
            if (ok) closeModal();
            return;
        }
        case 'pour': await send(['pour', el.dataset.n]); return;
        case 'restart': {
            await withBusy(async () => {
                const r = await postJSON('/api/restart', { code: S.code, token: S.token });
                if (r.error) return toast(r.error, true);
                S.prevUnits.clear();
                S.prevMyTurn = null;
                S.ui.previewChar = null;
                S.ui.localDiscard = {};
                if (r.state) applyState(r.state, r.rev);
                toast('新的一局开始！');
            });
            return;
        }
        case 'divine-card':
            S.ui.divineId = Number(el.dataset.id);
            syncModal();
            return;
        case 'divine-reset':
            S.ui.divineId = null;
            syncModal();
            return;
        case 'divine-side': {
            const id = S.ui.divineId;
            if (id == null) return;
            closeModal();
            await sendBatch([
                ['skill', String(id)],
                ['skill', el.dataset.side === 'up' ? 'u' : 'r'],
            ]);
            return;
        }
        case 'pick-count': {
            const p = S.ui.picker;
            const n = el.dataset.n;
            S.ui.picker = null;
            syncPicker();
            if (p) await send(['p', p.cardId, n]);
            return;
        }
        case 'tile': {
            const st = S.state;
            const you = youOf(st);
            if (!you?.isCurrent || st.phase !== 'minor') {
                return toast('还没轮到你出牌', true);
            }
            const id = el.dataset.card;
            const c = card(id);
            if (c.unplayable) return toast(`${c.name}：${cardText(id)}`, true);
            const n = you.hand[id] ?? 0;
            const info = st.turnInfo ?? { played: 0, limit: 0 };
            const remain = c.noPlayCost ? n : info.limit - info.played;
            if (!c.noPlayCost && remain <= 0) return toast('本回合出牌数用完了', true);
            const max = Math.min(n, remain, 8);
            if (max <= 1) { await send(['p', id, '1']); return; }
            const r = el.getBoundingClientRect();
            S.ui.picker = { cardId: id, max, x: r.left + r.width / 2, y: r.top };
            syncPicker();
            return;
        }
        case 'reload':
            location.reload();
            return;
        default:
            return;
    }
});

/* 战报抽屉只在窄屏是抽屉：点 ✕ 或点空白处收起 */
document.addEventListener('click', (ev) => {
    if (!document.body.classList.contains('log-open')) return;
    if (ev.target.closest('#log-close')) { document.body.classList.remove('log-open'); return; }
    if (ev.target.closest('.log-panel') || ev.target.closest('[data-act="log-toggle"]')) return;
    document.body.classList.remove('log-open');
});

window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
        if (S.ui.picker) { S.ui.picker = null; syncPicker(); }
        else if (S.ui.modal) closeModal();
    }
});

// 切回标签页立刻补一次（轮询在后台是停的）
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && S.code) pollOnce();
});

boot().catch((err) => {
    $('#app').innerHTML = `<div class="home"><div class="home-inner"><div class="panel home-card">
      <h2>加载失败</h2><p class="muted">${esc(err.message)}</p>
      <button class="btn primary" data-act="reload">重试</button>
    </div></div></div>`;
});
