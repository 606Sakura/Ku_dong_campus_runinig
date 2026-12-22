/*
 * kudong_mac_helper.c — 净室自研 macOS 取码 helper（arm64 + x86_64，可 lipo 成 universal）。
 *
 * 只读本机微信进程内存：proc_listpids / proc_name / proc_pidinfo 找 Weixin*、WeChat* 候选，
 * 按 RSS 升序取前 10 个；对每个候选 task_for_pid，再用 mach_vm_region + mach_vm_read_overwrite
 * 按 4 MiB 分块（块间重叠 needle 长度 - 1 字节）寻找 ASCII needle "sunshine-run"，对命中的
 * 前后 400 字节窗口跑 POSIX ERE 提取 t/d/f（带前缀优先，寻不到时与 card-core.grab 一样回退
 * 裸 UUID / 裸 dev_ 形态），最后拼成 {"t":"…","d":"…","f":"…"} 做标准 Base64。
 *
 * -q：stdout 只有一行 Base64 绑定码（末尾换行），不打印任何进度；非 quiet 时进度只写 stderr。
 * 不联网、不写文件、不改微信、不动剪贴板、不调用 pbcopy/popen（只依赖 libSystem）。
 * 不向 stdout 输出内存原文/token 明文（只有编码后的绑定码）。
 *
 * entitlements：调用方进程必须由 codesign 注入 com.apple.security.cs.debugger（见同目录
 * KudongMacHelper.entitlements；由 sign.sh 签名）。仍须 root 或系统弹管理员授权，见 README。
 *
 * 错误：stderr 先写中文说明，再写一行 KD_TOKEN_ERROR=<CODE>；退出码：
 *   0 成功；2 没找到微信进程；3 所有候选都拿不到 task port（权限/加固运行时）；
 *   5 附加成功但内存里没找到完整凭据；75 自限时到；70 内部错误；64 参数错误。
 *
 * 本文件为项目净室实现（MIT），没有复制站点二进制或反编译代码正文到项目资产；
 * 算法接口与站点工具同类仅因使用相同的公开 Mach/libproc API 与同一 needle/字段格式。
 */
#include <ctype.h>
#include <errno.h>
#include <libproc.h>
#include <mach/mach.h>
#include <mach/mach_vm.h>
#include <mach/vm_region.h>
#include <regex.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <time.h>
#include <unistd.h>

#define KD_NEEDLE "sunshine-run"
#define KD_NEEDLE_LEN 12
#define KD_CHUNK_BYTES ((mach_vm_size_t)4u * 1024u * 1024u)
#define KD_OVERLAP (KD_NEEDLE_LEN - 1)
#define KD_BUDGET_BYTES (2ULL * 1024ULL * 1024ULL * 1024ULL)
#define KD_WINDOW 400
#define KD_MAX_CANDIDATES 10
#define KD_MAX_PROCS 512
#define KD_DEFAULT_TIMEOUT_MS 230000.0

/* 与 card-core.js 同义：前三条带前缀；后两条仅在整轮扫描都没拿到带前缀值时兜底。 */
static const char *RE_TOKEN_PREF = "sunshine-run[[:space:]:]{0,6}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
static const char *RE_DEV_PREF = "sunshine-run-device-id[[:space:]:]{0,6}(dev_[0-9A-Za-z]{6,40})";
static const char *RE_FP_PREF = "sunshine-run-device-fp[[:space:]:]{0,6}([0-9a-f]{4,64})";
static const char *RE_TOKEN_BARE = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
static const char *RE_DEV_BARE = "(dev_[0-9A-Za-z]{6,40})";

static regex_t g_re_token_pref;
static regex_t g_re_dev_pref;
static regex_t g_re_fp_pref;
static regex_t g_re_token_bare;
static regex_t g_re_dev_bare;

static bool g_has_deadline = false;
static double g_deadline_ms = 0.0;

typedef struct {
  pid_t pid;
  uint64_t rss;
  char name[64];
} proc_cand_t;

typedef struct {
  char pref_t[64];
  char pref_d[64];
  char fp[80];
  char bare_t[64];
  char bare_d[64];
  bool have_pref_t;
  bool have_pref_d;
  bool have_fp;
  bool have_bare_t;
  bool have_bare_d;
} creds_t;

static double mono_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0.0;
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1000000.0;
}

