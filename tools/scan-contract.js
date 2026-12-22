// 取码子进程的共享时间契约（U01）：父进程 bind-wizard.js 与子进程 tools/mac-scan.js 共用。
// 只导出数字常量；不 require 任何项目文件，也不做 I/O。
//
// ── 父侧契约（bind-wizard.streamScan / 任何拉起 tools/get-bind-code.js 的调用者）──
// 1. 时间预算：macOS 取码可能要等用户输入管理员密码。父侧总超时用 SCAN_TIMEOUT_MS
//    （300000ms = 5 分钟），必须大于子侧一次提权的等待上限 ELEVATE_TIMEOUT_MS（240000ms），
//    并给磁盘探测、native/lldb 回退、启动/清理留出余量。禁止用 90s 之类的短固定值。
// 2. 进程组（POSIX：darwin/linux）：spawn 子进程时 detached:true，让子进程成为新进程组组长
//    （pgid === child.pid），父侧超时/关页/失败时用 process.kill(-child.pid, 'SIGTERM') 杀整组；
//    等 KILL_GRACE_MS（约 1.5s）后仍未退出，再 process.kill(-child.pid, 'SIGKILL')。
//    Windows 保持现状（child.kill()），detached:true 会新开控制台，不要开启。
//    安全 kill：只在 child.pid 是 >1 的整数、且该子进程尚未确认退出时发信号；只杀自己记录的
//    -child.pid 组，绝不 kill(-1)/kill(0)，也不要在 close 之后重杀（避免命中被复用的 pid）。
// 3. 子进程正常 close 时先 clearTimeout 并解绑 req.close 等监听；客户端断开/响应结束也要走同一套
//    terminate()，否则 osascript / lldb / 提权后的 node 会变孤儿。
// 4. 返回值：子进程 stdout 仍是单行 JSON {t,d,f,source}；stderr 只保留最终错误说明（人类可读）和
//    一行 KD_TOKEN_ERROR=<CODE>。父侧只认白名单，不透传任意 stderr 原文到浏览器。
// 5. UI 文案：需要输入管理员密码时，提示最长约 5 分钟。
//
// ── 子侧契约（tools/mac-scan.js，已按此实现）──
// 1. 单次提权调用 osascript/lldb 的等待上限 ELEVATE_TIMEOUT_MS；自动回退时用剩余总预算，保证在
//    SCAN_TIMEOUT_MS 之前返回（内部预留 SCAN_SAFETY_MARGIN_MS 给自己清理并输出）。
// 2. 自己的子进程在 POSIX 下也 detached:true 独立进程组，超时/失败/收到 SIGTERM·SIGINT·SIGHUP 时
//    先 SIGTERM 整组，KILL_GRACE_MS 后再 SIGKILL（已退出的不重杀）；提权后的 node 有自限时，
//    native helper 也能 --timeout-ms 自限时，尽量不会因父侧被强杀而残留 root 子进程。
// 3. 正常完成会清理 timer 与监听；子进程退出后不残留定时器。
// 4. 后端只由 --backend / KD_MAC_SCAN_BACKEND 决定（默认 auto = 磁盘 → native → lldb）。
'use strict';

const SCAN_TIMEOUT_MS = 300000;     // 父侧总超时（含用户输入管理员密码）
const ELEVATE_TIMEOUT_MS = 240000;  // 子侧单次提权等待上限（含用户输入密码）
const KILL_GRACE_MS = 1500;         // SIGTERM → SIGKILL 的等待间隔
// 子侧在父侧总死线前给自己留的收尾余量（启动/清理/写 stdout）；父侧可只读不用。
const SCAN_SAFETY_MARGIN_MS = 5000;

module.exports = {
  SCAN_TIMEOUT_MS,
  ELEVATE_TIMEOUT_MS,
  KILL_GRACE_MS,
  SCAN_SAFETY_MARGIN_MS,
};
