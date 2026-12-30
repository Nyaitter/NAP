'use strict';

// NAP 専用の軽量 CDN。パッケージのリポジトリを git mirror として手元に持ち、
// 版のファイル配信と、NAP の取り寄せ・検索のための REST API を提供する。
//
// 環境変数:
//   PORT                    待ち受けポート。既定は 8780
//   NAP_CDN_DATA            mirror を置くフォルダ。既定は ./data
//   NAP_CDN_UPSTREAM        取り寄せ元の基底。既定は https://github.com
//   NAP_CDN_FETCH_INTERVAL_MS  ブランチ再検証の最小間隔。既定は 30000
//   NAP_PAGES               ページのホスト名とリポジトリの対応。JSON 形式で {"ホスト名": "組織/リポジトリ"}

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { createSnapshotBuilder } = require('./git-snapshot');
const { createStaticResponsePolicy } = require('./static-response-policy');

const PORT = Number(process.env.PORT || 8780);
const DATA_DIR = process.env.NAP_CDN_DATA || path.join(__dirname, 'data');
const UPSTREAM = (process.env.NAP_CDN_UPSTREAM || 'https://github.com').replace(/\/+$/, '');
const FETCH_INTERVAL_MS = Number(process.env.NAP_CDN_FETCH_INTERVAL_MS || 30000);
const SERVE_ALL_FILES = process.env.NAP_CDN_SERVE_ALL_FILES === '1';
const MISS_FETCH_INTERVAL_MS = 5000;
// 配信を許可する所有者。既定は Nyaitter と nyantorusabu (Client のフォーク)。
const ALLOWED_OWNERS = new Set(
    String(process.env.CDN_ALLOWED_OWNERS || 'Nyaitter,nyantorusabu')
        .split(',')
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean),
);
// 追加で許可するリポジトリ。「所有者/リポジトリ」をカンマ区切りで指定する。
const ALLOWED_REPOS = new Set(
    String(process.env.CDN_ALLOWED_REPOS || '')
        .split(',')
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean),
);
function isAllowedRepo(owner, repo) {
    return ALLOWED_OWNERS.has(owner.toLowerCase()) || ALLOWED_REPOS.has(`${owner}/${repo}`.toLowerCase());
}

const REPOS_DIR = path.join(DATA_DIR, 'repos');
fs.mkdirSync(REPOS_DIR, { recursive: true });
const ARCHIVES_DIR = path.join(DATA_DIR, 'archives');
fs.mkdirSync(ARCHIVES_DIR, { recursive: true });
const SNAPSHOTS_DIR = path.join(DATA_DIR, 'snapshots');
fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });

const ID_PATTERN = /^[0-9a-f]{64}(-[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const CODE_PATTERN = /^[0-9a-z]{3,}$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// ページ: ホスト名にリポジトリを割り当て、その最新の正式版をサイトとして配信する。
function parsePages(text) {
    const pages = new Map();
    if (!text) return pages;
    try {
        for (const [host, repo] of Object.entries(JSON.parse(text))) {
            const parts = String(repo).split('/');
            if (parts.length !== 2 || !SEGMENT_PATTERN.test(parts[0]) || !SEGMENT_PATTERN.test(parts[1])) continue;
            pages.set(host.toLowerCase(), { owner: parts[0], repo: parts[1] });
        }
    } catch {
        console.error('NAP_PAGES の形式が不正です');
    }
    return pages;
}
const PAGES = parsePages(process.env.NAP_PAGES);
const staticResponsePolicy = createStaticResponsePolicy({
    pages: PAGES,
    isAllowedRepo,
    frameSources: process.env.NAP_PAGE_FRAME_SOURCES,
    rawPolicies: process.env.NAP_RAW_STATIC_POLICIES,
});

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
    '.gz': 'application/gzip',
    '.bin': 'application/octet-stream',
};

const FILE_SECURITY_HEADERS = {
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()',
};

const HTML_CSP = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "script-src 'self' https:",
    "frame-src 'self' https://challenges.cloudflare.com https://www.youtube.com https://www.youtube-nocookie.com https://embed.nicovideo.jp https://w.soundcloud.com https://oauth.telegram.org https://t.me https://pagead2.googlesyndication.com https://googleads.g.doubleclick.net https://tpc.googlesyndication.com",
    "style-src 'self' 'unsafe-inline' https:",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com",
    "connect-src 'self' https: wss:",
    "worker-src 'self'",
    "manifest-src 'self'",
].join('; ');


