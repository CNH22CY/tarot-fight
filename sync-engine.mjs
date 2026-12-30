/**
 * 把 ../qqbot-tarot 的引擎原样同步过来（改完 QQ 版以后跑一下）
 *   node sync-engine.mjs
 *
 * 网页版不改引擎，所以同步 = 覆盖两个文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'qqbot-tarot');
const dst = path.join(here, 'server', 'engine');

const files = [
    'tarot.js', 'tarot-data.js', 'tarot-hooks.js',
    'tarot-pve.js', 'tarot-render.js', 'tarot-media.js',
];
let changed = 0;

for (const f of files) {
    const from = path.join(src, f);
    const to = path.join(dst, f);
    if (!fs.existsSync(from)) {
        console.error(`✗ 找不到 ${from}`);
        process.exitCode = 1;
        continue;
    }
    const a = fs.existsSync(to) ? fs.readFileSync(to, 'utf8') : null;
    const b = fs.readFileSync(from, 'utf8');
    if (a === b) {
        console.log(`= ${f} 已是最新`);
        continue;
    }
    fs.writeFileSync(to, b);
    changed++;
    console.log(`✓ ${f} 已更新`);
}

console.log(changed ? '\n同步完成，重启服务器生效。' : '\n没有变化。');
