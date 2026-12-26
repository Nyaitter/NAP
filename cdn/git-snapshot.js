'use strict';

// 既定ブランチの先頭から、配信用のスナップショットを組み立てる。
// 宣言 (nap.json) があれば include に一致するファイルを集め、composition の
// 構成員を nap_modules/<参照>/ に埋め込み、version-manifest.json を生成する。
// 構成員の中身は、固定された版IDの git オブジェクト (refs/tags/nap/<版ID>) から読む。

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

function createSnapshotBuilder({ git, gitText, ensureRepo, fetchRepo }) {
    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const gitBlobOid = (buf) =>
        crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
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

    function gitEnv(args, cwd, env, input) {
        return new Promise((resolve, reject) => {
            const child = execFile(
                'git',
                ['-C', cwd, ...args],
                { env, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' },
                (error, stdout, stderr) => {
                    if (error) {
                        error.stderr = stderr;
                        reject(error);
                    } else {
                        resolve(stdout);
                    }
                },
            );
            if (input) child.stdin.end(input);
            else child.stdin.end();
        });
    }

    // 1回の git cat-file --batch で複数オブジェクトを一括取得する。
    function batchReadObjects(dir, specs) {
        const unique = [...new Set(specs)];
        if (unique.length === 0) return Promise.resolve(new Map());
        return new Promise((resolve, reject) => {
            const child = spawn('git', ['-C', dir, 'cat-file', '--batch'], {
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            const result = new Map();
            const stderrChunks = [];
            let idx = 0;
            let state = 'header';
            let currentSpec = null;
            let expectedSize = 0;
            let buf = Buffer.alloc(0);
            let failed = false;

            const fail = (err) => {
                if (failed) return;
                failed = true;
                try {
                    child.kill();
                } catch {}
                reject(err);
            };

            child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
            child.on('error', fail);
            child.stdin.on('error', () => {});

            child.stdout.on('data', (chunk) => {
                if (failed) return;
                buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
                while (!failed) {
                    if (state === 'header') {
                        const nl = buf.indexOf(0x0a);
                        if (nl < 0) break;
                        const line = buf.subarray(0, nl).toString('utf8');
                        buf = buf.subarray(nl + 1);
                        currentSpec = unique[idx++];
                        if (line.endsWith(' missing')) {
                            result.set(currentSpec, null);
                            continue;
                        }
                        const parts = line.split(' ');
                        if (parts.length < 3) {
                            fail(new Error(`cat-file --batch の出力が不正です: ${line}`));
                            return;
                        }
                        expectedSize = Number(parts[2]);
                        if (!Number.isFinite(expectedSize) || expectedSize < 0) {
                            fail(new Error(`cat-file --batch のサイズが不正です: ${line}`));
                            return;
                        }
                        state = 'body';
                    } else {
                        if (buf.length < expectedSize + 1) break;
                        const content = Buffer.from(buf.subarray(0, expectedSize));
                        buf = buf.subarray(expectedSize + 1);
                        result.set(currentSpec, content);
                        state = 'header';
                    }
                }
            });

            child.on('close', (code) => {
                if (failed) return;
                if (code !== 0) {
                    const errText = Buffer.concat(stderrChunks).toString('utf8').trim();
                    reject(new Error(`git cat-file --batch failed (${code}): ${errText}`));
                    return;
                }
                if (idx !== unique.length || state !== 'header') {
                    reject(new Error(`git cat-file --batch truncated (${idx}/${unique.length})`));
                    return;
                }
                resolve(result);
            });

            child.stdin.end(`${unique.join('\n')}\n`);
        });
    }

    async function batchCheckMissing(dir, oids) {
        const unique = [...new Set(oids)];
        if (unique.length === 0) return new Set();
        const out = (
            await gitEnv(['cat-file', '--batch-check'], dir, process.env, Buffer.from(`${unique.join('\n')}\n`, 'utf8'))
        ).toString('utf8');
        const missing = new Set();
        const lines = out.split('\n');
        for (let i = 0; i < unique.length; i++) {
            const line = lines[i] || '';
            if (line.endsWith(' missing')) missing.add(unique[i]);
        }
        return missing;
    }

    async function writeMissingBlobs(dir, oidToBuf) {
        if (oidToBuf.size === 0) return;
        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nap-cdn-blobs-'));
        try {
            const filePaths = [];
            let n = 0;
            const writes = [];
            for (const buf of oidToBuf.values()) {
                const filePath = path.join(tmpDir, `b${n++}`);
                filePaths.push(filePath);
                writes.push(fs.promises.writeFile(filePath, buf));
            }
            await Promise.all(writes);
            await gitEnv(
                ['hash-object', '-w', '--stdin-paths'],
                dir,
                process.env,
                Buffer.from(`${filePaths.join('\n')}\n`, 'utf8'),
            );
        } finally {
            await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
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

    async function defaultBranchHead(dir) {
        try {
            const ref = await gitText(['symbolic-ref', '--quiet', 'HEAD'], dir);
            return await gitText(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir);
        } catch {
            return null;
        }
    }

    // 構成員の固定版は不変なので、一度読んだ内容を保持する。
    const memberCache = new Map();
    const memberInFlight = new Map();

    async function readMemberVersion(ref, version) {
        const cacheKey = `${ref}@${version}`;
        if (memberCache.has(cacheKey)) return memberCache.get(cacheKey);
        if (memberInFlight.has(cacheKey)) return memberInFlight.get(cacheKey);
        const job = (async () => {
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
            const entries = await listTree(dir, commit);
            const byRel = new Map();
            for (const e of entries) {
                if (e.type === 'blob') byRel.set(e.rel, e);
            }
            const manifestEntry = byRel.get('version-manifest.json');
            if (!manifestEntry) throw new Error(`構成員 ${ref} の version-manifest.json がありません`);
            const manifestMap = await batchReadObjects(dir, [manifestEntry.oid]);
            const manifestBuf = manifestMap.get(manifestEntry.oid);
            if (!manifestBuf) throw new Error(`構成員 ${ref} の version-manifest.json を読めません`);
            const manifest = JSON.parse(manifestBuf.toString('utf8'));
            const rels = Object.keys(manifest.files || {});
            const oids = [];
            for (const rel of rels) {
                const entry = byRel.get(rel);
                if (!entry) throw new Error(`構成員 ${ref} のファイルがありません: ${rel}`);
                oids.push(entry.oid);
            }
            const blobs = await batchReadObjects(dir, oids);
            const files = {};
            for (const rel of rels) {
                const entry = byRel.get(rel);
                const content = blobs.get(entry.oid);
                if (!content) throw new Error(`構成員 ${ref} のファイルを読めません: ${rel}`);
                files[rel] = { mode: entry.mode, oid: entry.oid, content, hash: sha256(content) };
            }
            const result = { manifest, files };
            memberCache.set(cacheKey, result);
            return result;
        })();
        memberInFlight.set(cacheKey, job);
        try {
            return await job;
        } finally {
            memberInFlight.delete(cacheKey);
        }
    }

    function embeddedManifest(member) {
        const doc = {
            files: {},
            libraries: member.manifest.libraries || {},
            sizes: {},
            externals: member.manifest.externals || {},
        };
        for (const rel of Object.keys(member.manifest.files || {}).sort(cmpBytes)) {
            doc.files[rel] = member.manifest.files[rel];
        }
        for (const rel of Object.keys(member.files).sort(cmpBytes)) {
            doc.sizes[rel] = member.files[rel].content.length;
        }
        return Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    }

    async function build(dir, commit) {
        const tree = (await listTree(dir, commit)).filter(
            (e) => e.type === 'blob' && (e.mode === '100644' || e.mode === '100755'),
        );
        let declaration = null;
        const declEntry = tree.find((e) => e.rel === 'nap.json');
        let declBuf = null;
        if (declEntry) {
            const declMap = await batchReadObjects(dir, [declEntry.oid]);
            declBuf = declMap.get(declEntry.oid) || null;
            if (declBuf) {
                try {
                    const parsed = JSON.parse(declBuf.toString('utf8'));
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) declaration = parsed;
                } catch {
                    declaration = null;
                }
            }
        }
        const files = new Map();
        const hashes = {};
        const externals = {};
        const include =
            declaration && Array.isArray(declaration.include) && declaration.include.length
                ? declaration.include
                : ['**'];
        const match = createMatcher(include);
        const selected = [];
        for (const e of tree) {
            if (e.rel === 'version-manifest.json') continue;
            if (declaration && e.rel !== 'nap.json' && !match(e.rel)) continue;
            selected.push(e);
        }
        const oidsToRead = selected
            .filter((e) => !(declEntry && e.oid === declEntry.oid && declBuf))
            .map((e) => e.oid);
        const blobs = await batchReadObjects(dir, oidsToRead);
        if (declEntry && declBuf) blobs.set(declEntry.oid, declBuf);
        for (const e of selected) {
            const content = blobs.get(e.oid);
            if (!content) throw new Error(`blob が読めません: ${e.rel} (${e.oid})`);
            files.set(e.rel, { mode: e.mode, oid: e.oid, content, inDir: true });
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
                files.set(`${base}/${rel}`, { mode: f.mode, oid: f.oid, content: f.content, inDir: false });
                hashes[`${base}/${rel}`] = f.hash;
            }
            const mb = embeddedManifest(member);
            files.set(`${base}/version-manifest.json`, {
                mode: '100644',
                oid: gitBlobOid(mb),
                content: mb,
                inDir: false,
            });
            hashes[`${base}/version-manifest.json`] = sha256(mb);
        }
        const manifest = manifestBuffer(hashes, externals);
        files.set('version-manifest.json', {
            mode: '100644',
            oid: gitBlobOid(manifest),
            content: manifest,
            inDir: false,
        });
        return { files, id: versionIdOf(hashes, externals), manifest };
    }

    // 既存コミットのツリーと組み立て結果が完全一致するかを確認する (書き込み不要)。
    async function treeMatches(dir, commit, files) {
        const existing = await listTree(dir, commit);
        if (existing.length !== files.size) return false;
        for (const e of existing) {
            if (e.type !== 'blob') return false;
            const f = files.get(e.rel);
            if (!f || f.mode !== e.mode || f.oid !== e.oid) return false;
        }
        return true;
    }

    // 足りない blob だけを一括で書き込み、ツリーIDを返す。
    async function writeTree(dir, files) {
        const externalCandidates = new Map();
        for (const f of files.values()) {
            if (!f.inDir && !externalCandidates.has(f.oid)) {
                externalCandidates.set(f.oid, f.content);
            }
        }
        if (externalCandidates.size > 0) {
            const missingOids = await batchCheckMissing(dir, [...externalCandidates.keys()]);
            if (missingOids.size > 0) {
                const toWrite = new Map();
                for (const oid of missingOids) toWrite.set(oid, externalCandidates.get(oid));
                await writeMissingBlobs(dir, toWrite);
            }
        }
        const entries = [];
        for (const [rel, f] of files) {
            entries.push([rel, f.mode, f.oid]);
        }
        entries.sort((a, b) => cmpBytes(a[0], b[0]));
        const indexFile = path.join(
            os.tmpdir(),
            `nap-cdn-index-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        );
        const env = { ...process.env, GIT_INDEX_FILE: indexFile };
        try {
            const lines = entries.map(([rel, mode, oid]) => `${mode} ${oid}\t${rel}`);
            await gitEnv(['update-index', '--index-info'], dir, env, Buffer.from(`${lines.join('\n')}\n`, 'utf8'));
            return (await gitEnv(['write-tree'], dir, env)).toString('utf8').trim();
        } finally {
            await fs.promises.rm(indexFile, { force: true }).catch(() => {});
        }
    }

    return { build, treeMatches, writeTree, defaultBranchHead, versionIdOf, batchReadObjects };
}

module.exports = { createSnapshotBuilder };
