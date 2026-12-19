/*
 * liblog 桩 —— 为原厂白盒 .so（libwbsk_crypto_tool.so）提供 Android liblog 符号。
 *
 * 该 .so 的 DT_NEEDED 只有 libc.so / libdl.so / liblog.so，其中唯一用到的
 * Android 专有符号是 __android_log_print（见 UND 符号扫描）。鸿蒙 NEXT 没有
 * Android liblog，故提供同名同签名的桩；默认空实现（返回 0），可通过环境变量
 * WBSK_LOG=1 打开日志转储到 stderr（hilog 会收集），便于抓白盒内部调试信息。
 *
 * 纯 C 实现，避免引入 C++ 运行时。
 */
#include <stdio.h>
#include <stdlib.h>
#include <stdarg.h>

static int wbsk_log_enabled(void) {
    static int cached = -1;
    if (cached < 0) {
        const char* e = getenv("WBSK_LOG");
        cached = (e && e[0] == '1') ? 1 : 0;
    }
    return cached;
}

int __android_log_print(int prio, const char* tag, const char* fmt, ...) {
    if (wbsk_log_enabled()) {
        va_list ap;
        va_start(ap, fmt);
        fprintf(stderr, "[wbsk:%s] ", tag ? tag : "?");
        vfprintf(stderr, fmt, ap);
        fprintf(stderr, "\n");
        va_end(ap);
    }
    return 0;
}

int __android_log_write(int prio, const char* tag, const char* msg) {
    if (wbsk_log_enabled()) {
        fprintf(stderr, "[wbsk:%s] %s\n", tag ? tag : "?", msg ? msg : "");
    }
    return 0;
}

int __android_log_vprint(int prio, const char* tag, const char* fmt, va_list ap) {
    if (wbsk_log_enabled()) {
        fprintf(stderr, "[wbsk:%s] ", tag ? tag : "?");
        vfprintf(stderr, fmt, ap);
        fprintf(stderr, "\n");
    }
    return 0;
}