static bool timed_out(void) {
  return g_has_deadline && mono_ms() >= g_deadline_ms;
}

static int fail_code(const char *code, const char *message, int exit_code) {
  if (message && *message) fprintf(stderr, "%s\n", message);
  fprintf(stderr, "KD_TOKEN_ERROR=%s\n", code);
  return exit_code;
}

static bool compile_regex(regex_t *re, const char *pattern) {
  return regcomp(re, pattern, REG_EXTENDED | REG_ICASE) == 0;
}

static bool compile_regexes(void) {
  return compile_regex(&g_re_token_pref, RE_TOKEN_PREF)
      && compile_regex(&g_re_dev_pref, RE_DEV_PREF)
      && compile_regex(&g_re_fp_pref, RE_FP_PREF)
      && compile_regex(&g_re_token_bare, RE_TOKEN_BARE)
      && compile_regex(&g_re_dev_bare, RE_DEV_BARE);
}

/* 取第 1 个捕获组；保留原文大小写（与 card-core 的 /i 正则一致），不写入超过 cap-1。 */
static bool first_group(const regex_t *re, const char *text, char *out, size_t cap) {
  regmatch_t m[2];
  if (!re || !text || !out || cap == 0) return false;
  out[0] = '\0';
  if (regexec(re, text, 2, m, 0) != 0) return false;
  if (m[1].rm_so < 0 || m[1].rm_eo <= m[1].rm_so) return false;
  size_t len = (size_t)(m[1].rm_eo - m[1].rm_so);
  if (len >= cap) len = cap - 1;
  memcpy(out, text + m[1].rm_so, len);
  out[len] = '\0';
  return len > 0;
}

static bool creds_complete_pref(const creds_t *c) {
  return c->have_pref_t && c->have_pref_d;
}

static bool creds_finalize(const creds_t *c, char *t, size_t tc, char *d, size_t dc, char *f, size_t fc) {
  const char *pt = c->have_pref_t ? c->pref_t : (c->have_bare_t ? c->bare_t : NULL);
  const char *pd = c->have_pref_d ? c->pref_d : (c->have_bare_d ? c->bare_d : NULL);
  if (!pt || !pd) return false;
  snprintf(t, tc, "%s", pt);
  snprintf(d, dc, "%s", pd);
  snprintf(f, fc, "%s", c->have_fp ? c->fp : "");
  return true;
}

/* 对一个 needle 命中点：取前后窗口，可打印 ASCII 1:1 保留、不可打印变 '.'，再跑正则。 */
static void offer_window(const unsigned char *buf, size_t n, size_t hit, creds_t *c) {
  size_t start = hit > (size_t)KD_WINDOW ? hit - (size_t)KD_WINDOW : 0;
  size_t end = hit + (size_t)KD_WINDOW + (size_t)KD_NEEDLE_LEN;
  if (end > n) end = n;
  if (end <= start) return;
  size_t wlen = end - start;
  char *w = (char *)malloc(wlen + 1);
  if (!w) return;
  for (size_t i = 0; i < wlen; i++) {
    unsigned char ch = buf[start + i];
    w[i] = (ch >= 32 && ch < 127) ? (char)ch : '.';
  }
  w[wlen] = '\0';

  if (!c->have_pref_t && first_group(&g_re_token_pref, w, c->pref_t, sizeof c->pref_t)) c->have_pref_t = true;
  if (!c->have_pref_d && first_group(&g_re_dev_pref, w, c->pref_d, sizeof c->pref_d)) c->have_pref_d = true;
  if (!c->have_fp && first_group(&g_re_fp_pref, w, c->fp, sizeof c->fp)) c->have_fp = true;
  if (!c->have_bare_t && first_group(&g_re_token_bare, w, c->bare_t, sizeof c->bare_t)) c->have_bare_t = true;
  if (!c->have_bare_d && first_group(&g_re_dev_bare, w, c->bare_d, sizeof c->bare_d)) c->have_bare_d = true;
  free(w);
}

/* 读一块区域：4 MiB 分块，块间重叠 KD_OVERLAP 字节，保证跨块 needle 必在下一块完整出现。
 * 返回 true 表示已拿齐带前缀的 t+d，可以提前结束。 */
