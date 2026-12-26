'use strict';

// 既定ブランチの先頭から、配信用のスナップショットを組み立てる。
// 宣言 (nap.json) があれば include に一致するファイルを集め、composition の
// 構成員を nap_modules/<参照>/ に埋め込み、version-manifest.json を生成する。
// 構成員の中身は、固定された版IDの git オブジェクト (refs/tags/nap/<版ID>) から読む。

const crypto = require('crypto');

function createSnapshotBuilder({ git, gitText, ensureRepo, fetchRepo }) {
    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const cmpBytes = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

    function versionIdOf(files, externals) {
        const lines = Object.entries(files).map(([rel, hash]) => `F ${rel} ${hash}`);
        for (const [ref, ext] of Object.entries(externals || {})) {
            lines.push(`X ${ref} ${typeof ext === 'string' ? ext : ext.version}`);
        }
        lines.sort(cmpBytes);
        return sha256(Buffer.from(`${lines.join('\n')}\n`, 'utf8'));
    }

    function manifestBuffer(files, externals) {
        const sortedFiles = {};
        for (const rel of Object.keys(files).sort(cmpBytes)) sortedFiles[rel] = files[rel];
        const doc = { files: sortedFiles, libraries: {} };
        const extRefs = Object.keys(externals || {}).sort(cmpBytes);
        if (extRefs.length) {
            doc.externals = {};
            for (const ref of extRefs) {
                const ext = externals[ref];
                doc.externals[ref] = typeof ext === 'string' ? ext : ext.version;
            }
        }
        return Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    }

    function escapeRegExpChar(ch) {
        return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    }
    function patternToRegExp(pattern) {
        let source = '';
        let i = 0;
        while (i < pattern.length) {
            const ch = pattern[i];
            if (ch === '*') {
                if (pattern[i + 1] === '*') {
                    if (pattern[i + 2] === '/') {
                        source += '(?:.*/)?';
                        i += 3;
                    } else {
                        source += '.*';
                        i += 2;
                    }
                } else {
                    source += '[^/]*';
                    i += 1;
                }
            } else if (ch === '?') {
                source += '[^/]';
                i += 1;
            } else {
                source += escapeRegExpChar(ch);
                i += 1;
            }
        }
        return new RegExp(`^${source}$`);
    }
    function createMatcher(patterns) {
        const includes = [];
        const excludes = [];
        for (const raw of patterns) {
            const exclude = raw.startsWith('!');
            const pattern = exclude ? raw.slice(1) : raw;
            const regex = patternToRegExp(pattern);
            const hasGlob = /[*?]/.test(pattern);
            const test = (rel) => regex.test(rel) || (!hasGlob && rel.startsWith(`${pattern}/`));
            (exclude ? excludes : includes).push(test);
        }
        return (rel) => includes.some((t) => t(rel)) && !excludes.some((t) => t(rel));
    }

    async function listTree(dir, commit) {
        const out = (await git(['ls-tree', '-r', '-z', commit], dir)).toString('utf8');
        const entries = [];
        for (const record of out.split('\0')) {
            if (!record) continue;
            const tab = record.indexOf('\t');
            const [mode, type, oid] = record.slice(0, tab).split(' ');
            entries.push({ mode, type, oid, rel: record.slice(tab + 1) });
        }
        return entries;
    }

    async function readBlob(dir, oid) {
        return gitEnv(['cat-file', 'blob', oid], dir, process.env);
    }

    async function defaultBranchHead(dir) {
        try {
            const ref = await gitText(['symbolic-ref', '--quiet', 'HEAD'], dir);
            return await gitText(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir);
        } catch {
            return null;
        }
    }

    // 構成員の版。版IDのタグが指すコミットから、マニフェストに載ったファイルを読む。
    async function readMemberVersion(ref, version) {
        const [owner, repo] = ref.split('/');
        const dir = await ensureRepo(owner, repo);
        const lookup = async () => {
            try {
                return await gitText(['rev-parse', '--verify', '--quiet', `refs/tags/nap/${version}^{commit}`], dir);
            } catch {
                return null;
            }
        };
        let commit = await lookup();
        if (!commit) {
            await fetchRepo(owner, repo, { miss: true });
            commit = await lookup();
        }
        if (!commit) throw new Error(`構成員 ${ref} の版 ${version} が見つかりません`);
        const manifest = JSON.parse((await git(['show', `${commit}:version-manifest.json`], dir)).toString('utf8'));
        const entries = await listTree(dir, commit);
        const files = {};
        for (const rel of Object.keys(manifest.files || {})) {
            const entry = entries.find((e) => e.rel === rel && e.type === 'blob');
            if (!entry) throw new Error(`構成員 ${ref} のファイルがありません: ${rel}`);
            files[rel] = { mode: entry.mode, content: await readBlob(dir, entry.oid) };
        }
        return { manifest, files };
    }

    function embeddedManifest(member) {
        const doc = { files: {}, libraries: member.manifest.libraries || {}, sizes: {}, externals: member.manifest.externals || {} };
        for (const rel of Object.keys(member.manifest.files || {}).sort(cmpBytes)) doc.files[rel] = member.manifest.files[rel];
        for (const rel of Object.keys(member.files).sort(cmpBytes)) doc.sizes[rel] = member.files[rel].content.length;
        return Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    }

    async function build(dir, commit) {
        const tree = (await listTree(dir, commit)).filter(
            (e) => e.type === 'blob' && (e.mode === '100644' || e.mode === '100755'),
        );
        let declaration = null;
        const declEntry = tree.find((e) => e.rel === 'nap.json');
        if (declEntry) {
            try {
                const parsed = JSON.parse((await readBlob(dir, declEntry.oid)).toString('utf8'));
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) declaration = parsed;
            } catch {
                declaration = null;
            }
        }
        const files = new Map();
        const hashes = {};
        const externals = {};
        const include = declaration && Array.isArray(declaration.include) && declaration.include.length ? declaration.include : ['**'];
        const match = createMatcher(include);
        for (const e of tree) {
            if (e.rel === 'version-manifest.json') continue;
            if (declaration && e.rel !== 'nap.json' && !match(e.rel)) continue;
            const content = await readBlob(dir, e.oid);
            files.set(e.rel, { mode: e.mode, content });
            hashes[e.rel] = sha256(content);
        }
        const composition = declaration && Array.isArray(declaration.composition) ? declaration.composition : [];
        for (const raw of composition) {
            const ref = typeof raw === 'string' ? raw : raw && raw.name;
            const pin = typeof raw === 'string' ? null : raw && raw.version;
            if (typeof ref !== 'string' || !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(ref)) continue;
            if (raw && typeof raw === 'object' && raw.external === true) {
                if (pin) externals[ref] = pin;
                continue;
            }
            const base = `nap_modules/${ref}`;
            if ([...files.keys()].some((k) => k.startsWith(`${base}/`))) continue;
            if (!pin || !/^[0-9a-f]{64}$/.test(pin)) throw new Error(`構成員 ${ref} の版が固定されていません`);
            const member = await readMemberVersion(ref, pin);
            for (const [rel, f] of Object.entries(member.files)) {
                files.set(`${base}/${rel}`, f);
                hashes[`${base}/${rel}`] = sha256(f.content);
            }
            const mb = embeddedManifest(member);
            files.set(`${base}/version-manifest.json`, { mode: '100644', content: mb });
            hashes[`${base}/version-manifest.json`] = sha256(mb);
        }
        const manifest = manifestBuffer(hashes, externals);
        files.set('version-manifest.json', { mode: '100644', content: manifest });
        return { files, id: versionIdOf(hashes, externals), manifest };
    }

    // 組み立てたファイルを git オブジェクトとして書き込み、ツリーIDを返す。
    async function writeTree(dir, files) {
        const entries = [];
        for (const [rel, f] of files) {
            const oid = (await gitEnv(['hash-object', '-w', '--stdin'], dir, process.env, f.content)).toString('utf8').trim();
            entries.push(`${f.mode} blob ${oid}\t${rel}`);
        }
        entries.sort((a, b) => cmpBytes(a.slice(a.indexOf('\t') + 1), b.slice(b.indexOf('\t') + 1)));
        // mktree は階層を自動で作らないため、git の index を経由する。
        const indexFile = `${dir}/cdn-synth-index-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const env = { ...process.env, GIT_INDEX_FILE: indexFile };
        try {
            const lines = entries.map((e) => {
                const tab = e.indexOf('\t');
                const [mode, , oid] = e.slice(0, tab).split(' ');
                return `${mode} ${oid}\t${e.slice(tab + 1)}`;
            });
            await gitEnv(['update-index', '--index-info'], dir, env, Buffer.from(`${lines.join('\n')}\n`, 'utf8'));
            return (await gitEnv(['write-tree'], dir, env)).toString('utf8').trim();
        } finally {
            require('fs').rmSync(indexFile, { force: true });
        }
    }

    const { execFile } = require('child_process');
    function gitEnv(args, cwd, env, input) {
        return new Promise((resolve, reject) => {
            const child = execFile('git', ['-C', cwd, ...args], { env, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => {
                if (error) {
                    error.stderr = stderr;
                    reject(error);
                } else resolve(stdout);
            });
            if (input) child.stdin.end(input);
            else child.stdin.end();
        });
    }

    return { build, writeTree, defaultBranchHead, versionIdOf };
}

module.exports = { createSnapshotBuilder };
