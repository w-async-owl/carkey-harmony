cmake_minimum_required(VERSION 3.5.0)
project(wbskshim C)

set(CMAKE_C_STANDARD 11)

# ── liblog 桩 ──
#   原厂 .so 唯一用到的 Android 专有符号是 __android_log_print，用 WBSK_LOG=1 可打开转储。
add_library(log SHARED liblog_stub.c)
set_target_properties(log PROPERTIES OUTPUT_NAME log)

# ── libdl 桩 ──
#   原厂 .so 的 DT_NEEDED 含 libdl.so（bionic 历史遗留），鸿蒙无此库，必须补同名空库，
#   否则运行期加载失败（其 UND 符号中并无任何 dl* 函数）。
add_library(dl SHARED libdl_stub.c)
set_target_properties(dl PROPERTIES OUTPUT_NAME dl)

# ── 导入原厂白盒 .so（链接期依赖；运行期由 loader 自动挂 DT_NEEDED 链）──
#   已用 .verify/patch_wbsk.js 清掉其 .dynsym 里的 7 个 STB_LOCAL 链接器符号，
#   否则 ld.lld 报「found local symbol ... in global part」拒绝链接。
add_library(wbsk SHARED IMPORTED GLOBAL)
set_target_properties(wbsk PROPERTIES
    IMPORTED_LOCATION "${CMAKE_CURRENT_SOURCE_DIR}/../../../libs/arm64-v8a/libwbsk_crypto_tool.so")

# ── NAPI 模块（ArkTS 侧 import … from 'libwbskshim.so'）──
add_library(wbskshim SHARED napi_init.c)
target_link_libraries(wbskshim PRIVATE wbsk log dl ace_napi.z)