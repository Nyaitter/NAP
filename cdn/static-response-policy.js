'use strict';

const hostPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const segmentPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const policyHeaders = new Map([
    ['content-security-policy', 'Content-Security-Policy'],
    ['referrer-policy', 'Referrer-Policy'],
    ['permissions-policy', 'Permissions-Policy'],
    ['cache-control', 'Cache-Control'],
    ['x-content-type-options', 'X-Content-Type-Options'],
    ['cross-origin-resource-policy', 'Cross-Origin-Resource-Policy'],
]);
const cspKeywords = new Set(["'none'", "'self'", "'unsafe-inline'", "'unsafe-hashes'"]);
const referrerPolicies = new Set(['no-referrer','same-origin','strict-origin','strict-origin-when-cross-origin','origin','origin-when-cross-origin']);

function httpsSource(raw) {
    if (typeof raw !== 'string' || /[\s*\\]/.test(raw)) return false;
    try {
        const u = new URL(raw);
        return u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.search && !u.hash
            && hostPattern.test(u.hostname) && (raw === u.origin || raw === u.href);
    } catch (_) { return false; }
}

function validCsp(value) {
    const directives = new Set();
    for (const entry of value.split(';')) {
        const [name, ...tokens] = entry.trim().split(/\s+/);
        if (!name) continue;
        if (!/^[a-z][a-z0-9-]*$/.test(name) || directives.has(name)
            || tokens.some(token => !cspKeywords.has(token) && !httpsSource(token))) return false;
        directives.add(name);
    }
    return directives.has('default-src');
}

function validatedHeaders(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid static policy headers');
    const headers = {};
    for (const [name, value] of Object.entries(input)) {
        const key = policyHeaders.get(name.toLowerCase());
        if (!key || Object.hasOwn(headers,key) || typeof value !== 'string' || !value || value.length > 16384 || /[^\x20-\x7e]/.test(value)) throw new Error('Invalid static policy header');
        if (key === 'Content-Security-Policy' && !validCsp(value)) throw new Error('Invalid CSP sources');
        if (key === 'Referrer-Policy' && !referrerPolicies.has(value)) throw new Error('Invalid referrer policy');
        if (key === 'Permissions-Policy' && !/^[a-z0-9(),= ."-]+$/.test(value)) throw new Error('Invalid permissions policy');
        if (key === 'Cache-Control' && !/^(?:no-store|no-cache|public, max-age=[0-9]+(?:, immutable)?)$/.test(value)) throw new Error('Invalid cache policy');
        if (key === 'X-Content-Type-Options' && value !== 'nosniff') throw new Error('Invalid content type policy');
        if (key === 'Cross-Origin-Resource-Policy' && !['same-origin','same-site','cross-origin'].includes(value)) throw new Error('Invalid resource policy');
        headers[key] = value;
    }
    if (!Object.keys(headers).length) throw new Error('Empty static policy');
    return Object.freeze(headers);
}

function parseFrameSources(raw, pages) {
    if (!raw) return new Map();
    const input = JSON.parse(raw);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid page sources');
    const result = new Map();
    for (const [host, sources] of Object.entries(input)) {
        if (!hostPattern.test(host) || !pages.has(host) || !Array.isArray(sources) || !sources.length || !sources.every(httpsSource)) throw new Error('Invalid page source entry');
        result.set(host, [...new Set(sources)]);
    }
    return result;
}

function rawKey(host, repo, ref, asset) { return JSON.stringify([host,repo.toLowerCase(),ref,asset]); }
function parseRawPolicies(raw, pages, isAllowedRepo) {
    if (!raw) return new Map();
    const input = JSON.parse(raw);
    if (!Array.isArray(input)) throw new Error('Invalid raw policies');
    const result = new Map();
    for (const item of input) {
        if (!item || typeof item !== 'object') throw new Error('Invalid raw policy');
        const {host,repo,ref,asset,headers} = item;
        const parts = typeof repo === 'string' ? repo.split('/') : [];
        if (typeof host !== 'string' || !hostPattern.test(host) || pages.has(host)
            || parts.length !== 2 || !parts.every(s=>segmentPattern.test(s)) || !isAllowedRepo(...parts)
            || typeof ref !== 'string' || !segmentPattern.test(ref)
            || typeof asset !== 'string' || !asset.split('/').every(s=>segmentPattern.test(s))) throw new Error('Invalid raw policy scope');
        const key = rawKey(host,repo,ref,asset);
        if (result.has(key)) throw new Error('Duplicate raw policy');
        result.set(key,validatedHeaders(headers));
    }
    return result;
}

function hostOf(req) {
    const host = String(req.headers.host || '').toLowerCase();
    return host.endsWith(':443') ? host.slice(0,-4) : host;
}

function createStaticResponsePolicy({pages,isAllowedRepo,frameSources,rawPolicies}) {
    let frames = new Map(), policies = new Map();
    try {
        const nextFrames = parseFrameSources(frameSources,pages);
        const nextPolicies = parseRawPolicies(rawPolicies,pages,isAllowedRepo);
        frames = nextFrames;
        policies = nextPolicies;
    } catch (_) {
        console.error('Invalid static response policy configuration');
    }
    return {
        pageCsp(req, base) {
            const sources = frames.get(hostOf(req));
            return sources ? base.replace(/(?:^|; )frame-src [^;]+/, directive => directive + ' ' + sources.join(' ')) : base;
        },
        rawHeaders(req, route, asset) {
            if (!route) return null;
            return policies.get(rawKey(hostOf(req),route.owner+'/'+route.repo,route.ref,asset)) || null;
        },
    };
}
module.exports = { createStaticResponsePolicy };
