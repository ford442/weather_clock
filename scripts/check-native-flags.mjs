// bench/native/build.sh says its language and warning flags are kept in sync with
// bench/native/compile_flags.txt (which clangd and the WASM workflow's syntax check
// read). This makes that a CI gate instead of a comment: every -std=, -W and -f
// flag passed to em++ must appear in compile_flags.txt, and vice versa.
// Optimisation, target (-msimd128) and Emscripten settings (-s...) are
// build-only and are not compared.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const SHARED_FLAG = /^-(std=|W|f)/;

const buildScript = await readFile(resolve('bench/native/build.sh'), 'utf8');
const invocation = buildScript.match(/"\$EMXX"[\s\S]*?-o\s/);
if (!invocation) {
    throw new Error('Could not find the em++ invocation in bench/native/build.sh');
}
const buildFlags = new Set(
    invocation[0]
        .replace(/\\\n/g, ' ')
        .split(/\s+/)
        .filter((token) => SHARED_FLAG.test(token))
);

const compileFlags = new Set(
    (await readFile(resolve('bench/native/compile_flags.txt'), 'utf8'))
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => SHARED_FLAG.test(line))
);

const missing = [...buildFlags].filter((flag) => !compileFlags.has(flag));
const extra = [...compileFlags].filter((flag) => !buildFlags.has(flag));

if (missing.length || extra.length) {
    if (missing.length) console.error(`In bench/native/build.sh but not bench/native/compile_flags.txt: ${missing.join(' ')}`);
    if (extra.length) console.error(`In bench/native/compile_flags.txt but not bench/native/build.sh: ${extra.join(' ')}`);
    process.exit(1);
}
console.log(`Native flags in sync: ${[...buildFlags].join(' ')}`);
