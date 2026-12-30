/**
 * 启动 Cloudflare 快速隧道，并把公网地址醒目地打出来。
 *
 *   node tunnel.mjs          # 一般由 start-public.cmd 调用
 *
 * 相比直接跑 cloudflared，这里多做几件事：
 *   - 让 cloudflared 把日志写到 data/cloudflared.log，从里面抓出
 *     https://xxxx.trycloudflare.com，单独打一个大横幅
 *   - 自动复制到剪贴板
 *   - 写进 data/public-url.txt，网页端会显示它、并用它生成分享链接
 *   - 隧道断开时把这个文件删掉，避免网页上留一个死链接
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const EXE = path.join(here, 'bin', 'cloudflared.exe');
const DATA = path.join(here, 'data');
const LOG = path.join(DATA, 'cloudflared.log');
const URL_FILE = path.join(DATA, 'public-url.txt');

const RESET = '\x1b[0m';
const GOLD = '\x1b[93m';
const GREEN = '\x1b[92m';
const DIM = '\x1b[2m';

if (!fs.existsSync(EXE)) {
    console.error(`\n  ✗ 找不到 ${EXE}`);
    console.error('    从 https://github.com/cloudflare/cloudflared/releases/latest 下载');
    console.error('    cloudflared-windows-amd64.exe，改名放到 bin\\cloudflared.exe\n');
    process.exit(1);
}

/* 先确认游戏服务器在跑 */
function portOpen() {
    return new Promise((resolve) => {
        const sock = net.connect({ host: '127.0.0.1', port: PORT });
        const done = (ok) => { sock.destroy(); resolve(ok); };
        sock.setTimeout(1500);
        sock.on('connect', () => done(true));
        sock.on('timeout', () => done(false));
        sock.on('error', () => done(false));
    });
}

if (!(await portOpen())) {
    console.error(`\n  ✗ 游戏服务器没在 ${PORT} 端口运行`);
    console.error('    先双击 start.cmd（或 node server\\server.js），再运行这个脚本\n');
    process.exit(1);
}

/* 清掉上一次的地址和日志 */
fs.mkdirSync(DATA, { recursive: true });
fs.rmSync(URL_FILE, { force: true });
fs.rmSync(LOG, { force: true });

console.log(`\n  正在向 Cloudflare 申请公网地址… ${DIM}（日志：data\\cloudflared.log）${RESET}`);

// 注意：日志走 --logfile，不用管道——有些环境（比如带沙箱的终端）不允许子进程管道
const child = spawn(EXE, [
    'tunnel', '--no-autoupdate', '--logfile', LOG, '--url', `http://127.0.0.1:${PORT}`,
], { stdio: 'ignore', windowsHide: false });

let announced = false;
let readPos = 0;
let exited = false;

function announce(url) {
    announced = true;
    try { fs.mkdirSync(DATA, { recursive: true }); } catch { /* ignore */ }
    try { fs.writeFileSync(URL_FILE, url + '\n'); } catch { /* ignore */ }

    let copied = false;
    try {
        const r = spawnSync('clip.exe', { input: url, stdio: ['pipe', 'ignore', 'ignore'] });
        copied = r.status === 0;
    } catch { /* ignore */ }

    console.log('');
    console.log('  ══════════════════════════════════════════════════════════');
    console.log('   公网地址（把这个发给朋友）');
    console.log('');
    console.log(`   ${GOLD}${url}${RESET}`);
    console.log('');
    console.log('  ══════════════════════════════════════════════════════════');
    console.log('');
    console.log(`  ${copied ? GREEN + '✓ 已复制到剪贴板，直接粘贴就行' + RESET : DIM + '（剪贴板复制失败，手动复制上面的地址）' + RESET}`);
    console.log(`  ${DIM}朋友打开这个地址 → 输房间码；或你在游戏里点「复制链接」直接发给他们${RESET}`);
    console.log(`  ${DIM}地址只在这个窗口开着时有效，关掉就失效；下次重新运行会换一个新地址${RESET}`);
    console.log('');
}

/** 轮询日志文件，抓地址 + 转出关键行 */
function pump() {
    let text;
    try { text = fs.readFileSync(LOG, 'utf8'); } catch { return; }
    if (text.length <= readPos) return;
    const fresh = text.slice(readPos);
    readPos = text.length;
    for (const line of fresh.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const m = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (m && !announced) { announce(m[0]); continue; }
        if (!announced) continue;
        if (/Registered tunnel connection|Unregistered|ERR|WRN|error|Retrying|failed/i.test(line)) {
            // --logfile 是 JSON 行，挑出 message 再打，别把整行 JSON 糊到屏幕上
            let msg = line;
            try {
                const j = JSON.parse(line);
                msg = `[${j.level ?? 'info'}] ${j.message ?? ''}${j.location ? `  (${j.location})` : ''}`;
            } catch {
                msg = line.replace(/^\S*Z\s+/, '');
            }
            console.log(`  ${DIM}${msg.trim()}${RESET}`);
        }
    }
}

const timer = setInterval(pump, 400);

function finish(code) {
    if (exited) return;
    exited = true;
    clearInterval(timer);
    try { fs.rmSync(URL_FILE, { force: true }); } catch { /* ignore */ }
    if (!announced) {
        console.log('\n  ✗ 隧道没能建立，cloudflared 日志最后几行：\n');
        try {
            const tail = fs.readFileSync(LOG, 'utf8').trim().split(/\r?\n/).slice(-8).join('\n');
            console.log(tail || '(没有日志)');
        } catch { console.log('(没有日志)'); }
        console.log(`\n  cloudflared 退出码：${code}\n`);
    } else {
        console.log('\n  隧道已断开，公网地址失效。需要的话重新运行一次。\n');
    }
    process.exit(code ?? 0);
}

child.on('exit', (code) => finish(code));
child.on('error', (err) => {
    console.error(`\n  ✗ 无法启动 cloudflared：${err.message}\n`);
    process.exit(1);
});

process.on('SIGINT', () => {
    console.log('\n  正在关闭隧道…');
    try { child.kill(); } catch { /* ignore */ }
    setTimeout(() => finish(0), 1200);
});
