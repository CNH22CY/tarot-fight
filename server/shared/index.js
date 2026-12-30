/**
 * 桩模块：qqbot-tarot 的 tarot.js 有个统一导出的 `sendMarkdownChunked` 导入，
 * 但那份文件实际是走 cmdCtx.bot.sendMarkdown 发送的，这个导入从未被调用。
 * 网页版不需要 QQ 的分段发送，留个空实现让引擎原样跑起来。
 */
export function sendMarkdownChunked() {}
export default { sendMarkdownChunked };
