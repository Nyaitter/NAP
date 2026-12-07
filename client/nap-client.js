// NAP のクライアント向け取得ライブラリ。
// 索引から版を探し、タグ先のマニフェストを取得して、
// 全ファイルのハッシュ照合と版IDの再計算が通ったときだけ完全なファイル集合を返す。
// 取得先はソースで指定し、ソースは「<所有者>/<リポジトリ>」の形。
// 既定では配信サーバーから取得する。rawBase に null を渡すと GitHub から直接取る。

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const ID_PATTERN = /^[0-9a-f]{64}$/;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// TestVersion のラベル。git の参照名に使える形に限る。
function validateLabel(label) {
    if (
        typeof label !== 'string' ||
        label.length < 1 ||
        label.length > 32 ||
        !LABEL_PATTERN.test(label) ||
        label.endsWith('.') ||
        label.endsWith('.lock') ||
        label.includes('..')
    ) {
        throw new Error(`ラベルが不正です: ${label}`);
    }
    return label;
}

// 「<版ID>」または「<版ID>-<ラベル>」を分解する。版IDは完全な64桁が必要。
// 16進数には - が含まれないため、最初の - で一意に分かれる。
function parseVersionRef(ref) {
    if (typeof ref !== 'string' || ref.length === 0) {
        throw new Error(`版の指定が不正です: ${ref}`);
    }
    const dash = ref.indexOf('-');
    const id = dash === -1 ? ref : ref.slice(0, dash);
    const tag = dash === -1 ? null : ref.slice(dash + 1);
    if (!ID_PATTERN.test(id)) {
        throw new Error(`版の指定が不正です: ${ref}。版IDは16進数64桁で指定してください`);
    }
    if (tag !== null) validateLabel(tag);
    return { id, tag };
}

// ソースの指定は「<所有者>/<リポジトリ>」だけ。GitHub 前提。
function isSourceSpec(source) {
    if (typeof source !== 'string') return false;
    const text = source.trim();
    if (!text) return false;
    const parts = text.split('/');
    return parts.length === 2 && parts.every((part) => part.length > 0 && !/[\s:@]/.test(part));
}

// ソースから取得先の基底 URL を導出する。既定は GitHub の raw 配信。
// rawBase を渡すと、その配信を経由する。CDN など。レイアウトは同じ形。
function rawBaseFor(source, rawBase) {
    const text = String(source || '').trim();
    if (!isSourceSpec(text)) {
        throw new Error(`ソースの指定が不正です: ${source}。<所有者>/<リポジトリ>で指定してください`);
    }
    if (rawBase) return `${String(rawBase).replace(/\/+$/, '')}/${text}`;
    return `https://raw.githubusercontent.com/${text}`;
}

// パッケージの指定は「<所有者>/<リポジトリ>/<版>」の3要素で、ブランチの指定は含まない。
// 版は「<版ID>」または「<版ID>-<ラベル>」。
export function parseSpec(spec) {
    if (typeof spec !== 'string') {
        throw new Error(`パッケージの指定が不正です: ${spec}`);
    }
    const text = spec.trim();
    const parts = text.split('/');
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
        throw new Error(`パッケージの指定が不正です: ${spec}。<所有者>/<リポジトリ>/<版>の形で指定してください`);
    }
    const { id, tag } = parseVersionRef(parts[2]);
    return { repo: `${parts[0]}/${parts[1]}`, ref: parts[2], id, tag };
}

const CODE_PATTERN = /^[0-9a-z]{3,}$/;

