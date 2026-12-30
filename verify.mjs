/**
 * 端到端验证：真起一个服务器，用 HTTP API 打完整对局。
 *   node verify.mjs
 *
 * 覆盖：建房 / 加入 / 选角色顺序 / 大牌 / 出牌 / 命运之轮 / 结束 / 重开
 *       + 非玩家越权 / 越回合操作 / SSE 推送 / 卡面素材
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.VERIFY_PORT || 8799);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(here, '.verify-data');

let pass = 0;
let fail = 0;
const ok = (cond, label, extra) => {
    if (cond) { pass++; console.log(`  ✅ ${label}`); }
    else { fail++; console.log(`  ❌ ${label}`); if (extra !== undefined) console.log('     ', String(extra).slice(0, 500)); }
};
const section = (t) => console.log(`\n▸ ${t}`);

const api = async (p, body) => {
    const r = await fetch(BASE + p, body === undefined ? {} : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, ...j };
};

const act = (code, token, args) => api('/api/action', { code, token, args });
const stateOf = async (code, token) => (await api(`/api/state?code=${code}&token=${token}`)).state;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(ms = 9000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        try {
            const r = await fetch(BASE + '/health');
            if (r.ok) return true;
        } catch { /* 还没起来 */ }
        await new Promise((r) => setTimeout(r, 150));
    }
    return false;
}

fs.rmSync(DATA, { recursive: true, force: true });

// 预埋两个房间：一个 5 小时没动静（启动时应被回收），一个刚刚活动（应保留）
const seedRoom = (ts, name) => ({
    key: 'group:SEED',
    createdAt: ts,
    lastActive: ts,
    phase: 'waiting',
    round: 1,
    turnIndex: 0,
    players: [{
        openid: `seed-${name}`, name, charId: null, hp: 100, maxHp: 100,
        atk: 0, def: 0, shield: 0, hand: { sword: 1 }, statuses: [], alive: true,
    }],
    major: null, wheel: null, hiddenFor: null, turn: { addDmg: 0 },
});
fs.mkdirSync(path.join(DATA, 'tarot'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'tarot', 'rooms.json'), JSON.stringify({
    'group:OLD01': seedRoom(Date.now() - 5 * 3600e3, '老房间'),
    'group:NEW01': seedRoom(Date.now() - 60e3, '新房间'),
}, null, 2));

const child = spawn(process.execPath, [path.join(here, 'server', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), TAROT_DATA: DATA, DEV: '1', BOT_DELAY_MS: '0' },
    stdio: 'ignore',
});

try {
    if (!await waitHealth()) throw new Error('服务器没起来');
    await run();
} catch (err) {
    console.error('💥 验证中断:', err?.message ?? err);
    fail++;
} finally {
    child.kill();
    fs.rmSync(DATA, { recursive: true, force: true });
    console.log(`\n${fail === 0 ? '🎉' : '⚠️'} 通过 ${pass} 项，失败 ${fail} 项`);
    process.exit(fail === 0 ? 0 : 1);
}

