#pragma once

#include <cstddef>
#include <cstdint>

using WriteChunk = bool (*)(void*, const uint8_t*, size_t);

// pixels and context are borrowed only for the duration of this call.
extern "C" bool risunest_encode_jpeg(const uint8_t* pixels, uint32_t width,
    uint32_t height, uint8_t channels, uint8_t quality, bool subsample, uint32_t huffman_budget,
    void* context, WriteChunk write) noexcept;
