import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const runFile = promisify(execFile);
const serverPath = fileURLToPath(new URL('./server.js', import.meta.url));
const repo = 'example/client';
const pageHost = 'localhost';
const expectedHeaders = {
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()',
};

async function makeRepo(root) {
    const source = join(root, 'source');
    const upstream = join(root, 'upstream');
    await mkdir(source);
    const git = async (...args) => (await runFile('git', args, { cwd: source })).stdout.trim();
    await git('init', '--quiet', '--initial-branch=main');
    for (const [file, contents] of Object.entries({
        'index.html': '<!doctype html><title>Client</title>',
        'manifest.webmanifest': '{}',
        'sw.js': 'self.addEventListener("fetch", () => {});',
        'app.js': 'export {};',
        'widgets/index.html': '<!doctype html><title>Widget</title>',
        'widgets/run.js': 'export {};',
        'widgets/other.js': 'export {};',
        'app.css': 'body { margin: 0; }',
        'tests/index.html': '<title>Tests</title>',
        'nested/tool.cjs': 'module.exports = {};',
        'nap.json': '{"name":"client","include":["**"]}',
    })) {
        const target = join(source, file);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, contents);
    }
    await git('add', '--all');
    const commit = await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        'commit-tree', await git('write-tree'), '-m', 'Static file fixture');
    await git('update-ref', 'refs/heads/main', commit);
    const bare = join(upstream, repo + '.git');
    await mkdir(dirname(bare), { recursive: true });
    await git('clone', '--quiet', '--bare', source, bare);
    return { upstream, commit };
}