// ルートで返す OpenAPI 文書。
const OPENAPI = {
    openapi: '3.0.3',
    info: {
        title: 'nap-cdn',
        version: '1.0.0',
        description:
            'NAP の配信サーバーです。',
    },
    servers: [{ url: '/' }],
    paths: {
        '/': {
            get: {
                summary: '使い方',
                operationId: 'getUsage',
                responses: {
                    '200': {
                        description: 'この OpenAPI 文書',
                        content: { 'application/json': { schema: { type: 'object' } } },
                    },
                },
            },
        },
        '/healthz': {
            get: {
                summary: '生存確認',
                operationId: 'getHealth',
                responses: {
                    '200': {
                        description: 'ok と返ります',
                        content: { 'text/plain': { schema: { type: 'string' } } },
                    },
                },
            },
        },
        '/api/spec': {
            get: {
                summary: '仕様書',
                operationId: 'getSpec',
                responses: {
                    '200': {
                        description: 'この OpenAPI 文書',
                        content: { 'application/json': { schema: { type: 'object' } } },
                    },
                },
            },
        },
        '/api/repos/{owner}/{repo}': {
            get: {
                summary: 'パッケージの情報',
                operationId: 'getRepo',
                parameters: [
                    { name: 'owner', in: 'path', required: true, schema: { type: 'string' }, description: '所有者。GitHub のユーザー名または組織名' },
                    { name: 'repo', in: 'path', required: true, schema: { type: 'string' }, description: 'リポジトリ名' },
                ],
                responses: {
                    '200': {
                        description: '宣言・版の総数・最新版',
                        content: { 'application/json': { schema: { $ref: '#/components/schemas/RepoInfo' } } },
                    },
                    '404': { $ref: '#/components/responses/NotFound' },
                },
            },
        },
        '/api/repos/{owner}/{repo}/versions': {
            get: {
                summary: '版の一覧',
                operationId: 'listVersions',
                parameters: [
                    { name: 'owner', in: 'path', required: true, schema: { type: 'string' } },
                    { name: 'repo', in: 'path', required: true, schema: { type: 'string' } },
                    { name: 'limit', in: 'query', required: false, schema: { type: 'integer', default: 30, maximum: 100 }, description: '一度に返す数' },
                    { name: 'cursor', in: 'query', required: false, schema: { type: 'string' }, description: '続きを取得するための位置。前の応答の next_cursor' },
                ],
                responses: {
                    '200': {
                        description: '新しい順の版の一覧',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    required: ['versions', 'has_next', 'next_cursor'],
                                    properties: {
                                        versions: {
                                            type: 'array',
                                            items: { $ref: '#/components/schemas/VersionEntry' },
                                        },
                                        has_next: { type: 'boolean' },
                                        next_cursor: { type: 'string', nullable: true },
                                    },
                                },
                            },
                        },
                    },
                    '404': { $ref: '#/components/responses/NotFound' },
                },
            },
        },
        '/api/repos/{owner}/{repo}/versions/{ref}': {
            get: {
                summary: '版の詳細',
                operationId: 'getVersion',
                parameters: [
                    { name: 'owner', in: 'path', required: true, schema: { type: 'string' } },
                    { name: 'repo', in: 'path', required: true, schema: { type: 'string' } },
                    {
                        name: 'ref',
                        in: 'path',
                        required: true,
                        schema: { type: 'string' },
                        description: '版ID、「版ID-ラベル」、版コードのいずれか',
                    },
                ],
                responses: {
                    '200': {
                        description: '版の説明とマニフェストを含む詳細',
                        content: { 'application/json': { schema: { $ref: '#/components/schemas/VersionDetail' } } },
                    },
                    '404': { $ref: '#/components/responses/NotFound' },
                },
            },
        },
        '/api/repos/{owner}/{repo}/versions/{ref}/archive.zip': {
            get: {
                summary: '版の ZIP',
                operationId: 'getVersionArchive',
                parameters: [
                    { name: 'owner', in: 'path', required: true, schema: { type: 'string' } },
                    { name: 'repo', in: 'path', required: true, schema: { type: 'string' } },
                    {
                        name: 'ref',
                        in: 'path',
                        required: true,
                        schema: { type: 'string' },
                        description: '版ID、「版ID-ラベル」、版コードのいずれか',
                    },
                ],
                responses: {
                    '200': {
                        description: '版の全ファイルをまとめた ZIP',
                        content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } },
                    },
                    '404': { $ref: '#/components/responses/NotFound' },
                },
            },
        },
        '/api/search': {
            get: {
                summary: 'パッケージの検索',
                operationId: 'searchPackages',
                parameters: [
                    { name: 'q', in: 'query', required: false, schema: { type: 'string' }, description: 'キーワード。空白区切りで複数指定可' },
                    { name: 'limit', in: 'query', required: false, schema: { type: 'integer', default: 20, maximum: 100 } },
                ],
                responses: {
                    '200': {
                        description: '一致したパッケージの一覧',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    required: ['packages', 'total', 'has_next'],
                                    properties: {
                                        packages: {
                                            type: 'array',
                                            items: { $ref: '#/components/schemas/SearchResult' },
                                        },
                                        total: { type: 'integer', description: '候補の総数' },
                                        has_next: { type: 'boolean' },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
        '/{owner}/{repo}/{path}': {
            get: {
                summary: 'ファイルの配信',
                operationId: 'getFile',
                parameters: [
                    { name: 'owner', in: 'path', required: true, schema: { type: 'string' } },
                    { name: 'repo', in: 'path', required: true, schema: { type: 'string' } },
                    {
                        name: 'path',
                        in: 'path',
                        required: true,
                        schema: { type: 'string' },
                        description: '「<参照>/<ファイルのパス>」。参照は版ID、「版ID-ラベル」、版コード、タグやブランチの完全な名前、コミット、latest のいずれか。完全な名前はたとえば nap-index',
                    },
                ],
                responses: {
                    '200': {
                        description: 'ファイルの内容',
                        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
                    },
                    '404': { $ref: '#/components/responses/NotFound' },
                },
            },
        },
    },
    components: {
        responses: {
            NotFound: {
                description: '見つかりません',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
            },
        },
        schemas: {
            Error: {
                type: 'object',
                required: ['error'],
                properties: { error: { type: 'string' } },
            },
            VersionEntry: {
                type: 'object',
                required: ['id', 'code', 'tag', 'test', 'deprecated', 'commit', 'source', 'created_at'],
                properties: {
                    id: { type: 'string', description: '版ID' },
                    code: { type: 'string', nullable: true, description: '版コード' },
                    tag: { type: 'string', nullable: true, description: '開発中の版のラベル。正式版は null' },
                    test: { type: 'boolean', description: '開発中の版かどうか' },
                    deprecated: { type: 'boolean', description: '非推奨かどうか' },
                    commit: { type: 'string', description: '版の専用コミット' },
                    source: { type: 'string', nullable: true, description: '出典コミット' },
                    created_at: { type: 'string', format: 'date-time', description: '発行日時' },
                    description: { type: 'string', description: '版の説明' },
                },
            },
            VersionDetail: {
                allOf: [
                    { $ref: '#/components/schemas/VersionEntry' },
                    {
                        type: 'object',
                        required: ['repo', 'description', 'manifest'],
                        properties: {
                            repo: { type: 'string' },
                            description: { type: 'string', description: '版の説明' },
                            manifest: {
                                nullable: true,
                                type: 'object',
                                properties: {
                                    files: {
                                        type: 'object',
                                        description: 'ファイルのパスと、その内容の SHA-256',
                                        additionalProperties: { type: 'string' },
                                    },
                                    libraries: {
                                        type: 'object',
                                        description: '構成員',
                                        additionalProperties: { type: 'object' },
                                    },
                                    sizes: {
                                        type: 'object',
                                        description: 'ファイルのパスとバイト数',
                                        additionalProperties: { type: 'integer' },
                                    },
                                },
                            },
                        },
                    },
                ],
            },
            RepoInfo: {
                type: 'object',
                required: ['repo', 'name', 'description', 'declaration', 'version_count', 'latest'],
                properties: {
                    repo: { type: 'string' },
                    name: { type: 'string', description: 'パッケージ名' },
                    description: { type: 'string' },
                    declaration: { type: 'object', nullable: true, description: 'nap.json の内容' },
                    version_count: { type: 'integer', description: '版の総数' },
                    latest: { $ref: '#/components/schemas/VersionEntry', nullable: true },
                },
            },
            SearchResult: {
                type: 'object',
                required: ['repo', 'name', 'description', 'member_count'],
                properties: {
                    repo: { type: 'string' },
                    name: { type: 'string' },
                    description: { type: 'string' },
                    member_count: { type: 'integer', description: '構成員の数' },
                },
            },
        },
    },
};

function git(args, cwd) {
    return new Promise((resolve, reject) => {
        execFile(
            'git',
            args,
            { cwd, maxBuffer: 64 * 1024 * 1024 },
            (error, stdout, stderr) => {
                if (error) {
                    error.stderr = stderr;
                    reject(error);
                } else {
                    resolve(stdout);
                }
            },
        );
    });
}

async function gitText(args, cwd) {
    const out = await git(args, cwd);
    return out.toString('utf8').trim();
}

async function gitOk(args, cwd) {
    try {
        await git(args, cwd);
        return true;
    } catch {
        return false;
    }
}

// ---- リポジトリの管理 ----

const repoLocks = new Map();
function withRepoLock(key, fn) {
    const prev = repoLocks.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    repoLocks.set(
        key,
        next.catch(() => {}),
    );
    return next;
}

const lastFetchAt = new Map();
const lastMissFetchAt = new Map();

function repoKey(owner, repo) {
    return `${owner}/${repo}`.toLowerCase();
}

function repoDir(owner, repo) {
    return path.join(REPOS_DIR, owner.toLowerCase(), `${repo.toLowerCase()}.git`);
}

const existingRepos = new Set();

async function repoExists(dir) {
    if (existingRepos.has(dir)) return true;
    try {
        await fs.promises.access(path.join(dir, 'HEAD'));
        existingRepos.add(dir);
        return true;
    } catch {
        return false;
    }
}

// リポジトリの参照一覧を保持し、要求ごとの git rev-parse 乱発を防ぐ。
const refsCache = new Map();
const refsInFlight = new Map();

async function loadRefs(dir, { force = false } = {}) {
    if (!force && refsCache.has(dir)) return refsCache.get(dir);
    if (!force && refsInFlight.has(dir)) return refsInFlight.get(dir);
    const job = (async () => {
        const refs = new Map();
        let headRef = null;
        try {
            headRef = await gitText(['symbolic-ref', '--quiet', 'HEAD'], dir);
        } catch {
            headRef = null;
        }
        try {
            const out = (
                await git(['for-each-ref', '--format=%(refname) %(objectname) %(*objectname)'], dir)
            ).toString('utf8');
            for (const line of out.split('\n')) {
                if (!line) continue;
                const parts = line.split(' ');
                const refname = parts[0];
                const oid = parts[1];
                const peeled = parts[2] || '';
                if (refname && oid) refs.set(refname, peeled || oid);
            }
        } catch {}
        const headCommit = headRef ? refs.get(headRef) || null : null;
        const result = { refs, headRef, headCommit };
        refsCache.set(dir, result);
        return result;
    })();
    refsInFlight.set(dir, job);
    try {
        return await job;
    } finally {
        refsInFlight.delete(dir);
    }
}

async function ensureRepo(owner, repo) {
    if (!isAllowedRepo(owner, repo)) {
        const error = new Error('repository not allowed');
        error.code = 'ENOENT';
        throw error;
    }
    const key = repoKey(owner, repo);
    const dir = repoDir(owner, repo);
    if (await repoExists(dir)) return dir;
    return withRepoLock(key, async () => {
        if (await repoExists(dir)) return dir;
        const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
        await fs.promises.rm(tmp, { recursive: true, force: true });
        await fs.promises.mkdir(path.dirname(dir), { recursive: true });
        await git(['clone', '--mirror', '--quiet', `${UPSTREAM}/${owner}/${repo}.git`, tmp]);
        await fs.promises.rename(tmp, dir);
        existingRepos.add(dir);
        lastFetchAt.set(key, Date.now());
        declarationCache.delete(dir);
        refsCache.delete(dir);
        return dir;
    });
}

async function fetchRepo(owner, repo, { miss = false, wait = true } = {}) {
    const key = repoKey(owner, repo);
    const dir = repoDir(owner, repo);
    const now = Date.now();
    const table = miss ? lastMissFetchAt : lastFetchAt;
    const interval = miss ? MISS_FETCH_INTERVAL_MS : FETCH_INTERVAL_MS;
    if (now - (table.get(key) || 0) < interval) return;
    table.set(key, now);
    const job = withRepoLock(key, async () => {
        try {
            await git(['fetch', '--prune', '--quiet', 'origin'], dir);
            lastFetchAt.set(key, Date.now());
            declarationCache.delete(dir);
            const info = await loadRefs(dir, { force: true });
            const prev = snapshotCache.get(key);
            if (info.headCommit && (!prev || prev.head !== info.headCommit)) {
                // 新しい先頭コミットが来ていれば裏で組み立て、完了までは前の版を配信し続ける。
                ensureSnapshotBuild(owner, repo, dir, info.headCommit).catch((err) => {
                    console.error('background snapshot:', err && err.message);
                });
            }
        } catch {
            // 取り寄せに失敗しても、手元の内容で配信を続ける。
        }
    });
    if (wait) await job;
    else job.catch(() => {});
}

// ---- 索引と宣言 ----

const indexCache = new Map();
const indexInFlight = new Map();

async function readIndex(dir) {
    const { refs } = await loadRefs(dir);
    const headSha = refs.get('refs/tags/nap-index') || refs.get('refs/heads/nap/index') || null;
    if (!headSha) return { entries: [], headSha: null };
    const cached = indexCache.get(dir);
    if (cached && cached.headSha === headSha) return cached;
    const flightKey = `${dir}\n${headSha}`;
    if (indexInFlight.has(flightKey)) return indexInFlight.get(flightKey);
    const job = (async () => {
        const head = JSON.parse(await gitText(['show', `${headSha}:index.json`], dir));
        const chunkFiles = (head.chunks || []).map((c) => `${headSha}:${c.file}`);
        const entries = [];
        if (chunkFiles.length > 0) {
            const blobs = await snapshots.batchReadObjects(dir, chunkFiles);
            for (const spec of chunkFiles) {
                const buf = blobs.get(spec);
                if (!buf) continue;
                const part = JSON.parse(buf.toString('utf8'));
                if (Array.isArray(part)) entries.push(...part);
            }
        }
        const result = { entries, headSha };
        indexCache.set(dir, result);
        return result;
    })();
    indexInFlight.set(flightKey, job);
    try {
        return await job;
    } finally {
        indexInFlight.delete(flightKey);
    }
}

const declarationCache = new Map();

// 宣言。取り寄せで内容が変わるまで保持する。
async function readDeclaration(dir) {
    if (declarationCache.has(dir)) return declarationCache.get(dir);
    let doc = null;
    try {
        const headRef = await gitText(['symbolic-ref', '--quiet', 'HEAD'], dir);
        const text = await gitText(['show', `${headRef}:nap.json`], dir);
        const parsed = JSON.parse(text);
        doc = parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        doc = null;
    }
    declarationCache.set(dir, doc);
    return doc;
}

// 互換のため残す (allowlist 済みリポジトリが存在するかどうか)。

const descriptionCache = new Map();

// 複数版の説明を1回の git log --no-walk --stdin でまとめて読む。
async function preloadDescriptions(dir, entries) {
    const missing = [];
    const seen = new Set();
    for (const entry of entries) {
        if (!entry || !entry.commit || entry.snapshotManifest) continue;
        if (descriptionCache.has(entry.commit) || seen.has(entry.commit)) continue;
        seen.add(entry.commit);
        missing.push(entry.commit);
    }
    if (missing.length === 0) return;
    try {
        const out = await new Promise((resolve, reject) => {
            const child = execFile(
                'git',
                ['-C', dir, 'log', '--no-walk=unsorted', '--stdin', '--format=%H%x1f%b%x1e'],
                { maxBuffer: 64 * 1024 * 1024 },
                (error, stdout) => {
                    if (error) reject(error);
                    else resolve(stdout.toString('utf8'));
                },
            );
            child.stdin.end(`${missing.join('\n')}\n`);
        });
        for (const rec of out.split('\x1e')) {
            const trimmed = rec.replace(/^\n+/, '');
            if (!trimmed) continue;
            const sep = trimmed.indexOf('\x1f');
            if (sep < 0) continue;
            const sha = trimmed.slice(0, sep).trim();
            const body = trimmed.slice(sep + 1).trim();
            if (sha) descriptionCache.set(sha, body);
        }
    } catch {
        // 個別取得へフォールバックする。
    }
}

// 版の説明。専用コミットの本文がそのまま説明になる。コミットは変わらないため保持する。
async function versionDescription(dir, entry) {
    if (!entry || !entry.commit || entry.snapshotManifest) return '';
    if (descriptionCache.has(entry.commit)) {
        return descriptionCache.get(entry.commit);
    }
    let description = '';
    try {
        description = (await gitText(['log', '-1', '--format=%b', entry.commit], dir)).trim();
    } catch {
        return '';
    }
    descriptionCache.set(entry.commit, description);
    return description;
}

async function presentEntryWithDescription(dir, entry, style) {
    return { ...presentEntry(entry, style), description: await versionDescription(dir, entry) };
}

function presentEntry(entry, style) {
    const presented = {
        id: entry.id,
        code: entry.code || null,
        tag: entry.tag || null,
        test: Boolean(entry.tag),
        deprecated: Boolean(entry.deprecated),
        commit: entry.commit,
        source: entry.source || null,
    };
    if (style === 'api') presented.created_at = entry.at;
    else presented.at = entry.at;
    return presented;
}

// API が返す最新。既定ブランチから組み立てたスナップショットの版IDが索引にあればその項目、
// 無ければ組み立てた内容を表す項目を返す。
async function latestEntryFor(owner, repo, dir, entries) {
    let snap = null;
    try {
        snap = await buildLatestSnapshot(owner, repo, dir);
    } catch (error) {
        console.error('snapshot:', error && error.message);
    }
    if (!snap) return latestOf(entries);
    const hit = entries.find((e) => e.id === snap.id && !e.tag);
    if (hit) return hit;
    return {
        id: snap.id,
        code: null,
        tag: null,
        deprecated: false,
        commit: snap.commit,
        source: snap.head,
        at: snap.at || new Date().toISOString(),
    };
}

// 組み立てた最新スナップショットが索引に無ければ、一覧の末尾 (新しい側) に加える。
async function withSnapshotLatest(owner, repo, dir, entries) {
    let snap = null;
    try {
        snap = await buildLatestSnapshot(owner, repo, dir);
    } catch {
        return entries;
    }
    if (!snap || entries.some((e) => e.id === snap.id)) return entries;
    const entry = await latestEntryFor(owner, repo, dir, entries);
    return entry && entry.id === snap.id ? [...entries, entry] : entries;
}

function latestOf(entries) {
    let latest = null;
    for (const entry of entries) {
        if (!entry.tag && !entry.deprecated) latest = entry;
    }
    return latest;
}

// ---- 参照の解決 ----

async function revParseCommit(dir, ref) {
    try {
        return await gitText(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir);
    } catch {
        return null;
    }
}

const refCache = new Map();

// refText をコミットへ解決する。immutable はタグ・コミット・版ID・版コード由来。
// immutable な解決結果は変わらないため保持する。
async function resolveRef(dir, refText, owner, repo) {
    if (!refText || refText.includes('..')) return null;
    const key = `${dir}\n${refText}`;
    if (refCache.has(key)) return refCache.get(key);
    const resolved = await resolveRefFresh(dir, refText, owner, repo);
    if (resolved && resolved.immutable) refCache.set(key, resolved);
    return resolved;
}

async function resolveRefFresh(dir, refText, owner, repo) {
    const { refs } = await loadRefs(dir);
    // タグ・ブランチの完全な名前 (メモリ上の refsCache で即座に判定)
    const tagCommit = refs.get(`refs/tags/${refText}`);
    if (tagCommit) return { commit: tagCommit, immutable: true };
    const headCommit = refs.get(`refs/heads/${refText}`);
    if (headCommit) return { commit: headCommit, immutable: false };

    // 版ID または ID-ラベル
    if (ID_PATTERN.test(refText)) {
        const commit = refs.get(`refs/tags/nap/${refText}`);
        if (commit) {
            const { entries } = await readIndex(dir);
            const idPart = refText.slice(0, 64);
            const label = refText.length > 65 ? refText.slice(65) : null;
            const entry = entries.find(
                (e) => e.id === idPart && (label ? e.tag === label : !e.tag),
            );
            return { commit, immutable: true, sourceCommit: entry?.source || null };
        }
    }
    // 版コード
    if (CODE_PATTERN.test(refText) && !ID_PATTERN.test(refText)) {
        const { entries } = await readIndex(dir);
        const hit = entries.find((entry) => entry.code === refText);
        if (hit) {
            const tag = `refs/tags/nap/${hit.id}${hit.tag ? `-${hit.tag}` : ''}`;
            const commit = refs.get(tag) || (await revParseCommit(dir, tag));
            if (commit) return { commit, immutable: true, sourceCommit: hit.source || null };
        }
    }
    // 既定ブランチから組み立てた最新スナップショットの版ID
    if (owner && repo && /^[0-9a-f]{64}$/.test(refText)) {
        try {
            const snap = await buildLatestSnapshot(owner, repo, dir);
            if (snap && snap.id === refText) {
                return { commit: snap.commit, immutable: true, sourceCommit: snap.sourceCommit };
            }
        } catch {
            // 組み立てられないときは他の解決に任せる。
        }
    }
    // コミット SHA そのもの
    if (/^[0-9a-f]{7,64}$/.test(refText)) {
        const commit = await revParseCommit(dir, refText);
        if (commit) return { commit, immutable: true };
    }
    return null;
}

const snapshots = createSnapshotBuilder({ git, gitText, ensureRepo, fetchRepo });
const snapshotCache = new Map();
const snapshotInFlight = new Map();

function snapshotDiskPath(owner, repo, suffix) {
    return path.join(SNAPSHOTS_DIR, `${owner.toLowerCase()}__${repo.toLowerCase()}__${suffix}.json`);
}

async function readSnapshotFromDisk(dir, filePath) {
    try {
        const raw = await fs.promises.readFile(filePath, 'utf8');
        const doc = JSON.parse(raw);
        if (!doc || !doc.head || !doc.id || !doc.commit || typeof doc.manifest !== 'string') return null;
        const type = await gitObjectType(dir, doc.commit);
        if (type !== 'commit' && type !== 'tree') return null;
        return {
            head: doc.head,
            id: doc.id,
            commit: doc.commit,
            sourceCommit: doc.sourceCommit || null,
            manifest: Buffer.from(doc.manifest, 'utf8'),
            at: doc.at || null,
        };
    } catch {
        return null;
    }
}

async function writeSnapshotToDisk(owner, repo, result) {
    const payload = JSON.stringify({
        head: result.head,
        id: result.id,
        commit: result.commit,
        sourceCommit: result.sourceCommit || null,
        manifest: result.manifest.toString('utf8'),
        at: result.at || null,
    });
    for (const suffix of [result.head, 'last']) {
        const target = snapshotDiskPath(owner, repo, suffix);
        const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        try {
            await fs.promises.writeFile(tmp, payload, 'utf8');
            await fs.promises.rename(tmp, target);
        } catch {
            await fs.promises.rm(tmp, { force: true }).catch(() => {});
        }
    }
}

// 同一リポジトリ・同一コミットの組み立ては1回だけに集約する。
function ensureSnapshotBuild(owner, repo, dir, head) {
    const key = repoKey(owner, repo);
    const flightKey = `${key}@${head}`;
    if (snapshotInFlight.has(flightKey)) return snapshotInFlight.get(flightKey);
    const job = (async () => {
        const fromDisk = await readSnapshotFromDisk(dir, snapshotDiskPath(owner, repo, head));
        if (fromDisk && fromDisk.head === head) {
            snapshotCache.set(key, fromDisk);
            return fromDisk;
        }
        const built = await snapshots.build(dir, head);
        let commit = null;
        let sourceCommit = null;
        const { refs } = await loadRefs(dir);
        const tagged = refs.get(`refs/tags/nap/${built.id}`) || null;
        if (tagged && (await snapshots.treeMatches(dir, tagged, built.files))) {
            commit = tagged;
            const { entries } = await readIndex(dir);
            const entry = entries.find((e) => e.id === built.id && !e.tag);
            sourceCommit = entry?.source || null;
        } else {
            commit = await snapshots.writeTree(dir, built.files);
        }
        let at = null;
        try {
            at = new Date(await gitText(['log', '-1', '--format=%cI', head], dir)).toISOString();
        } catch {
            at = new Date().toISOString();
        }
        const result = { head, id: built.id, commit, sourceCommit, manifest: built.manifest, at };
        snapshotCache.set(key, result);
        await writeSnapshotToDisk(owner, repo, result);
        return result;
    })();
    snapshotInFlight.set(flightKey, job);
    job.catch(() => {}).finally(() => {
        if (snapshotInFlight.get(flightKey) === job) snapshotInFlight.delete(flightKey);
    });
    return job;
}

// 既定ブランチの先頭から組み立てたスナップショット。
// 既に前の版があれば即座に返し、新しい版は裏で組み立てる (stale-while-revalidate)。
async function buildLatestSnapshot(owner, repo, dir, { allowStale = true } = {}) {
    const { headCommit: head } = await loadRefs(dir);
    if (!head) return null;
    const key = repoKey(owner, repo);
    const cached = snapshotCache.get(key);
    if (cached && cached.head === head) return cached;
    if (cached && allowStale) {
        ensureSnapshotBuild(owner, repo, dir, head).catch((err) => {
            console.error('snapshot refresh:', err && err.message);
        });
        return cached;
    }
    const exactDisk = await readSnapshotFromDisk(dir, snapshotDiskPath(owner, repo, head));
    if (exactDisk && exactDisk.head === head) {
        snapshotCache.set(key, exactDisk);
        return exactDisk;
    }
    if (allowStale) {
        const lastDisk = await readSnapshotFromDisk(dir, snapshotDiskPath(owner, repo, 'last'));
        if (lastDisk) {
            snapshotCache.set(key, lastDisk);
            ensureSnapshotBuild(owner, repo, dir, head).catch((err) => {
                console.error('snapshot refresh:', err && err.message);
            });
            return lastDisk;
        }
    }
    return ensureSnapshotBuild(owner, repo, dir, head);
}

// latest の解決。既定ブランチの先頭から組み立てたスナップショットを指す。
async function resolveLatestSite(dir, owner, repo) {
    const snap = await buildLatestSnapshot(owner, repo, dir);
    if (!snap) return null;
    return { commit: snap.commit, immutable: false, sourceCommit: snap.sourceCommit, snapshotId: snap.id };
}

// コミット/ツリー内の全ファイルとフォルダを1回の ls-tree で取得して保持する。
const TREE_CACHE_LIMIT = 64;
const treeEntriesCache = new Map();
const treeEntriesInFlight = new Map();

async function loadTreeEntries(dir, treeish) {
    const key = `${dir}\n${treeish}`;
    if (treeEntriesCache.has(key)) {
        const val = treeEntriesCache.get(key);
        treeEntriesCache.delete(key);
        treeEntriesCache.set(key, val);
        return val;
    }
    if (treeEntriesInFlight.has(key)) return treeEntriesInFlight.get(key);
    const job = (async () => {
        const out = (await git(['ls-tree', '-r', '-l', '-z', treeish], dir)).toString('utf8');
        const files = new Map();
        const dirs = new Set();
        for (const record of out.split('\0')) {
            if (!record) continue;
            const tab = record.indexOf('\t');
            if (tab < 0) continue;
            const rel = record.slice(tab + 1);
            const meta = record.slice(0, tab).trim().split(/\s+/);
            // mode type oid size
            if (meta.length >= 4 && meta[1] === 'blob') {
                const oid = meta[2];
                const size = Number(meta[3]);
                files.set(rel, { oid, size: Number.isFinite(size) ? size : -1 });
                let slash = rel.lastIndexOf('/');
                while (slash > 0) {
                    const parent = rel.slice(0, slash);
                    if (dirs.has(parent)) break;
                    dirs.add(parent);
                    slash = parent.lastIndexOf('/');
                }
            }
        }
        const result = { files, dirs };
        treeEntriesCache.set(key, result);
        while (treeEntriesCache.size > TREE_CACHE_LIMIT) {
            const oldest = treeEntriesCache.keys().next().value;
            treeEntriesCache.delete(oldest);
        }
        return result;
    })();
    treeEntriesInFlight.set(key, job);
    try {
        return await job;
    } finally {
        treeEntriesInFlight.delete(key);
    }
}

// 対象はコミット起点のパスで変わらないため、種類は保持する。
const objectTypeCache = new Map();

async function gitObjectType(dir, target) {
    const colon = target.indexOf(':');
    if (colon === 40 && /^[0-9a-f]{40}$/.test(target.slice(0, 40))) {
        const treeish = target.slice(0, 40);
        const rel = target.slice(41);
        if (rel === '') return 'tree';
        try {
            const { files, dirs } = await loadTreeEntries(dir, treeish);
            if (files.has(rel)) return 'blob';
            if (dirs.has(rel)) return 'tree';
            return null;
        } catch {
            // fallback to cat-file -t
        }
    }
    const key = `${dir}\n${target}`;
    if (objectTypeCache.has(key)) return objectTypeCache.get(key);
    let type = null;
    try {
        type = (await gitText(['cat-file', '-t', target], dir)).trim();
    } catch {
        type = null;
    }
    objectTypeCache.set(key, type);
    return type;
}

function validFilePath(filePath) {
    if (!filePath || filePath.startsWith('/') || filePath.includes('\\')) return false;
    return filePath.split('/').every((seg) => seg !== '..' && seg !== '');
}

// ---- 応答 ----

function sendJson(res, status, body, cacheControl) {
    const text = `${JSON.stringify(body, null, 2)}\n`;
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': cacheControl || 'no-store',
    });
    res.end(text);
}

function sendError(res, status, message) {
    sendJson(res, status, { error: message });
}

// 版のファイル内容。コミットは変わらないため、一度読んだ内容は保持する。
// 保持量には上限を設け、超えた分は古いものから捨てる。
const BLOB_CACHE_LIMIT_BYTES = 128 * 1024 * 1024;
const BLOB_CACHE_FILE_LIMIT_BYTES = 16 * 1024 * 1024;
const blobCache = new Map();
let blobCacheBytes = 0;

function storeBlob(key, buf) {
    const old = blobCache.get(key);
    if (old) blobCacheBytes -= old.length;
    blobCache.delete(key);
    blobCache.set(key, buf);
    if (buf) blobCacheBytes += buf.length;
    while (blobCacheBytes > BLOB_CACHE_LIMIT_BYTES && blobCache.size > 1) {
        const oldest = blobCache.keys().next().value;
        const value = blobCache.get(oldest);
        blobCache.delete(oldest);
        if (value) blobCacheBytes -= value.length;
    }
}

function gitBuffer(args, cwd) {
    return new Promise((resolve, reject) => {
        execFile(
            'git',
            args,
            { cwd, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' },
            (error, stdout) => {
                if (error) reject(error);
                else resolve(stdout);
            },
        );
    });
}

// リポジトリごとに常駐する git cat-file --batch ワーカー (無通信 30 秒で自動終了)。
// 1ファイルごとにプロセスを起動せず、並列要求を1本のパイプでさばく。
const BATCH_IDLE_MS = 30000;
const batchReaders = new Map();

function getBatchReader(dir) {
    let reader = batchReaders.get(dir);
    if (reader && !reader.closed) return reader;
    const child = spawn('git', ['-C', dir, 'cat-file', '--batch'], {
        stdio: ['pipe', 'pipe', 'ignore'],
    });
    reader = {
        child,
        closed: false,
        queue: [],
        state: 'header',
        expectedSize: 0,
        buf: Buffer.alloc(0),
        timer: null,
        resetIdle() {
            if (this.timer) clearTimeout(this.timer);
            this.timer = setTimeout(() => {
                if (this.queue.length === 0 && !this.closed) {
                    this.close();
                }
            }, BATCH_IDLE_MS);
            if (this.timer.unref) this.timer.unref();
        },
        close(err) {
            if (this.closed) return;
            this.closed = true;
            if (this.timer) clearTimeout(this.timer);
            if (batchReaders.get(dir) === this) batchReaders.delete(dir);
            try {
                this.child.stdin.end();
            } catch {}
            if (err) {
                try {
                    this.child.kill();
                } catch {}
            }
            while (this.queue.length > 0) {
                const item = this.queue.shift();
                item.reject(err || new Error('git cat-file --batch closed'));
            }
        },
        read(spec) {
            return new Promise((resolve, reject) => {
                if (this.closed) {
                    reject(new Error('reader closed'));
                    return;
                }
                this.queue.push({ resolve, reject });
                this.resetIdle();
                this.child.stdin.write(`${spec}\n`);
            });
        },
    };
    child.on('error', (err) => reader.close(err));
    child.stdin.on('error', (err) => reader.close(err));
    child.on('close', () => reader.close(new Error('git cat-file --batch exited')));
    child.stdout.on('data', (chunk) => {
        if (reader.closed) return;
        reader.buf = reader.buf.length === 0 ? chunk : Buffer.concat([reader.buf, chunk]);
        while (!reader.closed && reader.queue.length > 0) {
            if (reader.state === 'header') {
                const nl = reader.buf.indexOf(0x0a);
                if (nl < 0) break;
                const line = reader.buf.subarray(0, nl).toString('utf8');
                reader.buf = reader.buf.subarray(nl + 1);
                if (line.endsWith(' missing')) {
                    const item = reader.queue.shift();
                    item.resolve(null);
                    reader.resetIdle();
                    continue;
                }
                const parts = line.split(' ');
                const size = Number(parts[2]);
                if (parts.length < 3 || !Number.isFinite(size) || size < 0) {
                    reader.close(new Error(`invalid cat-file --batch header: ${line}`));
                    return;
                }
                reader.expectedSize = size;
                reader.state = 'body';
            } else {
                if (reader.buf.length < reader.expectedSize + 1) break;
                const content = Buffer.from(reader.buf.subarray(0, reader.expectedSize));
                reader.buf = reader.buf.subarray(reader.expectedSize + 1);
                reader.state = 'header';
                const item = reader.queue.shift();
                item.resolve(content);
                reader.resetIdle();
            }
        }
    });
    batchReaders.set(dir, reader);
    reader.resetIdle();
    return reader;
}

async function readBlobViaBatch(dir, spec) {
    try {
        return await getBatchReader(dir).read(spec);
    } catch {
        return gitBuffer(['cat-file', 'blob', spec], dir);
    }
}

const blobInFlight = new Map();

// 戻り値: Buffer は内容、null は存在しない、undefined は保持対象外の大きなファイル。
async function loadBlob(dir, target) {
    const key = `${dir}\n${target}`;
    if (blobCache.has(key)) {
        const buf = blobCache.get(key);
        blobCache.delete(key);
        blobCache.set(key, buf);
        return buf;
    }
    if (blobInFlight.has(key)) return blobInFlight.get(key);
    const job = (async () => {
        let size;
        let readSpec = target;
        const colon = target.indexOf(':');
        if (colon === 40 && /^[0-9a-f]{40}$/.test(target.slice(0, 40))) {
            try {
                const { files } = await loadTreeEntries(dir, target.slice(0, 40));
                const entry = files.get(target.slice(41));
                if (!entry) {
                    storeBlob(key, null);
                    return null;
                }
                size = entry.size;
                readSpec = entry.oid;
            } catch {
                // fallback
            }
        }
        if (size === undefined || size < 0) {
            try {
                size = Number(await gitText(['cat-file', '-s', target], dir));
            } catch {
                storeBlob(key, null);
                return null;
            }
        }
        if (!Number.isFinite(size) || size > BLOB_CACHE_FILE_LIMIT_BYTES) return undefined;
        let buf;
        try {
            buf = await readBlobViaBatch(dir, readSpec);
        } catch {
            storeBlob(key, null);
            return null;
        }
        if (!buf || buf.length !== size) {
            storeBlob(key, null);
            return null;
        }
        storeBlob(key, buf);
        return buf;
    })();
    blobInFlight.set(key, job);
    try {
        return await job;
    } finally {
        blobInFlight.delete(key);
    }
}

async function serveFile(req, res, dir, resolved, filePath, policy) {
    const target = `${resolved.commit}:${filePath}`;
    const extension = path.extname(filePath).toLowerCase();
    const type = MIME_TYPES[extension] || 'application/octet-stream';
    const versionCache = resolved.immutable
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=60';
    const headers = {
        'Content-Type': type,
        ...(!policy ? { 'Access-Control-Allow-Origin': '*' } : {}),
        'Cache-Control': path.basename(filePath) === 'sw.js' ? 'no-cache' : versionCache,
    };
    if (extension === '.html') headers['Content-Security-Policy'] = staticResponsePolicy.pageCsp(req, HTML_CSP);
    if (policy) Object.assign(headers, policy);
    const buf = await loadBlob(dir, target);
    if (buf === null) {
        sendError(res, 404, 'ファイルが見つかりません');
        return;
    }
    if (buf !== undefined) {
        res.writeHead(200, {
            ...headers,
            'Content-Length': buf.length,
        });
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        res.end(buf);
        return;
    }
    // 大きなファイルは保持せず、従来どおり流す。
    if (!(await gitOk(['cat-file', '-e', target], dir))) {
        sendError(res, 404, 'ファイルが見つかりません');
        return;
    }
    const size = Number(await gitText(['cat-file', '-s', target], dir));
    res.writeHead(200, {
        ...headers,
        'Content-Length': size,
    });
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    const child = spawn('git', ['-C', dir, 'cat-file', 'blob', target], {
        stdio: ['ignore', 'pipe', 'ignore'],
    });
    child.stdout.pipe(res);
    child.on('error', () => res.destroy());
}

// サイトとしての配信。フォルダには index.html を返し、末尾に / が無ければ付け直す。
// 版の参照では、版に無いファイルを版の出典から返す。
async function serveSiteFile(req, res, dir, resolved, filePath, pathname, rawRoute) {
    for (const [name, value] of Object.entries(FILE_SECURITY_HEADERS)) {
        res.setHeader(name, value);
    }
    const segments = filePath.toLowerCase().split('/');
    const name = segments.pop();
    if (!SERVE_ALL_FILES && (segments.includes('tests') || name === 'tests' ||
        name === 'nap.json' || name.endsWith('.cjs'))) {
        sendError(res, 404, 'ファイルが見つかりません');
        return;
    }
    let commit = resolved.commit;
    let target = filePath;
    let type = target === '' ? 'tree' : await gitObjectType(dir, `${commit}:${target}`);
    if (type === null && resolved.sourceCommit) {
        const sourceType = await gitObjectType(dir, `${resolved.sourceCommit}:${target}`);
        if (sourceType !== null) {
            commit = resolved.sourceCommit;
            type = sourceType;
        }
    }
    if (type === 'tree') {
        if (pathname && !pathname.endsWith('/')) {
            res.writeHead(301, {
                Location: `${pathname}/`,
                'Access-Control-Allow-Origin': '*',
            });
            res.end();
            return;
        }
        target = target === '' ? 'index.html' : `${target}/index.html`;
        if (
            commit === resolved.commit &&
            resolved.sourceCommit &&
            (await gitObjectType(dir, `${commit}:${target}`)) === null &&
            (await gitObjectType(dir, `${resolved.sourceCommit}:${target}`)) !== null
        ) {
            commit = resolved.sourceCommit;
        }
    }
    await serveFile(req, res, dir, { commit, immutable: resolved.immutable }, target, staticResponsePolicy.rawHeaders(req,rawRoute,target));
}

// ---- ルーティング ----

// ページ: 割り当てられたリポジトリの最新スナップショットを、そのままサイトとして配信する。
async function handlePage(req, res, page, segments, pathname) {
    const dir = await ensureRepo(page.owner, page.repo);
    fetchRepo(page.owner, page.repo, { wait: false });
    if (!(await repoExists(dir))) {
        sendError(res, 404, 'NAP のリポジトリではありません');
        return;
    }
    const resolved = await resolveLatestSite(dir, page.owner, page.repo);
    if (!resolved) {
        sendError(res, 404, '見つかりません');
        return;
    }
    const filePath = segments.join('/');
    if (filePath !== '' && !validFilePath(filePath)) {
        sendError(res, 404, '見つかりません');
        return;
    }
    await serveSiteFile(req, res, dir, resolved, filePath, pathname);
}

function pageForHost(req) {
    const host = String(req.headers.host || '').split(':')[0].toLowerCase();
    return PAGES.get(host) || null;
}

async function handleRaw(req, res, owner, repo, rest, pathname) {
    const dir = await ensureRepo(owner, repo);
    if (!(await repoExists(dir))) {
        await fetchRepo(owner, repo, { miss: true });
        if (!(await repoExists(dir))) {
            sendError(res, 404, 'NAP のリポジトリではありません');
            return;
        }
    }
    const resolveAny = async (refText) =>
        refText === 'latest' ? resolveLatestSite(dir, owner, repo) : resolveRef(dir, refText, owner, repo);
    // 参照は最大で残りの全て、最小で1要素。長い参照から順に試す。
    for (let k = rest.length; k >= 1; k--) {
        const refText = rest.slice(0, k).join('/');
        const filePath = rest.slice(k).join('/');
        if (filePath !== '' && !validFilePath(filePath)) continue;
        const resolved = await resolveAny(refText);
        if (!resolved) continue;
        if (!resolved.immutable) {
            fetchRepo(owner, repo, { wait: false });
        }
        await serveSiteFile(req, res, dir, resolved, filePath, pathname, { owner, repo, ref: refText });
        return;
    }
    // どの参照でも解決できなければ、未取り寄せの可能性があるので1回だけ取り寄せて再試行。
    await fetchRepo(owner, repo, { miss: true });
    for (let k = rest.length; k >= 1; k--) {
        const refText = rest.slice(0, k).join('/');
        const filePath = rest.slice(k).join('/');
        if (filePath !== '' && !validFilePath(filePath)) continue;
        const resolved = await resolveAny(refText);
        if (!resolved) continue;
        await serveSiteFile(req, res, dir, resolved, filePath, pathname, { owner, repo, ref: refText });
        return;
    }
    sendError(res, 404, '見つかりません');
}

async function handleRepoInfo(req, res, owner, repo, style) {
    const dir = await ensureRepo(owner, repo);
    fetchRepo(owner, repo, { wait: false });
    if (!(await repoExists(dir))) {
        sendError(res, 404, 'NAP のリポジトリではありません');
        return;
    }
    const declaration = await readDeclaration(dir);
    const { entries } = await readIndex(dir);
    const latest = await latestEntryFor(owner, repo, dir, entries);
    sendJson(
        res,
        200,
        {
            repo: `${owner}/${repo}`,
            name: declaration && declaration.name ? declaration.name : repo.toLowerCase(),
            description:
                declaration && typeof declaration.description === 'string'
                    ? declaration.description
                    : '',
            declaration,
            ...(style === 'api'
                ? { version_count: entries.length }
                : { versions: entries.length }),
            latest: latest ? await presentEntryWithDescription(dir, latest, style) : null,
        },
        'public, max-age=10',
    );
}

async function handleVersions(req, res, owner, repo, style, url) {
    const dir = await ensureRepo(owner, repo);
    fetchRepo(owner, repo, { wait: false });
    if (!(await repoExists(dir))) {
        sendError(res, 404, 'NAP のリポジトリではありません');
        return;
    }
    const { entries: indexed } = await readIndex(dir);
    const entries = await withSnapshotLatest(owner, repo, dir, indexed);
    if (style !== 'api') {
        const latest = await latestEntryFor(owner, repo, dir, entries);
        sendJson(
            res,
            200,
            {
                repo: `${owner}/${repo}`,
                latest: latest ? latest.id : null,
                versions: await (async () => {
                    await preloadDescriptions(dir, entries);
                    return Promise.all(
                        entries.map((entry) => presentEntryWithDescription(dir, entry, style)),
                    );
                })(),
            },
            'public, max-age=10',
        );
        return;
    }
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 30, 1), 100);
    const cursor = url.searchParams.get('cursor');
    const ordered = [...entries].reverse();
    let start = 0;
    if (cursor) {
        const at = ordered.findIndex((entry) => entry.id === cursor);
        if (at >= 0) start = at + 1;
    }
    const page = ordered.slice(start, start + limit);
    const hasNext = start + page.length < ordered.length;
    sendJson(
        res,
        200,
        {
            versions: await (async () => {
                await preloadDescriptions(dir, page);
                return Promise.all(
                    page.map((entry) => presentEntryWithDescription(dir, entry, style)),
                );
            })(),
            has_next: hasNext,
            next_cursor: hasNext && page.length > 0 ? page[page.length - 1].id : null,
        },
        'public, max-age=10',
    );
}