async function run() {
    const meta = await api('/api/meta');

    section('元数据');
    ok(meta.majors?.length === 22, '22 张大阿卡纳');
    ok(meta.selectable?.length === 16, '16 个可选角色（含 demo 圣胎；恶魔/天使/堕落天使不可选）');
    ok(Object.keys(meta.cards ?? {}).length === 19, '卡牌表完整（5 基础 + 10 特殊 + 4 直觉）');
    ok(Object.keys(meta.statuses ?? {}).length >= 13, '状态表完整');
    ok((meta.maps ?? []).length === 2 && meta.maps.every((m) => m.stages.length === 3),
        'PvE 地图：港口与失时钟楼（各 3 个阶段）');
    ok((meta.awakenable ?? []).length === 14, '14 张可觉醒塔罗牌');
    const arcanaRoots = [path.join(here, 'arcana'), path.join(here, '..', 'arcana')];
    const hasArcana = (slug) => arcanaRoots.some((dir) =>
        fs.existsSync(path.join(dir, 'med', `${slug}.webp`)) || fs.existsSync(path.join(dir, `${slug}.webp`)));
    const missing = meta.majors.filter((m) => !hasArcana(m.slug));
    ok(missing.length === 0, '22 张卡面素材齐全', missing.map((m) => m.slug).join(','));

    section('启动时回收过期房间');
    ok((await api('/api/state?code=OLD01')).status === 404, '5 小时没动静的房间启动时被回收');
    ok((await api('/api/state?code=NEW01')).status === 200, '刚活动过的房间保留');

    section('建房 / 加入');
    const a = await api('/api/create', { name: '阿甲' });
    ok(a.status === 200 && /^[A-Z0-9]{5}$/.test(a.code ?? ''), `建房成功（${a.code}）`, a.error);
    const code = a.code;
    const seats = [{ token: a.token, name: '阿甲' }];
    for (const name of ['阿乙', '阿丙', '阿丁']) {
        const j = await api('/api/join', { code, name });
        ok(j.status === 200 && j.token, `${name} 加入`);
        seats.push({ token: j.token, name });
    }
    const tokens = seats.map((s) => s.token);
    ok((await stateOf(code, tokens[0])).players.length === 4, '房间 4 人');
    const over = await api('/api/join', { code, name: '阿戊' });
    ok(over.spectator === true, '满员后新来者自动观战');

    section('越权与错误路径');
    ok((await api('/api/join', { code: 'ZZZZZ', name: 'x' })).status === 404, '不存在的房间 → 404');
    ok((await api('/api/action', { code, token: 'bogus', args: ['a'] })).status === 403, '非玩家行动 → 403');
    ok((await api('/api/action', { code, token: tokens[0], args: ['panel'] })).status === 400, '危险子命令被白名单拦下');
    ok((await api('/api/restart', { code, token: tokens[0] })).status === 400, '未结束不能重开');

    section('开局与选角色顺序');
    const started = await act(code, tokens[0], ['start']);
    ok(started.state?.phase === 'char', '进入选角色阶段');
    const st0 = await stateOf(code, tokens[0]);
    const order = st0.charStage.order.map((o) => o.seat);
    ok(order.length === 4 && st0.charStage.waitingSeat === order[0], `后手先选（第一个是 ${st0.charStage.waitingName}）`);
    const notTurnSeat = order.find((s) => s !== st0.charStage.waitingSeat);
    const bad = await act(code, tokens[notTurnSeat - 1], ['char', 'clown']);
    ok(!!bad.notice && /轮到/.test(bad.notice), '未轮到者选角色被拒', bad.notice);
    ok((await act(code, tokens[0], ['a'])).notice === '现在不能使用大牌', '选角色阶段不能打大牌');

    const picks = ['clown', 'reader', 'brute', 'assassin'];
    for (const seat of order) {
        const r = await act(code, tokens[seat - 1], ['char', picks[seat - 1]]);
        ok(r.ok !== false, `第 ${seat} 顺位选 ${picks[seat - 1]}`, r.notice);
    }
    const afterChar = await stateOf(code, tokens[0]);
    ok(afterChar.phase === 'major', '全员选完自动进入大牌阶段');
    ok(afterChar.players.every((p) => p.charId), '全员有角色');
    ok(afterChar.major && afterChar.major.name, `抽出大牌：${afterChar.major?.name}`);
    ok(!!afterChar.major.upText && !!afterChar.major.revText, '大牌正逆位文案齐全');

    section('完整对局');
    const seen = new Set();
    let steps = 0;
    let ended = false;
    let wheelSeen = false;
    let turnInfoChecked = false;
    let guard = 0;
    while (guard++ < 1500) {
        const base = await stateOf(code, tokens[0]);
        if (!base) { ok(false, '状态丢失'); break; }
        if (base.phase === 'ended') { ended = true; break; }
        const seat = base.currentSeat;
        if (!seat) { ok(false, `阶段 ${base.phase} 没有当前玩家`); break; }
        const token = tokens[seat - 1];
        const s = await stateOf(code, token);
        const me = s.players[seat - 1];
        const ch = meta.characters.find((x) => x.id === me.charId);
        const skillType = me.passive === 'mimic' ? null : ch?.skill?.type;
        let r;

        if (s.phase === 'major') {
            seen.add(s.major?.name);
            const canSkill = ['both', 'transmute', 'divine', 'coin'].includes(skillType)
                && (s.priv?.skillCd ?? 0) === 0 && (skillType !== 'divine' || !s.priv?.usedOnce);
            if (canSkill && Math.random() < 0.6) {
                if (skillType === 'divine') {
                    await act(code, token, ['skill', '7']);
                    r = await act(code, token, ['skill', 'u']);
                } else {
                    r = await act(code, token, ['skill']);
                }
                ok(r.ok !== false || !!r.notice, `技能可用（${skillType}）`, r.notice);
            } else {
                r = await act(code, token, [Math.random() < 0.5 ? 'a' : 'r']);
            }
        } else if (s.phase === 'choice') {
            wheelSeen = true;
            r = await act(code, token, ['pick', String(1 + Math.floor(Math.random() * 3))]);
        } else if (s.phase === 'discard') {
            r = await act(code, token, s.pick?.kind === 'corrupt' ? ['sel', 'cancel'] : ['sel', 'done']);
        } else if (s.phase === 'target') {
            r = await act(code, token, ['t', 'cancel']);
        } else if (s.phase === 'suit') {
            r = await act(code, token, ['as', 'cancel']);
        } else if (s.phase === 'minor') {
            if (!turnInfoChecked) {
                ok(!!s.turnInfo, '出牌阶段能读到 出牌数 x/y', JSON.stringify(s.turnInfo));
                turnInfoChecked = true;
            }
            const info = s.turnInfo ?? { played: 0, limit: 99 };
            const canPlay = info.played < info.limit;
            const playable = Object.entries(me.hand)
                .filter(([id, n]) => n > 0 && meta.cards[id] && !meta.cards[id].unplayable)
                .map(([id]) => id);
            const zeroLeft = playable.filter((id) => meta.cards[id].noPlayCost);
            if (canPlay && playable.length) r = await act(code, token, ['p', playable[0], '1']);
            else if (!canPlay && zeroLeft.length) r = await act(code, token, ['p', zeroLeft[0], '1']);
            else r = await act(code, token, ['done']);
            if (r.notice) ok(false, `出牌阶段被拒：${r.notice}`);
        } else {
            ok(false, `出现未知阶段 ${s.phase}`);
            break;
        }
        if (r?.notice && !/冷却|还没有|没有|不足|无法|还未|只能/.test(r.notice)) {
            ok(false, `行动被拒：${r.notice}`);
            break;
        }
        steps++;
    }
    ok(ended, `对局跑到结束（${steps} 步）`);
    const end = await stateOf(code, tokens[0]);
    ok(end.players.filter((p) => p.alive).length <= 1, '结束时最多 1 人存活');
    ok(end.seat === undefined && end.phase === 'ended', '结束阶段正确');
    console.log(`     本局出现大牌 ${seen.size} 种，命运之轮${wheelSeen ? '已' : '未'}触发，胜者：${end.winner ?? '无'}`);

    section('重开');    const again = await api('/api/restart', { code, token: tokens[0] });
    ok(again.status === 200, '重开成功', again.error);
    const fresh = await stateOf(code, tokens[2]);
    ok(fresh.phase === 'waiting' && fresh.players.length === 4, '新局保留原班人马');
    ok(fresh.players.every((p) => !p.charId && p.hp === 100), '玩家状态已重置');
    ok((await api('/api/restart', { code, token: 'nobody' })).status === 403, '非玩家不能重开');

    section('房主踢人');
    {
        const k = await api('/api/create', { name: '房主' });
        const j2 = await api('/api/join', { code: k.code, name: '乙' });
        const j3 = await api('/api/join', { code: k.code, name: '丙' });
        const j4 = await api('/api/join', { code: k.code, name: '丁' });
        const KT = [k.token, j2.token, j3.token, j4.token];

        ok((await api('/api/kick', { code: k.code, token: j2.token, seat: 3 })).status === 403, '非房主不能踢人');
        ok((await api('/api/kick', { code: k.code, token: k.token, seat: 1 })).status === 400, '房主不能踢自己');
        ok((await api('/api/kick', { code: k.code, token: k.token, seat: 9 })).status === 400, '不存在的座位被拒绝');

        // 等待阶段：释放座位 + 被踢者变观战
        ok((await api('/api/kick', { code: k.code, token: k.token, seat: 4 })).status === 200, '等待阶段踢人成功');
        ok((await stateOf(k.code, k.token)).players.length === 3, '座位已释放');
        ok((await stateOf(k.code, j4.token)).isSpectator === true, '被踢的玩家变成观战');
        const back = await api('/api/join', { code: k.code, name: '丁', token: j4.token });
        ok(back.status === 200 && !back.spectator, '被踢的人能用原 token 重新入座（满员前）');
        ok((await stateOf(k.code, k.token)).players.length === 4, '房间回到 4 人');

        // 选角色阶段踢掉「还没选的人」→ 其他人选完能正常开局
        await act(k.code, k.token, ['start']);
        let ks = await stateOf(k.code, k.token);
        const waitSeat = ks.charStage.waitingSeat;
        // 不能踢房主（seat 1），也别踢正在选的那个
        const kickSeat = ks.charStage.order.map((o) => o.seat).find((s) => s !== 1 && s !== waitSeat) ?? 2;
        await api('/api/kick', { code: k.code, token: k.token, seat: kickSeat });
        const seatTokens = [...KT];
        seatTokens.splice(kickSeat - 1, 1);          // 座位会前移，重新映射 token
        ks = await stateOf(k.code, k.token);
        ok(ks.players.length === 3, '选角色阶段踢人：座位被移除');
        for (const o of ks.charStage?.order ?? []) {
            if (ks.players[o.seat - 1]?.charId) continue;
            await act(k.code, seatTokens[o.seat - 1], ['char', 'clown']);
        }
        ks = await stateOf(k.code, k.token);
        ok(ks.phase === 'major' || ks.phase === 'minor', `剩下的玩家选完后正常开局（${ks.phase}）`);

        // 对局中：踢掉非当前玩家 → 回合不变
        // 先让先手离开房主（命运之轮会先进入选择阶段，所以按阶段一路推进）
        let guard = 0;
        while (ks.currentSeat === 1 && guard++ < 10) {
            if (ks.phase === 'choice') await act(k.code, k.token, ['pick', '1']);
            else if (ks.phase === 'major') await act(k.code, k.token, ['a']);
            else if (ks.phase === 'discard') await act(k.code, k.token, ['sel', 'done']);
            else await act(k.code, k.token, ['done']);
            ks = await stateOf(k.code, k.token);
        }
        const curSeat = ks.currentSeat;
        const idleSeat = ks.players.find((p) => p.seat !== curSeat && p.seat !== 1 && p.alive)?.seat;
        if (idleSeat) {
            ok((await api('/api/kick', { code: k.code, token: k.token, seat: idleSeat })).status === 200,
                '对局中踢掉非当前玩家');
            ks = await stateOf(k.code, k.token);
            ok(ks.players[idleSeat - 1].alive === false, '被踢的玩家出局');
            ok(ks.currentSeat === curSeat, '回合没有被搅乱');
        }
        // 踢掉当前玩家 → 回合推进到下一个活着的人（当前玩家必须是别人，不能是房主自己）
        const curSeat2 = ks.currentSeat;
        if (curSeat2 && curSeat2 !== 1) {
            ok((await api('/api/kick', { code: k.code, token: k.token, seat: curSeat2 })).status === 200,
                '对局中踢掉当前玩家');
            ks = await stateOf(k.code, k.token);
            ok(ks.phase === 'ended' || ks.currentSeat !== curSeat2, '踢掉当前玩家后回合继续推进');
        } else {
            ok(true, '（当前玩家是房主，跳过踢当前玩家）');
        }
    }

    section('房主踢人：只剩一人时结算');
    {
        const k = await api('/api/create', { name: '独苗' });
        await api('/api/join', { code: k.code, name: '陪跑' });
        await act(k.code, k.token, ['start']);
        const ks = await stateOf(k.code, k.token);
        const seat = ks.charStage.order.find((o) => o.seat !== 1)?.seat ?? 2;
        await api('/api/kick', { code: k.code, token: k.token, seat });
        const after = await stateOf(k.code, k.token);
        ok(after.phase === 'ended' && after.winner === '独苗',
            `踢到只剩房主 → 直接结算（${after.phase} / ${after.winner}）`);
    }

    section('SSE 实时推送');
    const events = await collectEvents(code, tokens[0], async () => {
        await act(code, tokens[0], ['start']);
    });
    ok(events.some((e) => e.event === 'hello' && e.data.state?.code === code), '连上就收到 hello + 全量状态');
    ok(events.some((e) => e.event === 'state' && e.data.state?.phase === 'char'), '有人开局后推送新状态');
    ok(events.some((e) => e.event === 'log'), '战报同步推送');

    await botSuite();
    await pveSuite();
}

