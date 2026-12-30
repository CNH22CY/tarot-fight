/**
 * 把 ../arcana 下压缩好的 thumb/ 与 med/ 卡面同步到 tarot-web/arcana/
 *   node sync-arcana.mjs
 *
 * 云端容器和 Git 仓库只带压缩版卡面（约 3.7 MB），不再依赖上级目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.join(here, '..', 'arcana');
const dstRoot = path.join(here, 'arcana');
const subdirs = ['thumb', 'med'];

let copied = 0;
let unchanged = 0;
let totalBytes = 0;

for (const sub of subdirs) {
    const srcDir = path.join(srcRoot, sub);
    const dstDir = path.join(dstRoot, sub);
    if (!fs.existsSync(srcDir)) {
        console.error(`✗ 找不到源目录 ${srcDir}`);
        process.exitCode = 1;
        continue;
    }
    fs.mkdirSync(dstDir, { recursive: true });
    const files = fs.readdirSync(srcDir).filter((f) => /\.(webp|png|jpe?g)$/i.test(f));
    for (const f of files) {
        const from = path.join(srcDir, f);
        const to = path.join(dstDir, f);
        const buf = fs.readFileSync(from);
        totalBytes += buf.length;
        if (fs.existsSync(to)) {
            const existing = fs.readFileSync(to);
            if (existing.equals(buf)) {
                unchanged++;
                continue;
            }
        }
        fs.writeFileSync(to, buf);
        copied++;
    }
}

const mb = (totalBytes / (1024 * 1024)).toFixed(2);
console.log(`卡面同步完成：新增/更新 ${copied} 个，未变化 ${unchanged} 个，共 ${mb} MB（tarot-web/arcana/）`);