async function handleVersionDetail(req, res, owner, repo, refText, style) {
    const dir = await ensureRepo(owner, repo);
    fetchRepo(owner, repo, { wait: false });
    if (!(await repoExists(dir))) {
        sendError(res, 404, 'NAP のリポジトリではありません');
        return;
    }
    const { entries } = await readIndex(dir);
    let entry = resolveEntry(entries, refText);
    if (!entry) entry = await snapshotEntryFor(owner, repo, dir, refText);
    if (!entry) {
        sendError(res, 404, '版が見つかりません');
        return;
    }
    const manifest = entry.snapshotManifest
        ? await manifestWithSizes(dir, entry.commit, JSON.parse(entry.snapshotManifest.toString('utf8')))
        : await versionManifest(dir, entry);
    const description = await versionDescription(dir, entry);
    sendJson(
        res,
        200,
        {
            repo: `${owner}/${repo}`,
            ...presentEntry(entry, style),
            description,
            manifest,
        },
        'public, max-age=31536000, immutable',
    );
}

async function snapshotEntryFor(owner, repo, dir, refText) {
    if (!/^[0-9a-f]{64}$/.test(refText)) return null;
    let snap = null;
    try {
        snap = await buildLatestSnapshot(owner, repo, dir);
    } catch {
        return null;
    }
    if (!snap || snap.id !== refText) return null;
    return {
        id: snap.id,
        code: null,
        tag: null,
        deprecated: false,
        commit: snap.commit,
        source: snap.head,
        at: snap.at || null,
        snapshotManifest: snap.manifest,
    };
}

