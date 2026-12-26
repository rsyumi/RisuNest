#include "encoder.h"
#include "lib/jpegli/encode.h"

namespace {
struct Failure {};

struct Compressor {
    jpeg_compress_struct info{};
    jpeg_error_mgr errors{};
    ~Compressor() { jpegli_destroy_compress(&info); }
};

// Keep the growable output in Rust. No allocator or exception crosses the ABI.
struct Destination : jpeg_destination_mgr {
    void* context;
    WriteChunk write;
    uint8_t buffer[16384];

    static Destination& get(j_compress_ptr info) {
        return *static_cast<Destination*>(info->dest);
    }

    static void reset(j_compress_ptr info) {
        auto& dest = get(info);
        dest.next_output_byte = dest.buffer;
        dest.free_in_buffer = sizeof(dest.buffer);
    }

    static void flush(j_compress_ptr info) {
        auto& dest = get(info);
        const size_t n = sizeof(dest.buffer) - dest.free_in_buffer;
        if (n && !dest.write(dest.context, dest.buffer, n)) throw Failure{};
    }

    static boolean refill(j_compress_ptr info) {
        flush(info);
        reset(info);
        return TRUE;
    }
};
}  // namespace

extern "C" bool risunest_encode_jpeg(const uint8_t* pixels, uint32_t width,
    uint32_t height, uint8_t channels, uint8_t quality, bool subsample, uint32_t huffman_budget,
    void* context, WriteChunk write) noexcept {
    try {
        Destination dest;
        dest.context = context;
        dest.write = write;
        dest.init_destination = Destination::reset;
        dest.empty_output_buffer = Destination::refill;
        dest.term_destination = Destination::flush;

        Compressor compressor;
        auto* info = &compressor.info;
        info->err = jpegli_std_error(&compressor.errors);
        info->err->error_exit = [](j_common_ptr) { throw Failure{}; };
        jpegli_create_compress(info);
        info->dest = &dest;
        info->image_width = width;
        info->image_height = height;
        info->input_components = channels;
        info->in_color_space = channels == 1 ? JCS_GRAYSCALE : JCS_RGB;
        jpegli_set_defaults(info);
        if (channels == 3) {
            info->comp_info[0].h_samp_factor = subsample ? 2 : 1;
            info->comp_info[0].v_samp_factor = subsample ? 2 : 1;
        }
        jpegli_set_quality(info, quality, TRUE);
        jpegli_set_progressive_level(info, 0);
        info->optimize_coding = huffman_budget != 0;
        if (huffman_budget) info->mem->max_memory_to_use = huffman_budget;
        jpegli_start_compress(info, TRUE);
        const size_t stride = size_t(width) * channels;
        while (info->next_scanline < height) {
            JSAMPROW row = const_cast<JSAMPROW>(pixels + stride * info->next_scanline);
            if (jpegli_write_scanlines(info, &row, 1) != 1) return false;
        }
        jpegli_finish_compress(info);
        return true;
    } catch (...) {
        return false;
    }
}