static bool scan_region(task_t task, mach_vm_address_t base, mach_vm_size_t size,
                        unsigned char *buf, creds_t *creds, uint64_t *budget) {
  mach_vm_address_t pos = base;
  mach_vm_size_t remaining = size;
  while (remaining > 0) {
    if (timed_out() || *budget == 0) return false;
    mach_vm_size_t len = remaining > KD_CHUNK_BYTES ? KD_CHUNK_BYTES : remaining;
    if ((uint64_t)len > *budget) len = (mach_vm_size_t)(*budget);
    if (len == 0) return false;

    mach_vm_size_t did_read = 0;
    kern_return_t kr = mach_vm_read_overwrite(task, pos, len,
        (mach_vm_address_t)(uintptr_t)buf, &did_read);
    if (kr == KERN_SUCCESS && did_read > 0) {
      *budget -= (uint64_t)did_read;
      size_t n = (size_t)did_read;
      const unsigned char *end = buf + n;
      const unsigned char *p = buf;
      while (p < end) {
        const unsigned char *hit = (const unsigned char *)memchr(p, 's', (size_t)(end - p));
        if (!hit) break;
        if ((size_t)(end - hit) >= (size_t)KD_NEEDLE_LEN
            && memcmp(hit, KD_NEEDLE, (size_t)KD_NEEDLE_LEN) == 0) {
          offer_window(buf, n, (size_t)(hit - buf), creds);
          if (creds_complete_pref(creds)) return true;
        }
        p = hit + 1;
      }
    }
    if (timed_out() || *budget == 0) return false;
    if (len >= remaining) break;

    mach_vm_size_t step;
    if (kr == KERN_SUCCESS && did_read == len) {
      step = (len == KD_CHUNK_BYTES) ? (KD_CHUNK_BYTES - (mach_vm_size_t)KD_OVERLAP) : len;
    } else if (kr == KERN_SUCCESS && did_read > (mach_vm_size_t)KD_OVERLAP) {
      step = did_read - (mach_vm_size_t)KD_OVERLAP;
    } else {
      step = len > (mach_vm_size_t)KD_OVERLAP ? len - (mach_vm_size_t)KD_OVERLAP : 1;
    }
    if (step == 0 || step >= remaining) break;
    pos += step;
    remaining -= step;
  }
  return false;
}

/* 遍历一个 task 的可读区域。只读（不暂停、不写目标进程）。 */
static bool scan_task(task_t task, unsigned char *buf, creds_t *creds) {
  uint64_t budget = KD_BUDGET_BYTES;
  mach_vm_address_t addr = 0;
  for (;;) {
    if (timed_out() || budget == 0) return false;
    mach_vm_size_t size = 0;
    vm_region_basic_info_data_64_t info;
    memset(&info, 0, sizeof info);
    mach_msg_type_number_t count = VM_REGION_BASIC_INFO_COUNT_64;
    mach_port_t object_name = MACH_PORT_NULL;
    kern_return_t kr = mach_vm_region(task, &addr, &size, VM_REGION_BASIC_INFO_64,
        (vm_region_info_t)&info, &count, &object_name);
    if (object_name != MACH_PORT_NULL) mach_port_deallocate(mach_task_self(), object_name);
    if (kr != KERN_SUCCESS || size == 0) break;
    if ((info.protection & VM_PROT_READ) != 0) {
      if (scan_region(task, addr, size, buf, creds, &budget)) return true;
    }
    if (addr > UINT64_MAX - size) break;
    addr += size;
  }
  return false;
}

static int cmp_rss_asc(const void *a, const void *b) {
  const proc_cand_t *pa = (const proc_cand_t *)a;
  const proc_cand_t *pb = (const proc_cand_t *)b;
  if (pa->rss < pb->rss) return -1;
  if (pa->rss > pb->rss) return 1;
  return 0;
}

/* 找微信系进程：proc_name 前 6 字节匹配 Weixin/WeChat（覆盖 WeChatAppEx），按 RSS 升序。
 * 返回候选数（最多 KD_MAX_CANDIDATES）。 */