async function manifestWithSizes(dir, commit, manifest) {
    if (manifest && manifest.files) {
        try {
            const { files } = await loadTreeEntries(dir, commit);
            const sizes = {};
            for (const rel of Object.keys(manifest.files)) {
                const info = files.get(rel);
                if (info && info.size >= 0) sizes[rel] = info.size;
            }
            manifest.sizes = sizes;
        } catch {}
    }
    return manifest;
}

const manifestCache = new Map();

// 版のマニフェストと各ファイルの大きさ。版は不変なので保持する。
async function versionManifest(dir, entry) {
    if (manifestCache.has(entry.commit)) return manifestCache.get(entry.commit);
    let manifest = null;
    try {
        manifest = JSON.parse(
            await gitText(['show', `${entry.commit}:version-manifest.json`], dir),
        );
    } catch {
        manifest = null;
    }
    await manifestWithSizes(dir, entry.commit, manifest);
    if (manifestCache.size >= 256) {
        manifestCache.delete(manifestCache.keys().next().value);
    }
    manifestCache.set(entry.commit, manifest);
    return manifest;
}

function resolveEntry(entries, refText) {
    let entry = null;
    if (ID_PATTERN.test(refText)) {
        const [id, ...labelParts] = refText.split('-');
        const label = labelParts.length ? labelParts.join('-') : null;
        entry = entries.find((e) => e.id === id && (e.tag || null) === label) || null;
        if (!entry) entry = entries.find((e) => e.id === refText) || null;
    }
    if (!entry && CODE_PATTERN.test(refText)) {
        entry = entries.find((e) => e.code === refText) || null;
    }
    if (!entry) entry = entries.find((e) => e.id === refText) || null;
    return entry;
}

