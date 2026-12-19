/*
 * wbskshim —— NAPI 模块：运行期 dlopen 原厂白盒 .so 并伪造最小 JNIEnv 调用之。
 *
 * 背景：比亚迪手表云端通道（WatchChan ct.b/ct.c）在置换表之外还依赖「白盒 AES」。
 * 该 AES 无法用标准算法复刻（作者实测 Python 复刻与原生库对不上，只有原库权威），
 * 因此本模块不重实现加密，而是**加载原厂 .so 并伪造一个最小 JNIEnv** 调用其导出符号。
 *
 * 为什么用 dlopen 而非链接期依赖：原厂 .so 的 .dynsym 里含 local 绑定的
 * _end/__bss_start__ 等链接器符号，ld.lld 会直接报错拒绝链接；运行期 dlopen
 * 则完全不解析其符号表，问题绕开。
 *
 * 调用约定（由 llvm-objdump 反汇编确认，见 .verify/wbsk_disasm.txt）：
 *   x0 = JNIEnv*  x1 = jclass(忽略)  x2 = jbyteArray data
 *   x3 = jstring key  x4 = jbyteArray iv     返回 x0 = jbyteArray（结果）
 * 原生经 JNIEnv 虚表间接调用取数据，实测只用 8 个槽位：
 *   1344 字符串长度 / 1352 GetStringUTFChars / 1360 ReleaseStringUTFChars /
 *   1368 GetArrayLength / 1408 NewByteArray / 1472 GetByteArrayElements /
 *   1536 ReleaseByteArrayElements(mode=2) / 1664 SetByteArrayRegion
 * 本模块按上述**字节偏移**精确放置处理函数，其余槽位填返回 0 的安全桩。
 *
 * 对外 NAPI 接口（hex 字符串进出，规避 NAPI 缓冲区复杂度）：
 *   encrypt(dataHex, keyHex, ivHex) -> outHex
 *   decrypt(dataHex, keyHex, ivHex) -> outHex
 *   version() -> string（含原厂 .so 加载状态，便于上机自检）
 *
 * 纯 C 实现（不引 C++ 运行时），与原厂 .so 的静态 C++ 运行时互不干扰。
 */
#include "napi/native_api.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ───────────────────── 原厂 JNI 导出符号（链接期绑定）─────────────────────
 * 曾经尝试运行期 dlopen，但鸿蒙 NEXT 的 app 模块命名空间里 dlopen 不可用：
 * GOT 项未解析，调用即 SIGSEGV@0（栈帧停在 bl dlopen@plt，无 libc 帧）。
 * 故改为链接期依赖 + 直接调用，运行期由 loader 自动挂载 DT_NEEDED 链。
 * 前置条件（原厂 .so 已处理）：
 *   ① patch_wbsk.js 清掉 .dynsym 中的 STB_LOCAL 链接器符号，否则 ld.lld 拒绝；
 *   ② 补 liblog.so / libdl.so 两个空桩（鸿蒙无 Android 版），见 CMakeLists.txt。
 */
extern void* Java_com_wbsk_CryptoTool_aesEncryptByteArr(void* env, void* clazz,
                                                        void* data, void* key, void* iv);
extern void* Java_com_wbsk_CryptoTool_aesDecryptByteArr(void* env, void* clazz,
                                                        void* data, void* key, void* iv);

/* ───────────────────── 伪 JNI 对象 ───────────────────── */
typedef struct { const char* utf8; } FakeString;              /* key：360 字符 hex 串 */
typedef struct { unsigned char* data; long len; } FakeArray; /* 字节数组            */

/* ───────────────────── 伪 JNIEnv 处理函数（按虚表字节偏移） ───────────────────── */

