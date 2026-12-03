#!/usr/bin/env python3
"""Publish a firmware build to the website so the instruments can install it.

Usage (from the website folder):
    python3 tools/release.py path/to/picoammeter_s3.ino.bin 10.0.1 "What changed, in one or two lines"

It copies the .bin to firmware/uvchem-<version>.bin, computes its SHA-256 and size, and rewrites
firmware/manifest.json. Commit and push; GitHub Pages serves it within a minute or two. Then press
"Check for update" on the Firmware page (or wait for the daily check) and "Install update".

The version must match FW_VERSION in the firmware's config.h, or the instrument will offer the
same update again after installing it.
Get the .bin in the Arduino IDE with Sketch > Export Compiled Binary (it appears in the sketch's build folder;
use picoammeter_s3.ino.bin, not the .merged.bin or .bootloader.bin).
"""
import hashlib, json, os, re, shutil, sys

def main():
    if len(sys.argv) < 3:
        print(__doc__); sys.exit(1)
    src, ver = sys.argv[1], sys.argv[2]
    notes = sys.argv[3] if len(sys.argv) > 3 else ""
    if not re.fullmatch(r"\d+\.\d+\.\d+", ver):
        sys.exit("version must look like 10.0.1")
    data = open(src, "rb").read()
    if data[:1] != b"\xe9":
        sys.exit("that file is not an ESP32 app image (first byte must be 0xE9). Use the plain .ino.bin.")
    if len(data) > 3 * 1024 * 1024:
        sys.exit("image is larger than the 3 MB app slot")
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    fwdir = os.path.join(root, "firmware")
    os.makedirs(fwdir, exist_ok=True)
    name = f"uvchem-{ver}.bin"
    shutil.copyfile(src, os.path.join(fwdir, name))
    man_path = os.path.join(fwdir, "manifest.json")
    try:
        base = json.load(open(man_path)).get("base_url", "")
    except Exception:
        base = ""
    if not base:
        sys.exit("set base_url in firmware/manifest.json first, e.g. https://<you>.github.io/uvchem/firmware/")
    man = {
        "version": ver,
        "url": base.rstrip("/") + "/" + name,
        "sha256": hashlib.sha256(data).hexdigest(),
        "size": len(data),
        "notes": notes,
        "base_url": base,
    }
    json.dump(man, open(man_path, "w"), indent=2)
    print(json.dumps(man, indent=2))
    print("\nNow: git add firmware && git commit -m 'firmware %s' && git push" % ver)

if __name__ == "__main__":
    main()