/* ---------------- 人机 ---------------- */
async function botSuite() {
    section('人机对战');
    const normal = await playVsBot('normal');
    ok(normal.ok, `单机练习直接开局（${normal.code}）`, normal.error);
    ok(normal.gameOver, `和普通机器人打完整局（${normal.phase}，胜者 ${normal.winner ?? '—'}）`);

    const hard = await playVsBot('hard');
    ok(hard.ok && hard.botLevel === 'hard', `单机练习能指定困难难度（${hard.botLevel}）`);
    ok(hard.gameOver, `和困难机器人打完整局（${hard.phase}，胜者 ${hard.winner ?? '—'}）`);
    ok(hard.botPicked, '困难机器人也自己选了角色');
    // 回归：困难档曾因为状态里没有 openid、查不到自己，导致每个候选都返回 -1e9 → 永远不出牌
    ok(hard.botPlays >= 3, `困难人机会主动出牌（${hard.botPlays} 次）`);

    // 重开要保留人机难度
    const again = await api('/api/restart', { code: hard.code, token: hard.token });
    ok(again.status === 200 && again.state?.botLevel === 'hard', `重开后仍是困难人机（${again.state?.botLevel}）`);

    // 权限：非房主 / 非等待阶段 / 非法难度
    const r = await api('/api/create', { name: '房主' });
    ok((await api('/api/bot', { code: r.code, token: 'bogus' })).status === 403, '非房主加人机 → 403');
    await api('/api/join', { code: r.code, name: '二号' });
    await act(r.code, r.token, ['start']);
    ok((await api('/api/bot', { code: r.code, token: r.token })).status === 400, '开局后加人机 → 400');

    const r2 = await api('/api/create', { name: '房主2' });
    const add = await api('/api/bot', { code: r2.code, token: r2.token, difficulty: 'hard' });
    ok(add.status === 200, '等待阶段房主可以加人机');
    ok((await stateOf(r2.code, r2.token)).botLevel === 'hard', '人机难度写进了房间状态');
    const addBad = await api('/api/bot', { code: r2.code, token: r2.token, difficulty: 'wtf' });
    ok(addBad.status === 400, '同名房间只能有一个机器人');
}

