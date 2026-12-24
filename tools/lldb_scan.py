# lldb 内嵌命令：扫目标进程内存，只吐含 needle 的窗口。
# 与 tools/extract-token.ps1 同构 —— 本文件不含任何正则，提取与编码全在 card-core.js。
#
# 为什么用 lldb 而不是 ReadProcessMemory：macOS 没有等价 API，读他人内存要 task_for_pid，
# 必须 root；Apple 签名的 lldb 自带该权限，走它就不用给自己签名。
#
# 附加会把进程暂停，扫完必须 Detach，否则微信会一直卡住。

import lldb

NEEDLE = b"sunshine-run"
CHUNK = 4 << 20          # 4MB，与 ps1 的 -ChunkKB 4096 对齐
BUDGET = 2048 << 20      # 2GB，与 ps1 的 -MaxMB 2048 对齐
WINDOW = 400             # needle 前后各留多少字节

# 位图噪声里会把 needle 打散，也可能整块读不到；读失败就跳过这一块，不中止。
def _windows(data):
    out = bytearray()
    i = data.find(NEEDLE)
    while i >= 0:
        piece = data[max(0, i - WINDOW):i + WINDOW + len(NEEDLE)]
        # 只留可打印 ASCII：二进制垃圾会把下游正则绕晕
        out += bytes(c if 32 <= c < 127 else 46 for c in piece) + b"\n"
        i = data.find(NEEDLE, i + 1)
    return bytes(out)


def _scan(process, target):
    err = lldb.SBError()
    region = lldb.SBMemoryRegionInfo()
    addr = 0
    total = 0
    limit = 1 << 63
    while addr < limit and total < BUDGET:
        reg_err = process.GetMemoryRegionInfo(addr, region)
        if reg_err.Fail():
            break
        base = region.GetRegionBase()
        end = region.GetRegionEnd()
        if end <= addr:      # 防死循环，与 ps1 的 next <= cursor 一致
            break
        if region.IsReadable() and region.IsWritable():
            pos = base
            while pos < end:
                n = min(CHUNK, end - pos)
                data = process.ReadMemory(pos, n, err)
                if err.Success() and data:
                    total += len(data)
                    if NEEDLE in data:
                        yield _windows(data)
                pos += n
                if total >= BUDGET:
                    break
        addr = end


def kdscan(debugger, command, result, internal_dict):
    target = debugger.GetSelectedTarget()
    process = target.GetProcess()
    try:
        for chunk in _scan(process, target):
            if chunk:
                for line in chunk.decode("ascii", "replace").splitlines():
                    if line:
                        result.PutCString("[kd]" + line)
    finally:
        process.Detach()      # 无论如何都要恢复微信运行


def __lldb_init_module(debugger, internal_dict):
    debugger.HandleCommand("command script add -f lldb_scan.kdscan kdscan")