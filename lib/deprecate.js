'use strict';

const { INDEX_BRANCH, isVersionCode } = require('./core');
const { readIndexAt } = require('./read');
const { fetchIndex, updateIndexEntry, resolveRepoRoot } = require('./publish');
const { resolveByPrefix } = require('./inspect');

// 版に非推奨を設定する。--clear で取り消す。
async function deprecate(refText, options = {}) {
    if (!refText) throw new Error('版を指定してください。');
    const root = resolveRepoRoot(options.repo);
    const remote = options.remote || 'origin';
    fetchIndex(root, remote);
    const { entries } = readIndexAt(root, `refs/heads/${INDEX_BRANCH}`);
    if (entries.length === 0) throw new Error('版はまだありません。');
    let entry = null;
    if (isVersionCode(refText)) {
        entry = entries.find((e) => e.code === refText) || null;
    }
    if (!entry) entry = resolveByPrefix(entries, refText);
    const label = entry.code || entry.id.slice(0, 12);
    if (!options.clear && entry.deprecated) {
        console.log(`版 ${label} は既に非推奨です。`);
        return;
    }
    if (options.clear && !entry.deprecated) {
        console.log(`版 ${label} は非推奨ではありません。`);
        return;
    }
    const updated = updateIndexEntry(
        root,
        remote,
        entry,
        (record) => {
            if (options.clear) delete record.deprecated;
            else record.deprecated = true;
            return record;
        },
        !options.noPush,
    );
    if (!updated) throw new Error(`版が見つかりません: ${refText}`);
    console.log(
        options.clear ? `版 ${label} の非推奨を取り消しました。` : `版 ${label} を非推奨にしました。`,
    );
    if (options.noPush) console.log('--no-push のため push はしていません。');
}

module.exports = { deprecate };