/** 开局 → 陪打 → 返回结果；同时统计机器人每次行动的耗时 */
async function playVsBot(level) {
    const sol = await api('/api/solo', { name: `陪练-${level}`, difficulty: level });
    if (sol.status !== 200 || !sol.code) return { ok: false, error: sol.error, gameOver: false };
    const code = sol.code;
    const tok = sol.token;
    let g = sol.state;

    for (let i = 0; i < 120; i++) {
        g = await stateOf(code, tok);
        if (g.phase !== 'char') break;
        if (g.charStage?.isMyPick) await act(code, tok, ['char', 'clown']);
        await sleep(40);
    }
    const botPicked = !!g.players?.find((p) => p.isBot)?.charId;

    const started = Date.now();
    let botTurns = 0;
    let prevSeat = null;
    let gameOver = false;
    for (let i = 0; i < 2000; i++) {
        g = await stateOf(code, tok);
        if (g.phase === 'ended') { gameOver = true; break; }
        if (g.phase === 'char') { await sleep(40); continue; }
        if (g.currentSeat === g.you.seat) {
            if (g.phase === 'major') await act(code, tok, ['a']);
            else if (g.phase === 'choice') await act(code, tok, ['pick', '1']);
            else if (g.phase === 'discard') await act(code, tok, ['sel', 'done']);
            else if (g.phase === 'target') await act(code, tok, ['t', 'cancel']);
            else if (g.phase === 'suit') await act(code, tok, ['as', 'cancel']);
            else await act(code, tok, ['done']);
        } else {
            if (prevSeat !== g.currentSeat) { botTurns++; prevSeat = g.currentSeat; }
            await sleep(30);
        }
    }
    const elapsed = Date.now() - started;
    const lastLog = (await api(`/api/state?code=${code}&token=${tok}`)).log ?? [];
    const botPlays = lastLog.filter((l) => String(l.text ?? l).includes('命运人偶 打出')).length;
    return {
        ok: true, code, token: tok, botLevel: g.botLevel, botPicked, gameOver,
        phase: g.phase, winner: g.winner ?? null, botPlays,
        msPerTick: botTurns ? elapsed / botTurns : 0,
    };
}