async function startServer(t, root, upstream, serveAllFiles, extraEnv = {}) {
    const env = {
        ...process.env,
        PORT: '0',
        NAP_CDN_DATA: join(root, serveAllFiles ? 'all-files-data' : 'default-data'),
        NAP_CDN_UPSTREAM: upstream,
        NAP_PAGES: JSON.stringify({ [pageHost]: repo }),
        CDN_ALLOWED_OWNERS: 'example',
        ...extraEnv,
    };
    delete env.NAP_CDN_SERVE_ALL_FILES;
    if (serveAllFiles) env.NAP_CDN_SERVE_ALL_FILES = serveAllFiles;
    const server = spawn(process.execPath, [serverPath], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(server, 'close');
    t.after(async () => {
        server.kill();
        await closed;
    });
    let stderr = '';
    server.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const stdout = createInterface({ input: server.stdout });
    const [line] = await Promise.race([
        once(stdout, 'line', { signal: AbortSignal.timeout(5000) }),
        closed.then(([code]) => { throw new Error(`CDN exited (${code}): ${stderr}`); }),
    ]);
    const port = line.match(/^nap-cdn listening on (\d+)/)?.[1];
    assert.ok(port, line);
    return (path, options, host = '127.0.0.1') => {
        if (options?.headers?.Host) return new Promise((resolve,reject) => {
            const req = httpRequest({hostname:'127.0.0.1',port:Number(port),path,method:options.method||'GET',headers:options.headers},res=>{
                const chunks=[];
                res.on('data',chunk=>chunks.push(chunk));
                res.on('end',()=>resolve(new Response(chunks.length?Buffer.concat(chunks):null,{status:res.statusCode,headers:res.headers})));
                res.on('error',reject);
            });
            req.on('error',reject);
            req.setTimeout(5000,()=>req.destroy(new Error('HTTP timeout')));
            req.end();
        });
        return fetch(`http://${host}:${port}${path}`, { signal: AbortSignal.timeout(5000), ...options });
    };
}

function checkHeaders(response) {
    for (const [name, value] of Object.entries(expectedHeaders)) {
        assert.equal(response.headers.get(name), value, name);
    }
}

test('CDN static delivery', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'nap-cdn-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { upstream, commit } = await makeRepo(root);
    const raw = `/${repo}/${commit}`;
    await t.test('default delivery and package API', async (t) => {
        const request = await startServer(t, root, upstream);
        const requestPage = (path, options) => request(path, {
            ...options,
            headers: { 'X-Forwarded-Proto': 'https' },
        }, pageHost);
        const health = await request('/healthz');
        assert.equal(health.status, 200);
        assert.equal(await health.text(), 'ok\n');

        for (const html of [await requestPage('/'), await request(raw + '/index.html')]) {
            assert.equal(html.status, 200);
            checkHeaders(html);
            assert.ok(html.headers.get('content-security-policy')?.split('; ').includes("frame-ancestors 'self'"));
            assert.match(await html.text(), /<title>Client<\/title>/);
        }

        const manifest = await requestPage('/manifest.webmanifest');
        assert.equal(manifest.status, 200);
        assert.equal(manifest.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
        await manifest.json();

        for (const worker of [await requestPage('/sw.js'), await request(raw + '/sw.js', { method: 'HEAD' })]) {
            assert.equal(worker.status, 200);
            assert.equal(worker.headers.get('cache-control'), 'no-cache');
            await worker.text();
        }

        for (const [name, type] of [['app.js', 'text/javascript'], ['app.css', 'text/css']]) {
            const asset = await request(raw + '/' + name);
            assert.equal(asset.status, 200);
            assert.equal(asset.headers.get('content-type'), type + '; charset=utf-8');
            assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
            checkHeaders(asset);
            await asset.text();
        }

        for (const name of ['tests', '%74ests/index.html', 'nap.json', 'nested/tool.cjs']) {
            for (const [send, path] of [[requestPage, '/' + name], [request, raw + '/' + name]]) {
                const response = await send(path, { redirect: 'manual' });
                assert.equal(response.status, 404, path);
                await response.text();
            }
        }

        const info = await request(`/api/repos/${repo}`);
        assert.equal(info.status, 200);
        const { declaration, latest } = await info.json();
        assert.equal(declaration.name, 'client');

        const versionPath = `/api/repos/${repo}/versions/${latest.id}`;
        const detail = await request(versionPath);
        assert.equal(detail.status, 200);
        const { manifest: versionManifest } = await detail.json();
        assert.ok(versionManifest.files['nap.json']);
        const manifestFile = await request(`/${repo}/latest/version-manifest.json`);
        assert.equal(manifestFile.status, 200);
        assert.deepEqual((await manifestFile.json()).files, versionManifest.files);
        const zip = await request(versionPath + '/archive.zip');
        assert.equal(zip.status, 200);
        assert.equal(zip.headers.get('content-type'), 'application/zip');
        assert.ok((await zip.arrayBuffer()).byteLength > 22);
    });

    await t.test('allow all static files', async (t) => {
        const request = await startServer(t, root, upstream, '1');
        for (const name of ['tests/index.html', 'nap.json', 'nested/tool.cjs']) {
            const response = await request(raw + '/' + name);
            assert.equal(response.status, 200, name);
            await response.text();
        }
    });
});

test('configured static policy is scoped to exact page host and resolved raw asset', async t => {
    const root = await mkdtemp(join(tmpdir(),'nap-static-policy-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const {upstream,commit}=await makeRepo(root);
    const host='cdn.example.test', parent='app.example.test';
    const url='https://'+host+'/'+repo+'/latest/widgets/';
    const pages=JSON.stringify({[parent]:repo,'other.example.test':repo});
    const csp="default-src 'none'; script-src "+url+"run.js https://widgets.example.test; frame-ancestors https://"+parent+"; worker-src 'none'";
    const headers={'Content-Security-Policy':csp,'Referrer-Policy':'no-referrer','Permissions-Policy':'camera=(), microphone=()','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
    const entries=['widgets/index.html','widgets/run.js'].map(asset=>({host,repo,ref:'latest',asset,headers}));
    const extra={NAP_PAGES:pages,NAP_PAGE_FRAME_SOURCES:JSON.stringify({[parent]:[url]}),NAP_RAW_STATIC_POLICIES:JSON.stringify(entries)};
    const request=await startServer(t,root,upstream,null,extra);
    const at=(h,p,options={})=>request(p,{...options,headers:{...options.headers,Host:h}});
    const page=await at(parent,'/');
    assert.equal(page.status,200);
    const frame=page.headers.get('content-security-policy').split(';').find(x=>x.trim().startsWith('frame-src '));
    assert.ok(frame.includes(url));assert.ok(!frame.split(/\s+/).includes('https://'+host));
    assert.ok(!(await at('other.example.test','/')).headers.get('content-security-policy').includes(url));
    for(const p of ['/'+repo+'/latest/widgets/','/'+repo+'/latest/widgets/index.html','/'+repo+'/latest/widgets/%69ndex.html?x=1','/'+repo+'/latest/widgets/run.js']) {
        const res=await at(host,p);
        assert.equal(res.status,200,p);
        for(const [name,value] of Object.entries(headers))assert.equal(res.headers.get(name),value,name);
        assert.equal(res.headers.get('access-control-allow-origin'),null);
        assert.equal(res.headers.get('set-cookie'),null);
    }
    const head=await at(host,'/'+repo+'/latest/widgets/',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');assert.equal(head.headers.get('content-security-policy'),csp);
    for(const [h,p] of [[host,'/'+repo+'/'+commit+'/widgets/'],[host,'/'+repo+'/latest/widgets/other.js'],['evil.example.test','/'+repo+'/latest/widgets/'],[parent,'/widgets/']]) {
        const res=await at(h,p);
        assert.equal(res.status,200,p);
        assert.notEqual(res.headers.get('content-security-policy'),csp);
        assert.equal(res.headers.get('access-control-allow-origin'),'*');
    }
    const invalid=await startServer(t,root,upstream,null,{...extra,NAP_RAW_STATIC_POLICIES:JSON.stringify([{...entries[0],headers:{...headers,'Content-Security-Policy':"default-src *"}}])});
    assert.ok(!(await invalid('/',{headers:{Host:parent}})).headers.get('content-security-policy').includes(url));
    assert.notEqual((await invalid('/'+repo+'/latest/widgets/',{headers:{Host:host}})).headers.get('content-security-policy'),csp);
});
