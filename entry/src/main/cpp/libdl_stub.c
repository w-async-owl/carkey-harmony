/*
 * libdl_stub —— 空桩库，SONAME = libdl.so。
 *
 * 原厂 libwbsk_crypto_tool.so 的 DT_NEEDED 列了 libdl.so（Android bionic 的历史遗留），
 * 但鸿蒙 NEXT 没有 libdl.so，且该 .so 的 UND 符号里**没有任何 dl* 函数**
 * （仅 malloc/memcpy/__android_log_print 等，见 .verify 的 UND 扫描）。
 * 动态加载器会无条件加载 DT_NEEDED 列出的所有库，因此必须提供一个同名空库，
 * 否则加载原厂 .so 直接失败。
 */
int wbsk_dl_stub_placeholder(void);
int wbsk_dl_stub_placeholder(void) { return 0; }