// 版コードの形かどうか。版IDの完全な形とは重ならない。
function isVersionCode(text) {
    if (typeof text !== 'string' || !CODE_PATTERN.test(text)) return false;
    return !/^[0-9a-f]{64}(-[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(text);
}

// 版を指すパス。配信サーバー経由では版IDそのものを使う。
// raw 配信ではタグ名で、正式版は nap/<版ID>、TestVersion は nap/<版ID>-<ラベル>。
function pathRefFor(id, tag, viaApi) {
    if (viaApi) return tag ? `${id}-${tag}` : `${id}`;
    return tag ? `nap/${id}-${tag}` : `nap/${id}`;
}

// ZIP の中央ディレクトリを読む。名前と圧縮方式と位置の表を返す。
function readZipDirectory(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    const scanStart = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= scanStart; i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd === -1) throw new Error('ZIP の終端レコードが見つかりません。');
    const count = view.getUint16(eocd + 10, true);
    let offset = view.getUint32(eocd + 16, true);
    const entries = [];
    for (let i = 0; i < count; i++) {
        if (view.getUint32(offset, true) !== 0x02014b50) {
            throw new Error('ZIP の中央ディレクトリが不正です。');
        }
        const method = view.getUint16(offset + 10, true);
        const size = view.getUint32(offset + 20, true);
        const nameLen = view.getUint16(offset + 28, true);
        const extraLen = view.getUint16(offset + 30, true);
        const commentLen = view.getUint16(offset + 32, true);
        const localOffset = view.getUint32(offset + 42, true);
        const name = textDecoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
        entries.push({ name, method, size, localOffset });
        offset += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}

async function inflateEntry(bytes, entry) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const at = entry.localOffset;
    if (view.getUint32(at, true) !== 0x04034b50) {
        throw new Error('ZIP のローカルヘッダが不正です。');
    }
    const nameLen = view.getUint16(at + 26, true);
    const extraLen = view.getUint16(at + 28, true);
    const start = at + 30 + nameLen + extraLen;
    const compressed = bytes.subarray(start, start + entry.size);
    if (entry.method === 0) return new Uint8Array(compressed);
    if (entry.method !== 8) {
        throw new Error(`ZIP の圧縮方式に対応していません: ${entry.method}`);
    }
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('DecompressionStream が使えません。');
    }
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function compareTextBytes(a, b) {
    const ba = textEncoder.encode(a);
    const bb = textEncoder.encode(b);
    const len = Math.min(ba.length, bb.length);
    for (let i = 0; i < len; i++) {
        if (ba[i] !== bb[i]) return ba[i] - bb[i];
    }
    return ba.length - bb.length;
}

// 版IDの再計算。ファイル行と構成員行をバイト順に並べたものの SHA-256。
async function computeVersionId(files, libraries, externals = {}) {
    const lines = Object.entries(files).map(([rel, hash]) => `F ${rel} ${hash}`);
    for (const [ref, lib] of Object.entries(libraries)) {
        lines.push(`P ${ref} ${lib.version}`);
    }
    for (const [ref, ext] of Object.entries(externals || {})) {
        const version = typeof ext === 'string' ? ext : ext.version;
        lines.push(`X ${ref} ${version}`);
    }
    lines.sort(compareTextBytes);
    return sha256Hex(textEncoder.encode(`${lines.join('\n')}\n`));
}

function validateManifest(manifest) {
    if (!manifest || typeof manifest !== 'object') {
        throw new Error('マニフェストの形式が不正です。');
    }
    const files = manifest.files || {};
    const libraries = manifest.libraries || {};
    for (const [rel, hash] of Object.entries(files)) {
        if (!ID_PATTERN.test(hash)) {
            throw new Error(`マニフェストのファイルハッシュが不正です: ${rel}`);
        }
    }
    for (const [ref, lib] of Object.entries(libraries)) {
        if (!lib || lib.name !== ref || !isSourceSpec(lib.repo) || !ID_PATTERN.test(lib.version || '')) {
            throw new Error(`マニフェストの構成員が不正です: ${ref}`);
        }
    }
    const externals = manifest.externals || {};
    for (const [ref, version] of Object.entries(externals)) {
        if (!ID_PATTERN.test(version || '')) {
            throw new Error(`マニフェストの外部構成員が不正です: ${ref}`);
        }
    }
    const sizes = manifest.sizes || {};
    for (const [rel, size] of Object.entries(sizes)) {
        if (!Number.isInteger(size) || size < 0) {
            throw new Error(`マニフェストのファイルサイズが不正です: ${rel}`);
        }
    }
    return { files, libraries, sizes, externals };
}

// ハッシュ単位のキャッシュの単純な実装。差し替えの見本として置く。
export function createMemoryCache() {
    const map = new Map();
    return {
        async get(hash) {
            return map.has(hash) ? map.get(hash) : null;
        },
        async has(hash) {
            return map.has(hash);
        },
        async put(hash, bytes) {
            map.set(hash, bytes);
        },
    };
}

// ハッシュ単位のキャッシュを Cache Storage に置く実装。ブラウザで使う。
// キーはハッシュそのものなので、版をまたいで同じファイルを共有できる。
export function createCacheStorageCache(name = 'nap-file-cache') {
    const keyFor = (hash) => `https://nap-cache.invalid/${hash}`;
    let cachePromise = null;
    const open = () => {
        if (typeof caches === 'undefined') {
            return Promise.reject(new Error('Cache Storage が使えない環境です。'));
        }
        if (!cachePromise) {
            cachePromise = caches.open(name).catch((error) => {
                cachePromise = null;
                throw error;
            });
        }
        return cachePromise;
    };
    return {
        async get(hash) {
            try {
                const cache = await open();
                const response = await cache.match(keyFor(hash));
                if (!response) return null;
                return new Uint8Array(await response.arrayBuffer());
            } catch (_) {
                return null;
            }
        },
        async has(hash) {
            try {
                const cache = await open();
                return Boolean(await cache.match(keyFor(hash)));
            } catch (_) {
                return false;
            }
        },
        async put(hash, bytes) {
            try {
                const cache = await open();
                await cache.put(
                    keyFor(hash),
                    new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }),
                );
            } catch (_) {
                // 保存できない環境でも取得自体は続けられる。
            }
        },
    };
}

