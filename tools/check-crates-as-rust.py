#!/usr/bin/env python3
"""
Checks the Rattle crates with the Rust compiler.

The crates in crates/ and the tests in tests/ are written in Rattle's Rust dialect. The Rattle compiler needs
x86-64 Linux, 32 GiB of memory and hours to bootstrap, so it cannot run on every push. The same source also
builds with the Rust compiler once two Rattle-only lines are left out. This script makes that copy in
build/rust-check/ and runs `cargo test` on it: it checks syntax, types and borrows, and it runs the conformance
tests, which hold the Rattle engine to the same answers as the TypeScript engine.

It does not replace a real Rattle build: Rattle proves more than Rust checks, and its dialect is stricter in places.

    python3 tools/check-crates-as-rust.py            # needs cargo
"""
import os
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'build', 'rust-check')
RATTLE_ONLY = ('#![dialect(Rust)]', '#![targets("x86_64-linux")]')


def as_rust(text, binary):
    lines = [line for line in text.split('\n') if line.strip() not in RATTLE_ONLY]
    text = '\n'.join(lines)
    if binary:
        # a Rattle program returns its exit code from main; a Rust one calls exit
        text = text.replace('\nfn main() -> u8 {', '\nfn main() { std::process::exit(real_main() as i32); }\nfn real_main() -> u8 {', 1)
    return text


def read_build(path):
    build = open(path, encoding='utf-8').read()
    name = re.search(r'rattle_(?:library|binary)\(\s*name = "(\w+)"', build).group(1)
    deps = sorted(set(re.findall(r'"//crates/\w+:(\w+)"', build)))
    return name, [d for d in deps if d != name], 'rattle_binary(' in build


def copy_crate(src_dir, build_file, members):
    name, deps, binary = read_build(build_file)
    out = os.path.join(OUT, name, 'src')
    os.makedirs(out)
    for file in sorted(os.listdir(src_dir)):
        if not file.endswith('.rt'):
            continue
        text = open(os.path.join(src_dir, file), encoding='utf-8').read()
        with open(os.path.join(out, file[:-3] + '.rs'), 'w', encoding='utf-8') as target:
            target.write(as_rust(text, binary and file == 'main.rt'))
    with open(os.path.join(OUT, name, 'Cargo.toml'), 'w', encoding='utf-8') as cargo:
        cargo.write(f'[package]\nname = "{name}"\nversion = "0.0.0"\nedition = "2021"\npublish = false\n\n[dependencies]\n')
        for dep in deps:
            cargo.write(f'{dep} = {{ path = "../{dep}" }}\n')
    members.append(name)


def main():
    if shutil.which('cargo') is None:
        sys.exit('cargo was not found. Install Rust (https://rustup.rs) to run this check.')
    shutil.rmtree(OUT, ignore_errors=True)
    os.makedirs(OUT)
    members = []
    crates = os.path.join(ROOT, 'crates')
    for crate in sorted(os.listdir(crates)):
        build_file = os.path.join(crates, crate, 'BUILD.bazel')
        if os.path.isfile(build_file):
            copy_crate(os.path.join(crates, crate, 'src'), build_file, members)
    copy_crate(os.path.join(ROOT, 'tests', 'src'), os.path.join(ROOT, 'tests', 'BUILD.bazel'), members)
    with open(os.path.join(OUT, 'Cargo.toml'), 'w', encoding='utf-8') as workspace:
        workspace.write('[workspace]\nresolver = "2"\nmembers = [' + ', '.join(f'"{m}"' for m in members) + ']\n')
    print(f'Copied {len(members)} crates to build/rust-check: {", ".join(members)}')
    result = subprocess.run(['cargo', 'test', '--offline', '--quiet'], cwd=OUT)
    sys.exit(result.returncode)


if __name__ == '__main__':
    main()