/* 1344：字符串字节长度（原生要求 key 长度为偶数，内部 hex 解码成一半字节） */
static long js_strlen_stub(void* env, void* str) {
    (void)env;
    return str ? (long)strlen(((FakeString*)str)->utf8) : 0L;
}
/* 1352：GetStringUTFChars */
static void* js_getStringUTFChars(void* env, void* str, void* isCopy) {
    (void)env;
    if (isCopy) *(int*)isCopy = 0;
    return str ? (void*)((FakeString*)str)->utf8 : NULL;
}
/* 1360：ReleaseStringUTFChars —— 无需处理 */
static void js_releaseStringUTFChars(void* env, void* str, void* chars) {
    (void)env; (void)str; (void)chars;
}
/* 1368：GetArrayLength */
static long js_getArrayLength(void* env, void* arr) {
    (void)env;
    return arr ? ((FakeArray*)arr)->len : 0L;
}
/* 1408：NewByteArray —— 分配零初始化结果数组（new 出的句柄由调用方回收） */
static void* js_newByteArray(void* env, long len, void* cls) {
    (void)env; (void)cls;
    if (len < 0) len = 0;
    FakeArray* a = (FakeArray*)calloc(1, sizeof(FakeArray));
    if (!a) return NULL;
    a->data = (unsigned char*)calloc(1, (size_t)(len > 0 ? len : 1));
    if (!a->data) { free(a); return NULL; }
    a->len = len;
    return a;
}
/* 1472：GetByteArrayElements */
static void* js_getByteArrayElements(void* env, void* arr, void* isCopy) {
    (void)env;
    if (isCopy) *(int*)isCopy = 0;
    return arr ? (void*)((FakeArray*)arr)->data : NULL;
}
/* 1536：ReleaseByteArrayElements —— mode=2(JNI_ABORT)，无需回写/释放 */
static void js_releaseByteArrayElements(void* env, void* arr, void* elems, long mode) {
    (void)env; (void)arr; (void)elems; (void)mode;
}
/* 1664：SetByteArrayRegion —— 写回结果（越界截断保护，真实 JNI 会抛越界） */
static void js_setByteArrayRegion(void* env, void* arr, long start, long len, const void* buf) {
    (void)env;
    if (!arr || !buf || len <= 0) return;
    FakeArray* a = (FakeArray*)arr;
    if (start < 0) start = 0;
    if (start > a->len) start = a->len;
    long n = len;
    if (start + n > a->len) n = a->len - start;
    if (n > 0) memcpy(a->data + start, buf, (size_t)n);
}

/* 未调用槽位：统一安全桩 */
static long js_defaultStub(void) { return 0L; }

/* ───────────────────── 伪 JNIEnv 表 ───────────────────── */
#define SLOT(off) ((off) / 8)
#define ENV_SLOTS 256
static void*  g_envTable[ENV_SLOTS];
static void** g_envTablePtr = g_envTable; /* JNIEnv* = &(虚表指针) */

static void ensureEnvTable(void) {
    static int inited = 0;
    if (inited) return;
    inited = 1;
    int i;
    for (i = 0; i < ENV_SLOTS; i++) g_envTable[i] = (void*)js_defaultStub;
    g_envTable[SLOT(1344)] = (void*)js_strlen_stub;
    g_envTable[SLOT(1352)] = (void*)js_getStringUTFChars;
    g_envTable[SLOT(1360)] = (void*)js_releaseStringUTFChars;
    g_envTable[SLOT(1368)] = (void*)js_getArrayLength;
    g_envTable[SLOT(1408)] = (void*)js_newByteArray;
    g_envTable[SLOT(1472)] = (void*)js_getByteArrayElements;
    g_envTable[SLOT(1536)] = (void*)js_releaseByteArrayElements;
    g_envTable[SLOT(1664)] = (void*)js_setByteArrayRegion;
}

/* ───────────────────── hex 工具 ───────────────────── */
static int hexval(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}
static long hex2bin(const char* hex, unsigned char** out) {
    long n = 0, i, hl = hex ? (long)strlen(hex) : 0;
    if (hl % 2 != 0) return -1;
    unsigned char* buf = (unsigned char*)malloc((size_t)(hl / 2 + 1));
    if (!buf) return -1;
    for (i = 0; i < hl; i += 2) {
        int hi = hexval(hex[i]), lo = hexval(hex[i + 1]);
        if (hi < 0 || lo < 0) { free(buf); return -1; }
        buf[n++] = (unsigned char)((hi << 4) | lo);
    }
    *out = buf;
    return n;
}
static char* bin2hex(const unsigned char* data, long len) {
    static const char* H = "0123456789abcdef";
    char* s = (char*)malloc((size_t)(len * 2 + 1));
    if (!s) return NULL;
    long i;
    for (i = 0; i < len; i++) {
        s[i * 2] = H[(data[i] >> 4) & 0xF];
        s[i * 2 + 1] = H[data[i] & 0xF];
    }
    s[len * 2] = '\0';
    return s;
}

