"""Refresh the pinned encoder sources. Only this maintenance step uses the network."""

import hashlib
import re
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

# Highway and libjpeg-turbo revisions come from the pinned jpegli deps.sh.
SOURCES = [
    ("google/jpegli", "c7d342c25d3587ac0110c915989ad94f414b6c8d",
     "ba9ffab3d55b75c853c385b01ec1b1537845263267ca3094f3ecc8e86c5d0c32",
     r"LICENSE|PATENTS|lib/base/[^/]+\.h|lib/jpegli/(?!.*(?:test|fuzz))[^/]+\.h|"
     r"lib/jpegli/(?:adaptive_quantization|bit_writer|bitstream|color_transform|common|"
     r"downsample|encode|encode_finish|encode_streaming|entropy_coding|error|huffman|"
     r"input|memory_manager|quant|simd)\.cc"),
    ("google/highway", "271a9a0ed9de1232d9117f1572c3fe28f8542ec1",
     "c42bcfe44d100223ea0043acb3da6de703103ca44bfb1d46b577c90939177f5f",
     r"LICENSE|hwy/(?:ops/)?[^/]+\.h|hwy/(?:abort|aligned_allocator|per_target|targets|timer)\.cc"),
    ("libjpeg-turbo/libjpeg-turbo", "8ecba3647edb6dd940463fedf38ca33a8e2a73d1",
     "ed729127097af5000bfeddc6b3e679c4363bb1618ebfc07efb6b47f576471b4b",
     r"LICENSE\.md|README\.ijg|jconfig\.h\.in|jmorecfg\.h|jpeglib\.h|jerror\.h"),
]


def bundled_path(root, path):
    # Keep the same LICENSE filename for all three dependencies.
    if path == "libjpeg-turbo/LICENSE.md":
        path = "libjpeg-turbo/LICENSE"
    return root / path


def refresh(cache):
    root = Path(__file__).resolve().parent / "vendor"
    for project, rev, digest, files in SOURCES:
        name = project.split("/")[-1]
        archive = cache / (name + ".tar.gz")
        if not archive.exists():
            urllib.request.urlretrieve(f"https://codeload.github.com/{project}/tar.gz/{rev}", archive)
        if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
            raise ValueError(f"unexpected archive for {project} {rev}")
        with tarfile.open(archive) as source:
            for entry in source:
                relative = entry.name.removeprefix(f"{name}-{rev}/")
                if entry.isfile() and re.fullmatch(files, relative):
                    dest = bundled_path(root, f"{name}/{relative}")
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(source.extractfile(entry).read())

    notices = root.parents[2] / "public/licenses/jpegli.txt"
    notices.parent.mkdir(parents=True, exist_ok=True)
    with notices.open("wb") as out:
        out.write(b"This software is based in part on the work of the Independent JPEG Group.\n")
        for item in ["jpegli/LICENSE", "jpegli/PATENTS", "highway/LICENSE",
                     "libjpeg-turbo/LICENSE.md", "libjpeg-turbo/README.ijg"]:
            out.write(f"\n{item}\n\n".encode())
            out.write(bundled_path(root, item).read_bytes())


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        refresh(Path(sys.argv[1] if len(sys.argv) > 1 else tmp))