const archiveJobs = new Map();

// ZIP の末尾に中央ディレクトリの終端記録があるか。生成が途中で止まった ZIP を弾く。
async function zipLooksComplete(file) {
    let handle = null;
    try {
        const stat = await fs.promises.stat(file);
        if (stat.size < 22) return false;
        handle = await fs.promises.open(file, 'r');
        const tailSize = Math.min(stat.size, 65557);
        const buf = Buffer.alloc(tailSize);
        await handle.read(buf, 0, tailSize, stat.size - tailSize);
        return buf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    } catch {
        return false;
    } finally {
        if (handle) await handle.close().catch(() => {});
    }
}

// 版の ZIP を作ってキャッシュする。版は不変なので、コミットごとに1回だけ作る。
// 生成に失敗した ZIP はキャッシュに残さず、次回の要求で作り直す。
async function ensureArchiveFile(dir, entry) {
    const target = path.join(ARCHIVES_DIR, `${entry.commit}.zip`);
    if (await zipLooksComplete(target)) return target;
    await fs.promises.rm(target, { force: true }).catch(() => {});
    if (!archiveJobs.has(entry.commit)) {
        const job = (async () => {
            const tmp = `${target}.tmp-${process.pid}`;
            try {
                await new Promise((resolve, reject) => {
                    const out = fs.createWriteStream(tmp);
                    const child = spawn('git', ['-C', dir, 'archive', '--format=zip', entry.commit], {
                        stdio: ['ignore', 'pipe', 'ignore'],
                    });
                    let settled = false;
                    const fail = (error) => {
                        if (!settled) {
                            settled = true;
                            reject(error);
                        }
                    };
                    child.on('error', fail);
                    out.on('error', fail);
                    child.stdout.pipe(out);
                    child.on('close', (code) => {
                        if (code !== 0) {
                            fail(new Error(`git archive が終了コード ${code} で失敗しました`));
                            return;
                        }
                        if (out.writableFinished) {
                            if (!settled) {
                                settled = true;
                                resolve();
                            }
                            return;
                        }
                        out.on('finish', () => {
                            if (!settled) {
                                settled = true;
                                resolve();
                            }
                        });
                    });
                });
                if (!(await zipLooksComplete(tmp))) {
                    throw new Error('生成された ZIP が不完全です');
                }
                await fs.promises.rename(tmp, target);
                return target;
            } catch (error) {
                await fs.promises.rm(tmp, { force: true }).catch(() => {});
                throw error;
            }
        })();
        archiveJobs.set(entry.commit, job);
        job.catch(() => {}).finally(() => archiveJobs.delete(entry.commit));
    }
    return archiveJobs.get(entry.commit);
}