/* ---------------- PvE ---------------- */
async function pveSuite() {
    const meta = await api('/api/meta');
    section('PvE：单人 + 人机');
    const sol = await api('/api/solo', { name: '船长', mode: 'pve', map: 'harbor', difficulty: 'normal', bots: 2 });
    ok(sol.status === 200 && !!sol.code, 'PvE 单机建房成功', sol.error);
    if (!sol.code) return;
    const code = sol.code;
    const tok = sol.token;
    let g = sol.state;
    ok(g.mode === 'pve' && g.map?.id === 'harbor', '模式与地图正确');
    ok(g.players.length === 3 && g.players.filter((p) => p.isBot).length === 2, '2 个人机入座');
    ok(g.phase === 'char', 'PvE 单人直接进入选角色');

    // 选角色（人机会自己选）
    for (let i = 0; i < 60 && g.phase === 'char'; i++) {
        if (g.charStage?.isMyPick) await act(code, tok, ['char', 'paladin']);
        await sleep(35);
        g = await stateOf(code, tok);
    }
    ok(['major', 'minor', 'choice', 'target', 'suit', 'discard'].includes(g.phase), `开局进入战斗（${g.phase}）`);
    ok(g.players.every((p) => p.charId), '全员选完角色');
    ok(g.foes?.length === 1 && g.foes[0].alive, '第一战怪物已生成');
    ok(g.foes[0].maxHp > 56, `怪物血量随人数放大（${g.foes[0].maxHp}）`);
    ok(g.map.stages.some((s) => s.boss), '地图带 Boss 信息');

    let awakenSeen = 0;
    const stagesSeen = new Set();
    let ended = false;
    for (let i = 0; i < 15000; i++) {
        g = await stateOf(code, tok);
        if (g.phase === 'ended') { ended = true; break; }
        if (g.pve) stagesSeen.add(g.pve.stageIndex);
        if (g.phase === 'char') { await sleep(30); continue; }
        if (g.phase === 'awaken') {
            if (g.awaken?.isMine) {
                awakenSeen++;
                const id = g.awaken.options[0]?.id;
                const r = await act(code, tok, ['awk', String(id)]);
                if (r.notice) ok(false, `觉醒投票被拒：${r.notice}`);
            }
            await sleep(30);
            continue;
        }
        if (g.pick?.isMine) {
            let r;
            if (g.phase === 'target') {
                const seat = g.pick.kind === 'purge' && g.pick.side === 'enemy'
                    ? (g.pick.options?.[0]?.seat ?? 1) : g.you.seat;
                r = await act(code, tok, ['t', String(seat)]);
            } else if (g.phase === 'suit') {
                r = await act(code, tok, ['as', 'sword']);
            } else if (g.pick.kind === 'corrupt') {
                const card = Object.keys(g.you.hand ?? {}).find((id) => (g.you.hand[id] ?? 0) > 0);
                r = card ? await act(code, tok, ['sel', card, '1']) : await act(code, tok, ['sel', 'cancel']);
            } else {
                r = await act(code, tok, ['sel', 'done']);
            }
            if (r.notice) ok(false, `${g.phase} 选择被拒：${r.notice}`);
            continue;
        }
        if (g.currentSeat === g.you?.seat) {
            if (g.phase === 'major') await act(code, tok, ['a']);
            else if (g.phase === 'choice') await act(code, tok, ['pick', '1']);
            else if (g.phase === 'minor') {
                const info = g.turnInfo ?? { played: 0, limit: 0 };
                const me = g.players[g.you.seat - 1];
                const pick = Object.entries(me.hand)
                    .find(([id, n]) => n > 0 && !meta.cards[id]?.unplayable);
                if (info.played < info.limit && pick) await act(code, tok, ['p', pick[0], '1']);
                else await act(code, tok, ['done']);
            }
            continue;
        }
        await sleep(15);
    }
    ok(ended, 'PvE 一局跑到结束');
    const end = await stateOf(code, tok);
    ok(!!end.pve, '结束状态带 PvE 信息');
    ok(stagesSeen.size >= 2, `经历了 ${stagesSeen.size} 个阶段（${[...stagesSeen].map((i) => i + 1).join('→')}）`);
    ok(Array.isArray(end.pve.ranking) && end.pve.ranking.length === 3, '结算排行包含 3 人');
    ok(end.pve.ranking.every((r) => typeof r.score === 'number' && r.score >= 0), '排行综合分有效');
    ok(end.pve.awakened.length >= 1,
        `至少觉醒过一次（${end.pve.awakened.map((a) => a.name).join('、')}，投票 ${awakenSeen} 次）`);
    console.log(`     PvE 结果：${end.pve.won ? '通关' : '失败'} · 打到第 ${end.pve.stageIndex + 1}/${end.pve.stageTotal} 战`);

    section('PvE：重开保留模式');
    const again = await api('/api/restart', { code, token: tok });
    ok(again.status === 200 && again.state?.mode === 'pve' && again.state?.map?.id === 'harbor',
        '重开还是港口 PvE');

    section('PvE：失时钟楼（双怪 + 4 选 1 觉醒）');
    const ct = await api('/api/solo', { name: '钟表匠', mode: 'pve', map: 'clocktower', difficulty: 'normal', bots: 2 });
    ok(ct.status === 200 && ct.state?.mode === 'pve' && ct.state?.map?.id === 'clocktower', '失时钟楼单人+人机建房成功');
    const ctCode = ct.code;
    const ctTok = ct.token;
    for (let i = 0; i < 60; i++) {
        const g = await stateOf(ctCode, ctTok);
        if (g.phase !== 'char') break;
        if (g.charStage?.isMyPick) await act(ctCode, ctTok, ['char', 'paladin']);
        else await sleep(20);
    }
    const ctStart = await stateOf(ctCode, ctTok);
    ok(ctStart.foes?.length === 2 && ctStart.foes[0].id === 'bellguard' && ctStart.foes[1].id === 'tuner',
        '失时钟楼第 1 战生成双怪（青铜钟卫 + 发条调音师）');
    // 切换集火目标到 2 号怪
    const sw = await act(ctCode, ctTok, ['target', '2']);
    ok(sw.status === 200 && sw.state?.pve?.target === 1, '网页端可切换集火目标到第 2 只怪');
    let ctAwkFour = null;
    let ctEnded = false;
    for (let step = 0; step < 15000; step++) {
        const g = await stateOf(ctCode, ctTok);
        if (!g) break;
        if (g.phase === 'ended') { ctEnded = true; break; }
        if (g.phase === 'awaken') {
            if (ctAwkFour == null) ctAwkFour = g.awaken?.options?.length ?? 0;
            if (g.awaken?.isMine) await act(ctCode, ctTok, ['awk', String(g.awaken.options[0].id)]);
            await sleep(20);
            continue;
        }
        if (g.pick?.isMine) {
            if (g.phase === 'target') {
                const seat = g.pick.kind === 'purge' && g.pick.side === 'enemy'
                    ? (g.pick.options?.[0]?.seat ?? 1) : g.you.seat;
                await act(ctCode, ctTok, ['t', String(seat)]);
            } else if (g.phase === 'suit') {
                await act(ctCode, ctTok, ['as', 'sword']);
            } else if (g.pick.kind === 'corrupt') {
                const myHand = g.players[g.you.seat - 1]?.hand ?? {};
                const card = Object.keys(myHand).find((id) => (myHand[id] ?? 0) > 0);
                await act(ctCode, ctTok, card ? ['sel', card, '1'] : ['sel', 'cancel']);
            } else {
                await act(ctCode, ctTok, ['sel', 'done']);
            }
            continue;
        }
        if (g.currentSeat === g.you?.seat) {
            if (g.phase === 'major') await act(ctCode, ctTok, ['a']);
            else if (g.phase === 'choice') await act(ctCode, ctTok, ['pick', '1']);
            else if (g.phase === 'minor') {
                const info = g.turnInfo ?? { played: 0, limit: 0 };
                const me = g.players[g.you.seat - 1];
                const pickCard = Object.entries(me.hand)
                    .find(([id, n]) => n > 0 && !meta.cards[id]?.unplayable);
                if (info.played < info.limit && pickCard) await act(ctCode, ctTok, ['p', pickCard[0], '1']);
                else await act(ctCode, ctTok, ['done']);
            }
            continue;
        }
        await sleep(15);
    }
    ok(ctEnded, '失时钟楼整局跑到结束（无卡死）');
    ok(ctAwkFour === null || ctAwkFour === 4, `觉醒投票固定 4 张候选（本次 ${ctAwkFour ?? '未触发'}）`);
    const ctAgain = await api('/api/restart', { code: ctCode, token: ctTok });
    ok(ctAgain.status === 200 && ctAgain.state?.map?.id === 'clocktower', '失时钟楼重开后保留地图选择');

    section('PvE：多人机 / 房间');
    const r = await api('/api/create', { name: '码头工头', mode: 'pve', map: 'harbor' });
    ok(r.status === 200 && r.state?.mode === 'pve', '创建 PvE 房间');
    ok((await api('/api/bot', { code: r.code, token: r.token, difficulty: 'hard' })).status === 200,
        'PvE 房主可以加第 1 个人机');
    ok((await api('/api/bot', { code: r.code, token: r.token, difficulty: 'hard' })).status === 200,
        'PvE 可以加第 2 个人机');
    ok((await api('/api/bot', { code: r.code, token: r.token, difficulty: 'hard' })).status === 200,
        'PvE 可以加第 3 个人机');
    ok((await api('/api/bot', { code: r.code, token: r.token, difficulty: 'hard' })).status === 400,
        '人机满 3 个后拒绝');

    section('新手互动教学局（PvP & PvE 完整流程）');
    // 1. PvP 互动教学
    const tp = await api('/api/tutorial', { name: '新学员', mode: 'pvp' });
    ok(tp.status === 200 && tp.state?.mode === 'pvp' && tp.state?.tutorial?.mode === 'pvp'
        && tp.state?.tutorial?.step === 1 && tp.state?.major?.id === 1,
        'PvP 互动教学建房直接进入第 1 步（魔术师大牌）');
    const tp1 = await act(tp.code, tp.token, ['a']); // 魔术师正位：四花色各 +1
    ok(tp1.status === 200 && tp1.state?.phase === 'minor' && tp1.state?.tutorial?.step === 2,
        'PvP 教学第 1 步完成 → 推进到第 2 步（星币出牌）');
    const tp2 = await act(tp.code, tp.token, ['p', 'coin', '2']); // 连出 2 张星币，自动攻击结束回合
    ok(tp2.status === 200, 'PvP 教学连出 2 张星币');
    // 等教学木偶完成回合（节制 +8 格挡 + 权杖 +3 格挡）
    let tpR2 = null;
    for (let i = 0; i < 60; i++) {
        const g = await stateOf(tp.code, tp.token);
        if (g.round >= 2 && g.phase === 'major' && g.currentSeat === 1) { tpR2 = g; break; }
        await sleep(20);
    }
    ok(!!tpR2 && tpR2.major?.id === 11 && tpR2.players[1].shield > 0 && tpR2.tutorial?.step === 4,
        'PvP 教学第 2 回合抽到正义且对手带有格挡（进入第 4 步破盾教学）');
    const tp4 = await act(tp.code, tp.token, ['r']); // 正义逆位清盾挂罪孽
    ok(tp4.status === 200 && tp4.state?.players?.[1]?.shield === 0 && tp4.state?.tutorial?.step === 5,
        'PvP 教学正义逆位清空对手格挡并进入第 5 步');
    await act(tp.code, tp.token, ['skill']); // 小丑戏谑 +1 出牌（上限 3）
    await act(tp.code, tp.token, ['p', 'coin', '1']); // 成长后星币 3+1(罪孽)=4 伤
    await act(tp.code, tp.token, ['p', 'sword', '2']); // 2 剑自动攻击 8 伤，斩杀剩余 7 血
    const tpEnd = await stateOf(tp.code, tp.token);
    ok(tpEnd.phase === 'ended' && tpEnd.tutorial?.done === true,
        'PvP 互动教学顺利通关并展示完成状态');
    const tpLeave = await api('/api/leave', { code: tp.code, token: tp.token });
    ok(tpLeave.status === 200, '教学局结束后可干净退出并销毁房间');

    // 2. PvE 互动教学（双怪切集火 → 单体晕 → 圣骑士嘲讽技能 → 切队友支援并连出圣杯 → 跨回合不回退 → 觉醒投票 → Boss 破招直通结局）
    const te = await api('/api/tutorial', { name: '冒险新手', mode: 'pve' });
    ok(te.status === 200 && te.state?.mode === 'pve' && te.state?.tutorial?.mode === 'pve'
        && te.state?.tutorial?.step === 1 && te.state?.tutorial?.total === 7 && te.state?.foes?.length === 2,
        'PvE 互动教学建房直接进入双怪第 1 步（共 7 步）');
    const logLenBeforeTarget = te.log?.length ?? 0;
    const te1 = await act(te.code, te.token, ['target', '2']);
    ok(te1.status === 200 && te1.state?.pve?.target === 1 && te1.state?.tutorial?.step === 2,
        'PvE 教学点击 2 号怪切集火 → 推进到第 2 步');
    const stAfterTarget = await api(`/api/state?code=${te.code}&token=${te.token}`);
    ok((stAfterTarget.log?.length ?? 0) === logLenBeforeTarget,
        '切换集火目标不往战报刷屏');
    const te2 = await act(te.code, te.token, ['a']); // 战车正位：只晕 2 号怪！
    ok(te2.status === 200
        && !te2.state.foes[0].statuses.some((s) => s.key === 'stun')
        && te2.state.foes[1].statuses.some((s) => s.key === 'stun')
        && te2.state.tutorial?.step === 3 && te2.state.tutorial?.highlight === 'skill',
        'PvE 教学战车正位仅晕眩 2 号怪并推进到第 3 步（技能嘲讽引导）');
    // 提前乱点队友又点回自己，不应跳过第 4 步的切换支援目标任务
    await act(te.code, te.token, ['ally', '2']);
    await act(te.code, te.token, ['ally', '1']);
    const te3 = await act(te.code, te.token, ['skill']); // 圣骑士主动技「嘲讽」
    ok(te3.status === 200 && te3.state?.players?.[0]?.shield >= 10
        && te3.state?.tutorial?.step === 4 && te3.state?.tutorial?.highlight === 'ally-2',
        'PvE 教学提前切过队友又切回自己不会跳过第 4 步，放完「嘲讽」后仍引导切换支援目标');
    const te4 = await act(te.code, te.token, ['ally', '2']);
    ok(te4.status === 200 && te4.state?.players?.[0]?.allySeat === 2 && te4.state?.tutorial?.step === 5,
        'PvE 教学切换支援目标到队友 → 推进到第 5 步（给队友回血）');
    const hpBefore = te4.state.players[1].hp;
    const te5 = await act(te.code, te.token, ['p', 'cup', '2']); // 连出 2 张圣杯直接奶队友，不弹选人
    ok(te5.status === 200 && te5.state?.players?.[1]?.hp === hpBefore + 4,
        `PvE 教学连出 2 张圣杯直接给队友回 4 血（${hpBefore} → ${te5.state?.players?.[1]?.hp}）`);
    // 跑完第 1 战 → 觉醒投票 → 教学 Boss 蓄力破招 → 通关（并验证步骤单调不回退 & 仅 1 次觉醒）
    let awakenCount = 0;
    let inAwaken = false;
    let regressed = false;
    let maxStep = 5;
    let sawBossCharge = false;
    let sawBossBroken = false;
    let bossSummoned = false;
    let teEnded = false;
    for (let step = 0; step < 300; step++) {
        const g = await stateOf(te.code, te.token);
        if (!g) break;
        const curTutStep = g.tutorial?.step ?? maxStep;
        if (curTutStep < maxStep) regressed = true;
        if (curTutStep > maxStep) maxStep = curTutStep;
        if (g.phase === 'ended') { teEnded = true; break; }
        if (g.phase === 'awaken') {
            if (!inAwaken) { awakenCount++; inAwaken = true; }
            if (g.awaken?.isMine) await act(te.code, te.token, ['awk', String(g.awaken.options[0].id)]);
            await sleep(20);
            continue;
        }
        inAwaken = false;
        if (g.pve?.stageIndex === 2) {
            if ((g.foes ?? []).length > 1) bossSummoned = true;
            if (g.foes?.[0]?.intent?.charging) sawBossCharge = true;
            if (g.foes?.[0]?.intent?.broken) sawBossBroken = true;
        }
        if (g.currentSeat === 1) {
            if (g.phase === 'major') {
                await act(te.code, te.token, [g.pve?.stageIndex === 2 ? 'r' : 'a']);
            } else if (g.phase === 'minor') {
                const me = g.players[0];
                const info = g.turnInfo ?? { played: 0, limit: 0 };
                if (info.played < info.limit && (me.hand.coin ?? 0) > 0) await act(te.code, te.token, ['p', 'coin', '1']);
                else if (info.played < info.limit && (me.hand.sword ?? 0) > 0) await act(te.code, te.token, ['p', 'sword', '1']);
                else await act(te.code, te.token, ['done']);
            } else if (g.phase === 'choice') {
                await act(te.code, te.token, ['pick', '1']);
            } else if (g.phase === 'discard') {
                await act(te.code, te.token, ['sel', 'done']);
            } else if (g.phase === 'target') {
                await act(te.code, te.token, ['t', '1']);
            } else if (g.phase === 'suit') {
                await act(te.code, te.token, ['as', 'coin']);
            }
            continue;
        }
        await sleep(20);
    }
    const teEnd = await stateOf(te.code, te.token);
    ok(!regressed, 'PvE 教学步骤严格单调前进，下回合抽新大牌绝不回退到旧步骤');
    ok(awakenCount === 1, `PvE 教学仅触发 1 次觉醒投票（实际 ${awakenCount} 次）`);
    ok(!bossSummoned, '教学 Boss 不召唤额外小怪，击败 Boss 立刻结束');
    ok(sawBossCharge && sawBossBroken, 'PvE 教学演示了司时巨钟蓄力并成功破盾触发齿轮卡死');
    ok(teEnded && teEnd.pve?.won && teEnd.tutorial?.done === true, 'PvE 互动教学顺利通关');
    await api('/api/leave', { code: te.code, token: te.token });

    section('安全与静态优化回归');
    // 1. 畸形请求路径与非法的 Host 头不会导致服务器崩溃
    const badReq = await new Promise((resolve) => {
        const req = http.request({
            hostname: '127.0.0.1', port: PORT, path: '/%E0%A4%A',
            method: 'GET', headers: { Host: 'bad host name:99999' },
        }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', () => resolve(-1));
        req.end();
    });
    ok(badReq === 400 || badReq === 403, `畸形请求安全拦截（HTTP ${badReq}）`);
    const healthAfter = await api('/health');
    ok(healthAfter.status === 200 && healthAfter.ok === true, '畸形请求后服务依然健康');

    // 2. 禁止伪造人机 token 调用 join/leave/restart
    ok((await api('/api/join', { code: r.code, name: '冒充者', token: `bot-${r.code}` })).status === 403,
        '禁止用 bot- 前缀 token 加入房间');
    ok((await api('/api/leave', { code: r.code, token: `bot-${r.code}` })).status === 403,
        '禁止用 bot- 前缀 token 踢走人机');
    ok((await api('/api/restart', { code: r.code, token: `bot-${r.code}` })).status === 403,
        '禁止用 bot- 前缀 token 重开房间');

    // 3. 静态资源 gzip + ETag / 304 + 缩略图目录可用
    const jsRes = await new Promise((resolve) => {
        http.get(`${BASE}/app.js`, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode, enc: res.headers['content-encoding'], etag: res.headers.etag }));
        });
    });
    ok(jsRes.status === 200 && jsRes.enc === 'gzip' && !!jsRes.etag, '静态 JS 支持 gzip 与 ETag');
    const notMod = await new Promise((resolve) => {
        http.get(`${BASE}/app.js`, { headers: { 'If-None-Match': jsRes.etag } }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        });
    });
    ok(notMod === 304, '静态资源命中 ETag 返回 304');
    const thumbStatus = await new Promise((resolve) => {
        http.get(`${BASE}/arcana/thumb/00-the-fool.webp`, (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode, ct: res.headers['content-type'] }));
        });
    });
    ok(thumbStatus.status === 200 && thumbStatus.ct === 'image/webp', '缩略图 /arcana/thumb/*.webp 可正常访问');
}

/** 打开 SSE，跑一下 trigger，然后收集 1.6 秒内的事件 */
function collectEvents(code, token, trigger) {
    return new Promise((resolve) => {
        const events = [];
        const req = http.get(`${BASE}/api/events?code=${code}&token=${token}`, (res) => {
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                buf += chunk;
                let i;
                while ((i = buf.indexOf('\n\n')) >= 0) {
                    const block = buf.slice(0, i);
                    buf = buf.slice(i + 2);
                    let event = 'message';
                    const dataLines = [];
                    for (const line of block.split('\n')) {
                        if (line.startsWith('event:')) event = line.slice(6).trim();
                        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
                    }
                    if (!dataLines.length) continue;
                    try { events.push({ event, data: JSON.parse(dataLines.join('\n')) }); } catch { /* ignore */ }
                }
            });
        });
        setTimeout(() => { trigger().catch(() => {}); }, 150);
        setTimeout(() => { req.destroy(); resolve(events); }, 1600);
    });
}