static size_t list_wechat(proc_cand_t *out, size_t max_out) {
  int needed = proc_listpids(PROC_ALL_PIDS, 0, NULL, 0);
  if (needed <= 0) return 0;
  size_t bytes = (size_t)needed + 4096;
  pid_t *pids = (pid_t *)malloc(bytes);
  if (!pids) return 0;
  int got = proc_listpids(PROC_ALL_PIDS, 0, pids, (int)bytes);
  if (got <= 0) { free(pids); return 0; }
  size_t count = (size_t)got / sizeof(pid_t);
  size_t n = 0;
  for (size_t i = 0; i < count && n < KD_MAX_PROCS; i++) {
    pid_t pid = pids[i];
    if (pid <= 0) continue;
    char name[64];
    memset(name, 0, sizeof name);
    int nr = proc_name(pid, name, (uint32_t)sizeof name);
    if (nr <= 0) continue;
    name[sizeof name - 1] = '\0';
    if (strncmp(name, "Weixin", 6) != 0 && strncmp(name, "WeChat", 6) != 0) continue;
    struct proc_taskinfo ti;
    memset(&ti, 0, sizeof ti);
    uint64_t rss = 0;
    if (proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &ti, (int)sizeof ti) == (int)sizeof ti) {
      rss = (uint64_t)ti.pti_resident_size;
    }
    out[n].pid = pid;
    out[n].rss = rss;
    snprintf(out[n].name, sizeof out[n].name, "%s", name);
    n++;
  }
  free(pids);
  if (n > 1) qsort(out, n, sizeof(proc_cand_t), cmp_rss_asc);
  if (n > max_out) n = max_out;
  return n;
}