async function handleVersionArchive(req, res, owner, repo, refText) {
    const dir = await ensureRepo(owner, repo);
    fetchRepo(owner, repo, { wait: false });
    if (!(await repoExists(dir))) {
        sendError(res, 404, 'NAP のリポジトリではありません');
        return;
    }
    const { entries } = await readIndex(dir);
    let entry = resolveEntry(entries, refText);
    if (!entry) entry = await snapshotEntryFor(owner, repo, dir, refText);
    if (!entry) {
        sendError(res, 404, '版が見つかりません');
        return;
    }
    const file = await ensureArchiveFile(dir, entry);
    const stat = await fs.promises.stat(file);
    res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': stat.size,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=31536000, immutable',
    });
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    fs.createReadStream(file).pipe(res);
}

async function handleSearch(req, res, url, style) {
    // nap search と同じ動作。GitHub のコード検索で nap.json を持つ
    // リポジトリを探し、各リポジトリの nap.json を読んで返す。
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
    if (!token) {
        sendError(
            res,
            500,
            'GitHub のコード検索には認証が必要です。GITHUB_TOKEN にトークンを設定してください。',
        );
        return;
    }
    const q = (url.searchParams.get('q') || '').trim();
    const limit = Math.min(Number(url.searchParams.get('limit') || 20) || 20, 100);
    const apiBase = (process.env.NAP_GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
    const rawBase = (process.env.NAP_RAW_BASE || 'https://raw.githubusercontent.com').replace(/\/+$/, '');
    const query = ['filename:nap.json', ...q.split(/\s+/).filter(Boolean)].join(' ');
    let data;
    try {
        const apiRes = await fetch(
            `${apiBase}/search/code?q=${encodeURIComponent(query)}&per_page=100`,
            {
                headers: {
                    Accept: 'application/vnd.github+json',
                    Authorization: 'Bearer ' + token,
                    'X-GitHub-Api-Version': '2022-11-28',
                },
            },
        );
        if (!apiRes.ok) {
            let detail = '';
            try {
                const body = await apiRes.json();
                detail = body && body.message ? `: ${body.message}` : '';
            } catch {
                detail = '';
            }
            sendError(res, 502, `GitHub API がエラーを返しました。HTTP ${apiRes.status}${detail}`);
            return;
        }
        data = await apiRes.json();
    } catch (error) {
        sendError(res, 502, `GitHub API へ接続できませんでした: ${error.message}`);
        return;
    }
    const seen = new Map();
    for (const item of data.items || []) {
        const fullName = item && item.repository && item.repository.full_name;
        if (!fullName || seen.has(fullName)) continue;
        seen.set(fullName, {
            repo: fullName,
            defaultBranch: item.repository.default_branch || 'HEAD',
        });
    }
    const candidates = [...seen.values()].slice(0, limit);
    const results = [];
    for (const candidate of candidates) {
        let name = candidate.repo.split('/')[1].toLowerCase();
        let description = '';
        let members = 0;
        try {
            const declRes = await fetch(
                `${rawBase}/${candidate.repo}/${candidate.defaultBranch}/nap.json`,
            );
            if (declRes.ok) {
                const declaration = await declRes.json();
                if (declaration && typeof declaration === 'object') {
                    if (declaration.name) name = declaration.name;
                    if (typeof declaration.description === 'string') {
                        description = declaration.description;
                    }
                    if (Array.isArray(declaration.composition)) {
                        members = declaration.composition.length;
                    }
                }
            }
        } catch {
            // nap.json を読めない候補は既定値のまま返す。
        }
        results.push({ repo: candidate.repo, name, description, members });
    }
    const total = data.total_count || results.length;
    if (style === 'api') {
        sendJson(
            res,
            200,
            {
                packages: results.map((result) => ({
                    repo: result.repo,
                    name: result.name,
                    description: result.description,
                    member_count: result.members,
                })),
                total,
                has_next: total > results.length,
            },
            'public, max-age=60',
        );
        return;
    }
    sendJson(res, 200, { query: q, total, results }, 'public, max-age=60');
}

async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const segments = url.pathname
        .split('/')
        .filter((seg) => seg.length > 0)
        .map((seg) => decodeURIComponent(seg));
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        });
        res.end();
        return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendError(res, 405, 'GET だけに対応しています');
        return;
    }
    if (segments.length === 1 && segments[0] === 'healthz') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('ok\n');
        return;
    }
    try {
        const page = pageForHost(req);
        if (page) {
            await handlePage(req, res, page, segments, url.pathname);
            return;
        }
        if (segments.length === 0) {
            sendJson(res, 200, OPENAPI, 'public, max-age=300');
            return;
        }
        if (segments[0] === 'api') {
            let style = 'api';
            let rest = segments.slice(1);
            if (rest[0] === 'v1') {
                style = 'legacy';
                rest = rest.slice(1);
            }
            if (style === 'api' && rest.length === 1 && rest[0] === 'spec') {
                sendJson(res, 200, OPENAPI, 'public, max-age=300');
                return;
            }
            if (rest.length === 1 && rest[0] === 'search') {
                await handleSearch(req, res, url, style);
                return;
            }
            if (rest[0] === 'repos' && rest.length >= 3) {
                const owner = rest[1];
                const repo = rest[2];
                if (!SEGMENT_PATTERN.test(owner) || !SEGMENT_PATTERN.test(repo)) {
                    sendError(res, 400, 'リポジトリの指定が不正です');
                    return;
                }
                if (rest.length === 3) {
                    await handleRepoInfo(req, res, owner, repo, style);
                    return;
                }
                if (rest.length === 4 && rest[3] === 'versions') {
                    await handleVersions(req, res, owner, repo, style, url);
                    return;
                }
                if (rest[3] === 'versions' && rest.length === 6 && rest[5] === 'archive.zip') {
                    await handleVersionArchive(req, res, owner, repo, rest[4]);
                    return;
                }
                if (rest[3] === 'versions' && rest.length === 5) {
                    await handleVersionDetail(req, res, owner, repo, rest[4], style);
                    return;
                }
            }
            sendError(res, 404, 'API が見つかりません');
            return;
        }
        if (segments.length >= 3) {
            const [owner, repo, ...rest] = segments;
            if (!SEGMENT_PATTERN.test(owner) || !SEGMENT_PATTERN.test(repo)) {
                sendError(res, 400, 'リポジトリの指定が不正です');
                return;
            }
            await handleRaw(req, res, owner, repo, rest, url.pathname);
            return;
        }
        sendError(res, 404, '見つかりません');
    } catch (error) {
        if (error && error.code === 'ENOENT') {
            sendError(res, 404, '見つかりません');
            return;
        }
        const message = error && error.stderr ? String(error.stderr).trim() : '';
        if (/not found|does not exist|could not resolve|repository|does not appear|could not read/i.test(message)) {
            sendError(res, 404, 'リポジトリが見つかりません');
            return;
        }
        console.error('error:', error);
        sendError(res, 500, 'サーバーエラー');
    }
}

const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
        console.error('fatal:', error);
        if (!res.headersSent) sendError(res, 500, 'サーバーエラー');
    });
});
server.listen(PORT, () => {
    console.log(`nap-cdn listening on ${server.address().port} (data: ${DATA_DIR}, upstream: ${UPSTREAM})`);
});
