cmake_minimum_required(VERSION 3.16)
project(risunest_jpegli LANGUAGES C CXX)

set(JPEG_LIB_VERSION 62)
set(BITS_IN_JSAMPLE 8)
set(MEM_SRCDST_SUPPORTED 1)
configure_file(vendor/libjpeg-turbo/jconfig.h.in jconfig.h)

# vendor.py selects only the encoder and its SIMD dependencies.
file(GLOB sources CONFIGURE_DEPENDS vendor/jpegli/lib/jpegli/*.cc vendor/highway/hwy/*.cc)
add_library(risunest_jpegli STATIC native/encoder.cpp ${sources})
target_compile_features(risunest_jpegli PRIVATE cxx_std_17)
target_include_directories(risunest_jpegli PRIVATE
    "${CMAKE_CURRENT_BINARY_DIR}" vendor/libjpeg-turbo vendor/jpegli vendor/highway)
set_target_properties(risunest_jpegli PROPERTIES
    POSITION_INDEPENDENT_CODE ON CXX_VISIBILITY_PRESET hidden VISIBILITY_INLINES_HIDDEN YES)

# The error handler unwinds only through this target, never into Rust.
if(MSVC)
    # cmake-rs overrides CMAKE_CXX_FLAGS_RELEASE on Visual Studio generators.
    # /EHsc assumes that jpegli's extern "C" calls cannot throw from callbacks.
    target_compile_options(risunest_jpegli PRIVATE /EHs /bigobj /utf-8 /O2)
    if(CMAKE_GENERATOR MATCHES "Visual Studio")
        target_compile_options(risunest_jpegli PRIVATE /MP)
    endif()
    target_compile_definitions(risunest_jpegli PRIVATE NOMINMAX _CRT_SECURE_NO_WARNINGS)
else()
    target_compile_options(risunest_jpegli PRIVATE -fexceptions)
endif()
target_compile_definitions(risunest_jpegli PRIVATE NDEBUG)
install(TARGETS risunest_jpegli ARCHIVE DESTINATION lib)