static char *base64_encode(const unsigned char *in, size_t len) {
  static const char tab[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t olen = ((len + 2) / 3) * 4;
  char *out = (char *)malloc(olen + 1);
  if (!out) return NULL;
  size_t i = 0;
  size_t j = 0;
  while (i + 3 <= len) {
    unsigned v = ((unsigned)in[i] << 16) | ((unsigned)in[i + 1] << 8) | (unsigned)in[i + 2];
    out[j++] = tab[(v >> 18) & 63u];
    out[j++] = tab[(v >> 12) & 63u];
    out[j++] = tab[(v >> 6) & 63u];
    out[j++] = tab[v & 63u];
    i += 3;
  }
  if (i < len) {
    size_t rem = len - i;
    unsigned v = (unsigned)in[i] << 16;
    if (rem == 2) v |= (unsigned)in[i + 1] << 8;
    out[j++] = tab[(v >> 18) & 63u];
    out[j++] = tab[(v >> 12) & 63u];
    out[j++] = rem == 2 ? tab[(v >> 6) & 63u] : '=';
    out[j++] = '=';
  }
  out[j] = '\0';
  return out;
}

static void print_usage(FILE *f) {
  fprintf(f, "用法: kudong_mac_helper [-q|--quiet] [--timeout-ms N]\n"
             "  -q             stdout 仅输出一行标准 Base64 绑定码\n"
             "  --timeout-ms   自限时（毫秒，默认 %d），到点仍无结果打印 KD_TOKEN_ERROR=TIMEOUT\n",
          (int)KD_DEFAULT_TIMEOUT_MS);
}

int main(int argc, char **argv) {
  bool quiet = false;
  double timeout_ms = KD_DEFAULT_TIMEOUT_MS;

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "-q") == 0 || strcmp(argv[i], "--quiet") == 0) {
      quiet = true;
    } else if (strcmp(argv[i], "--timeout-ms") == 0) {
      if (i + 1 >= argc) { print_usage(stderr); return fail_code("NATIVE_FAILED", "缺少 --timeout-ms 的值", 64); }
      char *end = NULL;
      const char *raw = argv[++i];
      double v = strtod(raw, &end);
      if (!end || end == raw || *end != '\0' || !(v > 0.0) || v > 3600000.0) {
        return fail_code("NATIVE_FAILED", "--timeout-ms 不是合法正数（<=3600000）", 64);
      }
      timeout_ms = v;
    } else if (strncmp(argv[i], "--timeout-ms=", 13) == 0) {
      char *end = NULL;
      const char *raw = argv[i] + 13;
      double v = strtod(raw, &end);
      if (!end || end == raw || *end != '\0' || !(v > 0.0) || v > 3600000.0) {
        return fail_code("NATIVE_FAILED", "--timeout-ms 不是合法正数（<=3600000）", 64);
      }
      timeout_ms = v;
    } else if (strcmp(argv[i], "-h") == 0 || strcmp(argv[i], "--help") == 0) {
      print_usage(stdout);
      return 0;
    }
    /* 其它未知参数忽略，便于未来透传 */
  }

  if (!compile_regexes()) {
    return fail_code("NATIVE_FAILED", "内部错误：POSIX 正则编译失败", 70);
  }

  g_has_deadline = true;
  g_deadline_ms = mono_ms() + timeout_ms;

  if (geteuid() != 0 && !quiet) {
    fprintf(stderr, "提示：读取其它 App 内存通常需要 root；若已带 debugger entitlement 可以直接试。\n");
  }

  proc_cand_t *cands = (proc_cand_t *)calloc(KD_MAX_PROCS, sizeof(proc_cand_t));
  if (!cands) return fail_code("NATIVE_FAILED", "内部错误：候选进程表内存不足", 70);

  size_t ncand = list_wechat(cands, KD_MAX_CANDIDATES);
  if (ncand == 0) {
    free(cands);
    return fail_code("NO_WECHAT", "没找到微信进程（Weixin/WeChat）。先登录 Mac 微信并打开校园跑小程序首页。", 2);
  }
  if (!quiet) {
    fprintf(stderr, "候选微信进程 %zu 个（按 RSS 升序，最多取 %d 个）：\n", ncand, KD_MAX_CANDIDATES);
    for (size_t i = 0; i < ncand; i++) {
      fprintf(stderr, "  - %s (pid=%d, rss=%llu)\n", cands[i].name, (int)cands[i].pid,
              (unsigned long long)cands[i].rss);
    }
  }

  unsigned char *buf = (unsigned char *)malloc((size_t)KD_CHUNK_BYTES);
  if (!buf) { free(cands); return fail_code("NATIVE_FAILED", "内部错误：4 MiB 缓冲区分配失败", 70); }

  creds_t creds;
  memset(&creds, 0, sizeof creds);
  int attached = 0;
  int denied = 0;
  bool complete = false;
  for (size_t i = 0; i < ncand; i++) {
    if (timed_out()) break;
    task_t task = MACH_PORT_NULL;
    kern_return_t kr = task_for_pid(mach_task_self(), cands[i].pid, &task);
    if (kr != KERN_SUCCESS) {
      denied++;
      if (!quiet) {
        fprintf(stderr, "[pid %d] task_for_pid 失败 (kr=%d / %s)。需要 root；若仍失败通常是目标启用了 hardened runtime / SIP 保护。\n",
                (int)cands[i].pid, (int)kr, mach_error_string(kr));
      }
      continue;
    }
    attached++;
    complete = scan_task(task, buf, &creds);
    mach_port_deallocate(mach_task_self(), task);
    if (complete) break;
  }

  if (!complete && !timed_out()) {
    /* 带前缀 t+d 没凑齐：可能只有裸 UUID / 裸 dev_，creds_finalize 会按 card-core.grab 的规则兜底。 */
  }

  char t[64], d[64], f[80];
  if (creds_finalize(&creds, t, sizeof t, d, sizeof d, f, sizeof f)) {
    char json[256];
    int jn = snprintf(json, sizeof json, "{\"t\":\"%s\",\"d\":\"%s\",\"f\":\"%s\"}", t, d, f);
    if (jn <= 0 || (size_t)jn >= sizeof json) {
      free(buf); free(cands);
      return fail_code("NATIVE_FAILED", "内部错误：JSON 编码溢出", 70);
    }
    char *code = base64_encode((const unsigned char *)json, (size_t)jn);
    if (!code) { free(buf); free(cands); return fail_code("NATIVE_FAILED", "内部错误：Base64 分配失败", 70); }
    if (!quiet) fprintf(stderr, "已从 %d 个进程提取凭据，输出绑定码（%zu 字符）。\n", attached, strlen(code));
    puts(code);
    fflush(stdout);
    free(code);
    free(buf);
    free(cands);
    return 0;
  }

  free(buf);
  free(cands);

  if (timed_out()) {
    return fail_code("TIMEOUT", "扫描超时（自限时到）：微信可能过大或页面未打开校园跑首页，请重试。", 75);
  }
  if (attached == 0) {
    if (denied > 0) {
      return fail_code("PERMISSION", "微信进程不允许被附加（task_for_pid 全部失败）。请确认 helper 带 com.apple.security.cs.debugger 签名并以 root 运行。", 3);
    }
    return fail_code("PERMISSION", "没有成功附加任何微信进程。", 3);
  }
  return fail_code("NOT_FOUND", "附加成功，但内存中没找到完整凭据。把校园跑小程序退到首页再进一次，然后重试。", 5);
}
