import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const rootRepo = resolve(new URL('..', import.meta.url).pathname);
const tool = join(rootRepo, 'tools/offline-delivery-inventory.mjs');
const hash = b => createHash('sha256').update(b).digest('hex');
async function fixture(t, platform, opts = {}) {
 const root=await mkdtemp(join(tmpdir(),'inventory-platform-')); t.after(()=>rm(root,{recursive:true,force:true}));
 const input=join(root,'input'), bin=join(root,'bin'); await mkdir(join(input,'pandoc'),{recursive:true}); await mkdir(bin);
 const arch=platform.slice(6), archive=`pandoc/pandoc-3.8.2-1-${arch}.deb`, deb=join(input,archive);
 const debroot=join(root,'deb'); await mkdir(join(debroot,'DEBIAN'),{recursive:true}); await writeFile(join(debroot,'DEBIAN/control'),`Package: pandoc\nVersion: 3.8.2-1\nArchitecture: ${opts.debArch ?? arch}\nMaintainer: fixture\nDescription: synthetic\n`); const built=spawnSync('dpkg-deb',['--build',debroot,deb]); assert.equal(built.status,0,built.stderr?.toString());
 const bytes=await import('node:fs/promises').then(fs=>fs.readFile(deb));
 await writeFile(join(input,'runtime-packages.json'),JSON.stringify({runtimePackages:[]}));
 const context=join(root,'context'); await mkdir(join(context,'deployments'),{recursive:true}); await writeFile(join(context,'deployments/Dockerfile.offline'),'FROM scratch\n'); await writeFile(join(context,'package.json'),JSON.stringify({name:'hackmd',version:'2.6.2'})); await writeFile(join(context,'package-lock.json'),JSON.stringify({packages:{}})); await writeFile(join(context,'.dockerignore'),'.git\noffline-input/*\n!offline-input/node_modules/\n!offline-input/pandoc/pandoc-3.8.2-1-*.deb\n');
 const git=join(bin,'git'); await writeFile(git, '#!/bin/sh\n[ "$1" = rev-parse ] && [ "$2" = HEAD ] || exit 2\nprintf "%s\n" synthetic-head\n'); await chmod(git,0o755);
 const docker=join(bin,'docker'); await writeFile(docker,`#!/bin/sh\nif [ "$1 $2" = "image inspect" ]; then printf '[{"Id":"sha256:${'c'.repeat(64)}","Architecture":"${arch}","Os":"linux","Size":1,"RootFS":{"Layers":[]}}]'; exit 0; fi\nif [ "$1" = run ]; then printf 'base\\t1\\t${arch}\\n'; exit 0; fi\nexit 4\n`); await chmod(docker,0o755);
 const manifest={schemaVersion:1,platform,pandoc:{version:'3.8.2',archive,architecture:opts.noArch?undefined:arch,sha256:opts.badSha?'0'.repeat(64):hash(bytes)},nodeImage:'node@sha256:'+'d'.repeat(64),runtimeImage:'runtime@sha256:'+'d'.repeat(64),runtimeImageDigest:'sha256:'+'c'.repeat(64),upstreamIntegrity:{}};
 await writeFile(join(input,'offline-build.json'),JSON.stringify(manifest)); return {root,input,context,bin,manifest};
}
async function run(f,platform){const r=spawnSync(process.execPath,[tool,'--context',f.context,'--input',f.input,'--image','fixture:local'],{encoding:'utf8',env:{...process.env,PATH:f.bin+':'+process.env.PATH}}); return {status:r.status,stdout:r.stdout,stderr:r.stderr,text:r.stdout+r.stderr};}
test('inventory emits AMD64 and ARM64 image/SBOM platform',async t=>{for(const p of ['linux/amd64','linux/arm64']){const f=await fixture(t,p);const r=await run(f,p);assert.equal(r.status,0,r.text);const obj=JSON.parse(r.stdout);assert.equal(obj.platform,p);assert.equal(obj.image.architecture,p.slice(6));assert.equal(obj.sbom.components.find(c=>c.name==='pandoc').hashes[0].content,f.manifest.pandoc.sha256);}});
test('legacy ARM64 accepted only with package metadata and SHA',async t=>{const f=await fixture(t,'linux/arm64',{noArch:true});const r=await run(f,'linux/arm64');assert.equal(r.status,0,r.text);});
test('wrong package architecture and SHA fail closed',async t=>{for(const opts of [{debArch:'arm64'},{badSha:true}]){const f=await fixture(t,'linux/amd64',opts);const r=await run(f,'linux/amd64');assert.equal(r.status,1);assert.match(r.text,opts.badSha?/SHA-256 mismatch/:/package architecture mismatch/);}});
test('AMD64 without explicit architecture fails closed',async t=>{const f=await fixture(t,'linux/amd64',{noArch:true});const r=await run(f,'linux/amd64');assert.equal(r.status,1);assert.match(r.text,/architecture must match/);});

test('rejects pandoc traversal outside offline input',async t=>{const f=await fixture(t,'linux/amd64');const outside=join(f.root,'pandoc-3.8.2-1-amd64.deb');await (await import('node:fs/promises')).copyFile(join(f.input,f.manifest.pandoc.archive),outside);f.manifest.pandoc.archive='../pandoc-3.8.2-1-amd64.deb';f.manifest.pandoc.sha256=hash(await (await import('node:fs/promises')).readFile(outside));await writeFile(join(f.input,'offline-build.json'),JSON.stringify(f.manifest));const r=await run(f,'linux/amd64');assert.equal(r.status,1);assert.match(r.stderr,/escapes offline input/);});
test('rejects pandoc parent symlink escape',async t=>{const f=await fixture(t,'linux/amd64');const outside=join(f.root,'outside');await mkdir(outside);const real=join(f.input,f.manifest.pandoc.archive);await (await import('node:fs/promises')).rename(real,join(outside,'pandoc-3.8.2-1-amd64.deb'));await (await import('node:fs/promises')).rm(join(f.input,'pandoc'),{recursive:true});await (await import('node:fs/promises')).symlink(outside,join(f.input,'pandoc'));f.manifest.pandoc.sha256=hash(await (await import('node:fs/promises')).readFile(join(outside,'pandoc-3.8.2-1-amd64.deb')));await writeFile(join(f.input,'offline-build.json'),JSON.stringify(f.manifest));const r=await run(f,'linux/amd64');assert.equal(r.status,1);assert.match(r.stderr,/realpath escapes offline input/);});