const DEFAULT_RAW_BASE = 'https://cdn.nyaitter.jp';

// 取得先を決める。指定が無ければ配信サーバーを使う。null や空文字では
// GitHub から直接取る。NAP_RAW_BASE と NAP_DIRECT は CLI からの指定に使う。
function resolveRawBase(rawBase) {
    if (rawBase !== undefined) return rawBase || null;
    const env = typeof process !== 'undefined' && process.env ? process.env : {};
    if (env.NAP_DIRECT) return null;
    if (env.NAP_RAW_BASE) return env.NAP_RAW_BASE;
    return DEFAULT_RAW_BASE;
}

export function createClient({ cache, fetch: fetchImpl, rawBase: rawBaseOption, concurrency } = {}) {
    const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    const store = cache || createMemoryCache();
    const rawBase = resolveRawBase(rawBaseOption);
    const viaApi = Boolean(rawBase);
    const workers = Math.max(
        1,
        Math.min(
            64,
            Number(concurrency) ||
                (typeof process !== 'undefined' && process.env && Number(process.env.NAP_CONCURRENCY)) ||
                8,
        ),
    );

    function apiUrlFor(repo, suffix) {
        return `${String(rawBase).replace(/\/+$/, '')}/api/repos/${repo}${suffix}`;
    }

    const RETRY_DELAYS_MS = [1000, 2000, 4000];
    const MISMATCH_RETRY_DELAYS_MS = [1000, 3000];
    const ZIP_RETRY_DELAYS_MS = [1000, 3000];
    const VERSION_RETRY_DELAYS_MS = [2000, 5000];
    const STALL_MS = 30000;

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function isRetryableStatus(status) {
        return status === 408 || status === 429 || (typeof status === 'number' && status >= 500 && status <= 599);
    }

    // 応答本文を読み切る。バイトが届く限り時間制限はなく、進展が止まったときだけ中断する。
    async function readResponseBytes(res, onChunk) {
        if (!res.body || typeof res.body.getReader !== 'function') {
            return new Uint8Array(await res.arrayBuffer());
        }
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        for (;;) {
            let timer = null;
            const stalled = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('受信が止まりました')), STALL_MS);
            });
            let step;
            try {
                step = await Promise.race([reader.read(), stalled]);
            } catch (error) {
                try {
                    await reader.cancel();
                } catch (_) {}
                throw error;
            } finally {
                clearTimeout(timer);
            }
            if (step.done) break;
            chunks.push(step.value);
            received += step.value.length;
            if (onChunk) onChunk(received);
        }
        const bytes = new Uint8Array(received);
        let at = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, at);
            at += chunk.length;
        }
        return bytes;
    }

    // 接続と応答開始までを再試行する。本文の読み取りは呼び出し側が行う。
    async function requestWithRetry(url, options) {
        let lastError = null;
        for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
            if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1]);
            let res;
            try {
                res = await doFetch(url, options);
            } catch (error) {
                lastError = error;
                continue;
            }
            if (res && isRetryableStatus(res.status) && attempt < RETRY_DELAYS_MS.length) {
                lastError = new Error(`HTTP ${res.status}`);
                continue;
            }
            return res;
        }
        throw lastError || new Error('接続できませんでした');
    }

    // ソースから導出した URL で取得し、応答のバイト列を返す。
    // 一時的な失敗（接続エラー、読み取りの中断、サーバー側の応答エラー）は再試行する。
    async function fetchBytes(repo, ref, filePath) {
        const url = `${rawBaseFor(repo, rawBase)}/${ref}/${filePath}`;
        let lastError = null;
        for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
            if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1]);
            let res;
            try {
                res = await doFetch(url);
            } catch (error) {
                lastError = error;
                continue;
            }
            if (!res || !res.ok) {
                const status = res ? res.status : null;
                if (isRetryableStatus(status) && attempt < RETRY_DELAYS_MS.length) {
                    lastError = new Error(`HTTP ${status}`);
                    continue;
                }
                const error = new Error(
                    `${repo} を取得できませんでした。${filePath} が見つかりません。URL を確認してください`,
                );
                error.napFetchFailed = true;
                throw error;
            }
            try {
                return await readResponseBytes(res);
            } catch (error) {
                lastError = error;
            }
        }
        const wrapped = new Error(
            `${repo} に接続できませんでした。ネットワークを確認してください`,
        );
        wrapped.napFetchFailed = true;
        wrapped.cause = lastError;
        throw wrapped;
    }

    async function fetchText(repo, ref, filePath) {
        return textDecoder.decode(await fetchBytes(repo, ref, filePath));
    }

    // 前後の時間を計る必要はなく、順序も問わない一括処理を並列で回す。
    // 失敗が1つでもあれば、その時点で全体として失敗にする。
    async function mapWithConcurrency(items, worker) {
        const results = new Array(items.length);
        let cursor = 0;
        let failure = null;
        const run = async () => {
            for (;;) {
                if (failure) return;
                const at = cursor;
                cursor += 1;
                if (at >= items.length) return;
                try {
                    results[at] = await worker(items[at]);
                } catch (error) {
                    if (!failure) failure = error;
                    return;
                }
            }
        };
        const lanes = Math.max(1, Math.min(workers, items.length));
        await Promise.all(Array.from({ length: lanes }, run));
        if (failure) throw failure;
        return results;
    }

    // 索引の先頭ファイルを読む。置き場所はタグ nap-index を先に試し、
    // 無ければ移行前のブランチ nap/index を使う。
    async function readIndexHead(repo) {
        try {
            const text = await fetchText(repo, 'nap-index', 'index.json');
            return { ref: 'nap-index', head: JSON.parse(text) };
        } catch {
            const text = await fetchText(repo, 'nap/index', 'index.json');
            return { ref: 'nap/index', head: JSON.parse(text) };
        }
    }

    // 配信サーバーの版一覧を1ページ分返す。API は新しい順に返す。
    async function fetchVersionsPage(repo, cursor, fresh) {
        const suffix = cursor
            ? `/versions?limit=100&cursor=${encodeURIComponent(cursor)}`
            : '/versions?limit=100';
        const res = await requestWithRetry(apiUrlFor(repo, suffix), fresh ? { cache: 'no-store' } : undefined);
        if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'}`);
        const data = await res.json();
        const list = Array.isArray(data) ? data : data.versions || [];
        return {
            entries: list.map((entry) => ({
                id: entry.id,
                commit: entry.commit,
                at: entry.created_at || entry.at,
                tag: entry.tag || null,
                code: entry.code || null,
                source: entry.source || null,
                deprecated: Boolean(entry.deprecated),
                description: entry.description || '',
            })),
            nextCursor: data && data.has_next && data.next_cursor ? data.next_cursor : null,
        };
    }

    // 索引から版の一覧を返す。latestOnly では先頭ファイルと最後のチャンクだけを読む。
    // 各項目の tag は、正式版では null、TestVersion ではそのラベル。
    async function listVersions(repo, { latestOnly = false, fresh = false } = {}) {
        if (viaApi) {
            try {
                const entries = [];
                let cursor = null;
                for (;;) {
                    const page = await fetchVersionsPage(repo, cursor, fresh);
                    entries.push(...page.entries);
                    if (latestOnly || !page.nextCursor) break;
                    cursor = page.nextCursor;
                }
                // API は新しい順に返す。内部では索引と同じ古い順にそろえる。
                entries.reverse();
                return { total: entries.length, entries };
            } catch (_) {}
        }
        const { ref: indexRef, head } = await readIndexHead(repo);
        const defs = latestOnly ? head.chunks.slice(-1) : head.chunks;
        const lists = await mapWithConcurrency(defs, async (def) =>
            JSON.parse(textDecoder.decode(await fetchBytes(repo, indexRef, def.file))),
        );
        const entries = [];
        for (const list of lists) {
            for (const entry of list) {
                entries.push({
                    id: entry.id,
                    commit: entry.commit,
                    at: entry.at,
                    tag: entry.tag || null,
                    code: entry.code || null,
                    source: entry.source || null,
                    deprecated: Boolean(entry.deprecated),
                });
            }
        }
        return { total: head.total, entries };
    }

    // 最新の正式版を返す。TestVersion は対象にしない。正式版が無ければ null。
    // 後ろのチャンクから順に読み、正式版が見つかった時点で止める。
    async function latestVersion(repo) {
        if (viaApi) {
            try {
                // 新しい順にページをたどり、最初に見つかった正式版が最新。
                let cursor = null;
                for (;;) {
                    const page = await fetchVersionsPage(repo, cursor, false);
                    for (const entry of page.entries) {
                        if (!entry.tag && !entry.deprecated) {
                            return { id: entry.id, commit: entry.commit, at: entry.at, tag: null };
                        }
                    }
                    if (!page.nextCursor) return null;
                    cursor = page.nextCursor;
                }
            } catch (_) {}
        }
        const { ref: indexRef, head } = await readIndexHead(repo);
        for (let i = head.chunks.length - 1; i >= 0; i--) {
            const list = JSON.parse(await fetchText(repo, indexRef, head.chunks[i].file));
            for (let j = list.length - 1; j >= 0; j--) {
                if (!list[j].tag && !list[j].deprecated) {
                    return { id: list[j].id, commit: list[j].commit, at: list[j].at, tag: null };
                }
            }
        }
        return null;
    }

    // 配信サーバー経由では、版の詳細からマニフェストを受け取る。ファイルのサイズも一緒に返る。
    async function fetchManifestRawViaApi(repo, versionId, tag) {
        const ref = pathRefFor(versionId, tag, true);
        let status = null;
        try {
            const res = await requestWithRetry(apiUrlFor(repo, `/versions/${ref}`));
            status = res ? res.status : null;
            if (res && res.ok) {
                const data = await res.json();
                if (data && data.manifest) return data.manifest;
            }
        } catch {
            status = null;
        }
        const error = new Error(
            `${repo} の版 ${ref} のマニフェストを取得できませんでした。`,
        );
        error.napFetchFailed = true;
        error.status = status;
        throw error;
    }

    async function fetchManifest(repo, versionId, tag, stats) {
        let raw;
        if (viaApi) {
            raw = await fetchManifestRawViaApi(repo, versionId, tag);
        } else {
            const text = await fetchText(repo, pathRefFor(versionId, tag, viaApi), 'version-manifest.json');
            try {
                raw = JSON.parse(text);
            } catch {
                throw new Error('マニフェストが JSON として読めません。');
            }
        }
        if (stats) stats.fetched += 1;
        const manifest = validateManifest(raw);
        const recomputed = await computeVersionId(manifest.files, manifest.libraries, manifest.externals);
        if (recomputed !== versionId) {
            throw new Error(`版IDが一致しません: タグ ${versionId} / 再計算 ${recomputed}`);
        }
        return manifest;
    }

    // タグ先のマニフェストを取得し、版IDを再計算してタグと一致することを確かめる。
    // ref は「<版ID>」または「<版ID>-<ラベル>」。
    async function getManifest(repo, ref) {
        const { id, tag } = await resolveRef(repo, ref);
        return fetchManifest(repo, id, tag, null);
    }

    // 版の完全なファイル集合を取得する。構成員は、そのリポジトリから同じ手順でたどる。
    // 照合が1つでも失敗したら例外にし、部分的な結果は返さない。
    // 構成員は版IDで固定されている。正式版のタグで取得できない場合は、
    // 索引で同じ版IDの TestVersion を探して取得する。固定は明示指定のため。
    // ref が版コードなら、索引から版IDへ解決する。
    async function resolveRef(repo, ref) {
        if (!isVersionCode(ref)) return parseVersionRef(ref);
        const { entries } = await listVersions(repo);
        const hit = entries.find((entry) => entry.code === ref);
        if (!hit) throw new Error(`版コードが見つかりません: ${ref}`);
        return { id: hit.id, tag: hit.tag };
    }

    function notifyProgress(stats) {
        if (!stats || typeof stats.onProgress !== 'function') return;
        try {
            stats.onProgress({
                phase: stats.phase || 'download',
                fetched: stats.fetched,
                cached: stats.cached,
                total: stats.total || 0,
                bytes: stats.byteFetched || 0,
                bytesTotal: stats.byteTotal || 0,
            });
        } catch (_) {}
    }

    // 版のファイルを ZIP で一括取得する。配信サーバー経由ではそのアーカイブを、
    // GitHub から直接取るときは版のタグの ZIP を使う。
    // 進捗は download が受信バイト数、unpack が展開したファイル数で進む。
    async function fetchPackageFilesViaZipOnce(repo, versionId, tag, manifest, stats) {
        let url;
        if (viaApi) {
            const ref = pathRefFor(versionId, tag, true);
            url = apiUrlFor(repo, `/versions/${ref}/archive.zip`);
        } else {
            if (!rawBaseFor(repo, rawBase).startsWith('https://raw.githubusercontent.com/')) {
                throw new Error('ZIP の取得先がありません');
            }
            const tagRef = pathRefFor(versionId, tag, false);
            url = `https://codeload.github.com/${repo}/zip/refs/tags/${tagRef}`;
        }
        const res = await requestWithRetry(url);
        if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'}`);
        const baseFetched = stats ? stats.byteFetched || 0 : 0;
        const baseTotal = stats ? stats.byteTotal || 0 : 0;
        const lengthHeader =
            res.headers && typeof res.headers.get === 'function'
                ? Number(res.headers.get('content-length')) || 0
                : 0;
        const bytes = await readResponseBytes(res, (received) => {
            if (stats) {
                stats.phase = 'download';
                stats.byteFetched = baseFetched + received;
                stats.byteTotal = baseTotal + lengthHeader;
                notifyProgress(stats);
            }
        });
        const byName = new Map(readZipDirectory(bytes).map((entry) => [entry.name, entry]));
        let prefix = '';
        if (!byName.has('version-manifest.json')) {
            for (const name of byName.keys()) {
                if (!name.endsWith('/version-manifest.json')) continue;
                const candidate = name.slice(0, -'version-manifest.json'.length);
                if (!prefix || candidate.length < prefix.length) prefix = candidate;
            }
        }
        const names = Object.keys(manifest.files);
        const files = {};
        let done = 0;
        for (const rel of names) {
            const entry = byName.get(prefix + rel);
            if (!entry) throw new Error(`ZIP にファイルがありません: ${rel}`);
            const data = await inflateEntry(bytes, entry);
            const actual = await sha256Hex(data);
            if (actual !== manifest.files[rel]) {
                throw new Error(`照合に失敗しました: ${rel}`);
            }
            await store.put(manifest.files[rel], data);
            files[rel] = data;
            done += 1;
            if (stats) {
                stats.phase = 'unpack';
                stats.fetched = done;
                stats.total = names.length;
                notifyProgress(stats);
            }
        }
        if (stats) stats.phase = 'download';
        return files;
    }

    // ZIP の取得は、読み取りの中断や照合の失敗を間隔を空けて再試行する。
    async function fetchPackageFilesViaZip(repo, versionId, tag, manifest, stats) {
        const byteFetchedBefore = stats ? stats.byteFetched || 0 : 0;
        const byteTotalBefore = stats ? stats.byteTotal || 0 : 0;
        let lastError = null;
        for (let attempt = 0; attempt <= ZIP_RETRY_DELAYS_MS.length; attempt++) {
            if (attempt > 0) {
                await sleep(ZIP_RETRY_DELAYS_MS[attempt - 1]);
                if (stats) {
                    stats.byteFetched = byteFetchedBefore;
                    stats.byteTotal = byteTotalBefore;
                }
            }
            try {
                return await fetchPackageFilesViaZipOnce(repo, versionId, tag, manifest, stats);
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError;
    }

    // 版のファイルを1点ずつ取得する。キャッシュにあるファイルは取得しない。
    async function fetchPackageFiles(repo, versionId, tag, manifest, stats) {
        if (stats) {
            stats.phase = 'download';
            stats.total = (stats.total || 0) + Object.keys(manifest.files).length;
            let byteTotal = 0;
            for (const rel of Object.keys(manifest.files)) {
                const size = manifest.sizes ? manifest.sizes[rel] : undefined;
                if (Number.isInteger(size) && size >= 0) byteTotal += size;
            }
            stats.byteTotal = (stats.byteTotal || 0) + byteTotal;
            notifyProgress(stats);
        }
        const files = {};
        const refText = pathRefFor(versionId, tag, viaApi);
        const names = Object.keys(manifest.files).sort(compareTextBytes);
        await mapWithConcurrency(names, async (rel) => {
            const expected = manifest.files[rel];
            const size = manifest.sizes ? manifest.sizes[rel] : undefined;
            const hit = await store.get(expected);
            if (hit) {
                files[rel] = hit;
                stats.cached += 1;
                if (Number.isInteger(size)) {
                    stats.byteFetched = (stats.byteFetched || 0) + size;
                }
                notifyProgress(stats);
                return;
            }
            let bytes = await fetchBytes(repo, refText, rel);
            let actual = await sha256Hex(bytes);
            // 照合が合わない応答は、間隔を空けて取り直す。
            for (
                let retry = 0;
                actual !== expected && retry < MISMATCH_RETRY_DELAYS_MS.length;
                retry++
            ) {
                await sleep(MISMATCH_RETRY_DELAYS_MS[retry]);
                bytes = await fetchBytes(repo, refText, rel);
                actual = await sha256Hex(bytes);
            }
            if (actual !== expected) {
                throw new Error(
                    `照合に失敗しました: ${rel}。期待 ${expected} / 実際 ${actual}`,
                );
            }
            await store.put(expected, bytes);
            files[rel] = bytes;
            stats.fetched += 1;
            if (Number.isInteger(bytes.length)) {
                stats.byteFetched = (stats.byteFetched || 0) + bytes.length;
            }
            notifyProgress(stats);
        });
        return files;
    }

    // キャッシュの充足具合から、ファイル単位で取る方が軽いかを判定する。
    // サイズが分かる場合はバイト数、分からなければファイル数で比べる。
    async function preferIndividualFiles(manifest) {
        if (typeof store.has !== 'function') return false;
        const names = Object.keys(manifest.files);
        if (names.length === 0) return true;
        let missing = 0;
        let missingBytes = 0;
        let totalBytes = 0;
        let sizesKnown = true;
        for (const rel of names) {
            const size = manifest.sizes ? manifest.sizes[rel] : undefined;
            if (Number.isInteger(size) && size >= 0) totalBytes += size;
            else sizesKnown = false;
            if (!(await store.has(manifest.files[rel]))) {
                missing += 1;
                if (Number.isInteger(size) && size >= 0) missingBytes += size;
            }
        }
        if (sizesKnown && totalBytes > 0) return missingBytes * 2 <= totalBytes;
        return missing * 2 <= names.length;
    }

    async function fetchPackage(repo, versionId, tag, stats, fallbackToTest) {
        let manifest;
        try {
            manifest = await fetchManifest(repo, versionId, tag, stats);
        } catch (error) {
            if (!fallbackToTest || !error || error.napFetchFailed !== true) throw error;
            const { entries } = await listVersions(repo);
            const hit = entries.find((entry) => entry.id === versionId && entry.tag);
            if (!hit) throw error;
            return fetchPackage(repo, versionId, hit.tag, stats, false);
        }
        let files = null;
        if (await preferIndividualFiles(manifest)) {
            try {
                files = await fetchPackageFiles(repo, versionId, tag, manifest, stats);
            } catch (_) {
                files = null;
            }
        }
        if (!files) {
            const byteFetchedBefore = stats ? stats.byteFetched || 0 : 0;
            const byteTotalBefore = stats ? stats.byteTotal || 0 : 0;
            try {
                files = await fetchPackageFilesViaZip(repo, versionId, tag, manifest, stats);
            } catch (_) {
                files = null;
                if (stats) {
                    stats.byteFetched = byteFetchedBefore;
                    stats.byteTotal = byteTotalBefore;
                }
            }
        }
        if (!files) {
            files = await fetchPackageFiles(repo, versionId, tag, manifest, stats);
        }
        const libraries = {};
        await mapWithConcurrency(
            Object.keys(manifest.libraries).sort(compareTextBytes),
            async (ref) => {
                const lib = manifest.libraries[ref];
                libraries[ref] = await fetchPackage(lib.repo, lib.version, null, stats, true);
            },
        );
        return { versionId, tag, manifest, files, libraries };
    }

    // マニフェストだけを再帰的に取得する。ファイルのバイト列は取得しない。
    // 構成員の固定解決は fetchVersion と同じで、正式版で取得できない場合は
    // 索引の TestVersion からたどる。
    async function fetchManifests(repo, versionId, tag, fallbackToTest) {
        let manifest;
        try {
            manifest = await fetchManifest(repo, versionId, tag, null);
        } catch (error) {
            if (!fallbackToTest || !error || error.napFetchFailed !== true) throw error;
            const { entries } = await listVersions(repo);
            const hit = entries.find((entry) => entry.id === versionId && entry.tag);
            if (!hit) throw error;
            return fetchManifests(repo, versionId, hit.tag, false);
        }
        const libraries = {};
        for (const ref of Object.keys(manifest.libraries).sort(compareTextBytes)) {
            const lib = manifest.libraries[ref];
            libraries[ref] = await fetchManifests(lib.repo, lib.version, null, true);
        }
        return { versionId, tag, files: manifest.files, libraries };
    }

    async function getManifests(repo, ref) {
        const { id, tag } = await resolveRef(repo, ref);
        return fetchManifests(repo, id, tag, false);
    }

    // 版に属するファイル1点をソースから取得する。照合は呼び出し側で行う。
    async function fetchFile(repo, ref, filePath) {
        const { id, tag } = await resolveRef(repo, ref);
        return fetchBytes(repo, pathRefFor(id, tag, viaApi), filePath);
    }

    // ref は「<版ID>」または「<版ID>-<ラベル>」。TestVersion を使うときは明示指定する。
    // 取得全体が失敗したら、間隔を空けて最初からやり直す。やり直しでは
    // 照合済みのファイルがキャッシュから再利用される。
    async function fetchVersion(repo, ref, options) {
        const { id, tag } = await resolveRef(repo, ref);
        let lastError = null;
        for (let attempt = 0; attempt <= VERSION_RETRY_DELAYS_MS.length; attempt++) {
            if (attempt > 0) await sleep(VERSION_RETRY_DELAYS_MS[attempt - 1]);
            const stats = {
                fetched: 0,
                cached: 0,
                total: 0,
                onProgress: options && options.onProgress,
            };
            try {
                const result = await fetchPackage(repo, id, tag, stats, false);
                return { ...result, stats };
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError;
    }

    // 指定をソースと版の参照に分ける。版の参照は版IDでも版コードでもよい。
    function splitSpec(spec) {
        if (typeof spec !== 'string') {
            throw new Error(`パッケージの指定が不正です: ${spec}`);
        }
        const parts = spec.trim().split('/');
        if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
            throw new Error(`パッケージの指定が不正です: ${spec}。<所有者>/<リポジトリ>/<版>の形で指定してください`);
        }
        return { repo: `${parts[0]}/${parts[1]}`, ref: parts[2] };
    }

    // ソースと版の指定で版を取得する。指定は「<所有者>/<リポジトリ>/<版>」の形。
    async function fetchSpec(spec) {
        const { repo, ref } = splitSpec(spec);
        return fetchVersion(repo, ref);
    }

    async function getSpecManifests(spec) {
        const { repo, ref } = splitSpec(spec);
        return getManifests(repo, ref);
    }

    return {
        listVersions,
        latestVersion,
        getManifest,
        getManifests,
        fetchVersion,
        fetchFile,
        fetchSpec,
        getSpecManifests,
    };
}

if (typeof globalThis !== 'undefined') {
    globalThis.NapClient = { createClient, createMemoryCache, createCacheStorageCache, parseSpec };
}

export default { createClient, createMemoryCache, createCacheStorageCache, parseSpec };