/* ───────────────────── 调用原厂白盒 ───────────────────── */
static int wbskCall(int isEncrypt,
                    const unsigned char* data, long dataLen,
                    const char* key,
                    const unsigned char* iv, long ivLen,
                    unsigned char** out, long* outLen) {
    ensureEnvTable();

    FakeString keyStr;  keyStr.utf8 = key;
    FakeArray  dataArr; dataArr.data = (unsigned char*)data; dataArr.len = dataLen;
    FakeArray  ivArr;   ivArr.data = (unsigned char*)iv;   ivArr.len = ivLen;

    void* env = (void*)&g_envTablePtr;
    void* res = isEncrypt
        ? Java_com_wbsk_CryptoTool_aesEncryptByteArr(env, NULL, &dataArr, &keyStr, &ivArr)
        : Java_com_wbsk_CryptoTool_aesDecryptByteArr(env, NULL, &dataArr, &keyStr, &ivArr);
    if (!res) return -100; /* 原生失败路径返回 NULL */

    FakeArray* ra = (FakeArray*)res;
    unsigned char* buf = (unsigned char*)malloc((size_t)(ra->len > 0 ? ra->len : 1));
    if (!buf) { free(ra->data); free(ra); return -2; }
    if (ra->len > 0) memcpy(buf, ra->data, (size_t)ra->len);
    *out = buf;
    *outLen = ra->len;
    free(ra->data);
    free(ra);
    return 0;
}

/* ───────────────────── NAPI 工具 ───────────────────── */
static char* getStrArg(napi_env env, napi_callback_info info, int idx) {
    size_t argc = 3;
    napi_value argv[3];
    napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
    if ((int)argc <= idx) return NULL;
    size_t len = 0;
    if (napi_get_value_string_utf8(env, argv[idx], NULL, 0, &len) != napi_ok) return NULL;
    char* buf = (char*)malloc(len + 1);
    if (!buf) return NULL;
    if (napi_get_value_string_utf8(env, argv[idx], buf, len + 1, &len) != napi_ok) {
        free(buf); return NULL;
    }
    return buf;
}
static void throwErr(napi_env env, const char* msg) {
    napi_throw_error(env, "WBSK_ERR", msg);
}

static napi_value wbskCommon(napi_env env, napi_callback_info info, int isEncrypt) {
    char* dataHex = getStrArg(env, info, 0);
    char* keyHex  = getStrArg(env, info, 1);
    char* ivHex   = getStrArg(env, info, 2);
    if (!dataHex || !keyHex || !ivHex) {
        free(dataHex); free(keyHex); free(ivHex);
        throwErr(env, "encrypt/decrypt 需要 3 个 hex 字符串参数");
        return NULL;
    }
    unsigned char *data = NULL, *iv = NULL, *out = NULL;
    long dataLen = hex2bin(dataHex, &data);
    long ivLen   = hex2bin(ivHex, &iv);
    if (dataLen < 0 || ivLen < 0) {
        free(data); free(iv); free(dataHex); free(keyHex); free(ivHex);
        throwErr(env, "参数不是合法 hex");
        return NULL;
    }
    long outLen = 0;
    int rc = wbskCall(isEncrypt, data, dataLen, keyHex, iv, ivLen, &out, &outLen);
    free(data); free(iv); free(dataHex); free(keyHex); free(ivHex);
    if (rc != 0) {
        free(out);
        char msg[600];
        snprintf(msg, sizeof(msg), "白盒调用失败 rc=%d", rc);
        throwErr(env, msg);
        return NULL;
    }
    char* outHex = bin2hex(out, outLen);
    free(out);
    napi_value result = NULL;
    napi_create_string_utf8(env, outHex ? outHex : "", NAPI_AUTO_LENGTH, &result);
    free(outHex);
    return result;
}

static napi_value jsEncrypt(napi_env env, napi_callback_info info) { return wbskCommon(env, info, 1); }
static napi_value jsDecrypt(napi_env env, napi_callback_info info) { return wbskCommon(env, info, 0); }

/* version()：上报 shim 与原厂 .so 的链接状态，用于上机自检。 */
static napi_value jsVersion(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value v = NULL;
    napi_create_string_utf8(env, "wbskshim-1.0 link-time OK (enc/dec bound)", NAPI_AUTO_LENGTH, &v);
    return v;
}

/* ───────────────────── 模块注册 ───────────────────── */
static napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        {"encrypt", NULL, jsEncrypt, NULL, NULL, NULL, napi_default, NULL},
        {"decrypt", NULL, jsDecrypt, NULL, NULL, NULL, napi_default, NULL},
        {"version", NULL, jsVersion, NULL, NULL, NULL, napi_default, NULL},
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    return exports;
}

static napi_module g_module = {
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = NULL,
    .nm_register_func = Init,
    .nm_modname = "wbskshim",
    .nm_priv = NULL,
    .reserved = {0},
};

__attribute__((constructor)) static void RegisterWbskModule(void) {
    napi_module_register(&g_module);
}