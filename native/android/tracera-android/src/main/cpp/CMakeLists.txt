cmake_minimum_required(VERSION 3.22.1)
project(tracera_crash LANGUAGES C CXX)

add_library(tracera_crash SHARED
    tracera_crash.cpp
    xcrash/xcc_fmt.c
    xcrash/xcc_libc_support.c
    xcrash/xcc_signal.c
    xcrash/xcc_unwind_clang.c
    xcrash/xcc_util.c
)
target_include_directories(tracera_crash PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}
    ${CMAKE_CURRENT_SOURCE_DIR}/xcrash
)
target_compile_definitions(tracera_crash PRIVATE _GNU_SOURCE)
target_compile_options(tracera_crash PRIVATE
    $<$<COMPILE_LANGUAGE:C>:-std=c11 -fvisibility=hidden -Wno-gnu-statement-expression -Wno-cast-align -Wno-format-nonliteral>
    $<$<COMPILE_LANGUAGE:CXX>:-std=c++17 -fvisibility=hidden>
)
# Google Play Android 15+ 16KB memory page-size ELF LOAD segment alignment
target_link_options(tracera_crash PRIVATE
    "-Wl,-z,max-page-size=16384"
    "-Wl,-z,common-page-size=16384"
)
target_link_libraries(tracera_crash log dl)
