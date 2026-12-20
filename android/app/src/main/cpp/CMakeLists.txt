# Ponte entre o Kotlin e o Node embutido (nodejs-mobile).
# O libnode.so e os cabeçalhos vêm de android/app/libnode (scripts/android-libnode.js).
cmake_minimum_required(VERSION 3.22.1)
project(alexandria)

set(LIBNODE ${CMAKE_SOURCE_DIR}/../../../libnode)

add_library(native-lib SHARED native-lib.cpp)
target_include_directories(native-lib PRIVATE ${LIBNODE}/include/node)

add_library(libnode SHARED IMPORTED)
set_target_properties(libnode PROPERTIES IMPORTED_LOCATION ${LIBNODE}/bin/${ANDROID_ABI}/libnode.so)

find_library(log-lib log)
target_link_libraries(native-lib libnode ${log-lib})
