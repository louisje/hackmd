#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const args = process.argv.slice(2);
const get = name => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const context = resolve(get('--context') ?? process.cwd());
const input = resolve(get('--input') ?? resolve(context, 'offline-input'));
const image = get('--image');
const output = get('--output');
const sbomOutput = get('--sbom-output');
const manifestPath = resolve(get('--manifest') ?? resolve(input, 'offline-build.json'));
if (!image) {
  console.error('usage: node tools/offline-delivery-inventory.mjs --context <checkout> --input <offline-input> --image <local-image> [--manifest <offline-build.json>] [--output <json>]');
  process.exit(2);
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fileDigest = async path => sha256(await readFile(path));
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const fail = message => { throw new Error(message); };

const purlPart = value => encodeURIComponent(String(value)).replace(/%2F/g, '/');
const npmNameFromPath = path => {
  const marker = 'node_modules/';
  const i = path.lastIndexOf(marker);
  if (i < 0) return null;
  const rest = path.slice(i + marker.length);
  if (rest.startsWith('@')) {
    const parts = rest.split('/');
    return parts.length >= 2 ? parts.slice(0, 2).join('/') : rest;
  }
  return rest.split('/')[0];
};

try {
  const [buildManifest, runtimeManifest, packageJson, packageLock, dockerignore] = await Promise.all([
    readJson(manifestPath),
    readJson(resolve(input, 'runtime-packages.json')),
    readJson(resolve(context, 'package.json')),
    readJson(resolve(context, 'package-lock.json')),
    readFile(resolve(context, '.dockerignore'), 'utf8'),
  ]);
  const requiredContextRules = ['.git', 'offline-input/*', '!offline-input/node_modules/', '!offline-input/pandoc/pandoc-3.8.2-1-*.deb'];
  const missingContextRules = requiredContextRules.filter(rule => !dockerignore.split(/\r?\n/).some(line => line.trim() === rule));
  if (missingContextRules.length) fail('docker build context policy missing: ' + missingContextRules.join(', '));
  const platformArch = { 'linux/amd64': 'amd64', 'linux/arm64': 'arm64' }[buildManifest.platform];
  if (!platformArch) fail('offline build manifest platform must be linux/amd64 or linux/arm64');
  const pandocArchive = String(buildManifest.pandoc?.archive ?? '');
  const pandocArchitecture = buildManifest.pandoc?.architecture ?? (buildManifest.platform === 'linux/arm64' && pandocArchive.endsWith('-arm64.deb') ? 'arm64' : null);
  if (pandocArchitecture !== platformArch) fail('pandoc architecture must match build platform');
  if (!pandocArchive.endsWith('-' + platformArch + '.deb')) fail('pandoc archive architecture mismatch');
  const inputReal = await import('node:fs/promises').then(fs => fs.realpath(input));
  const pandocPath = resolve(input, pandocArchive);
  const pandocRelative = relative(input, pandocPath);
  if (!pandocRelative || pandocRelative === '..' || pandocRelative.startsWith('..' + sep) || isAbsolute(pandocRelative)) fail('pandoc archive escapes offline input');
  const pandocInfo = await import('node:fs/promises').then(fs => fs.lstat(pandocPath)).catch(() => null);
  if (!pandocInfo?.isFile() || pandocInfo.isSymbolicLink()) fail('pandoc archive must be a regular non-symlink file');
  const pandocReal = await import('node:fs/promises').then(fs => fs.realpath(pandocPath));
  const realRelative = relative(inputReal, pandocReal);
  if (!realRelative || realRelative === '..' || realRelative.startsWith('..' + sep) || isAbsolute(realRelative)) fail('pandoc archive realpath escapes offline input');
  if (await fileDigest(pandocPath) !== buildManifest.pandoc?.sha256) fail('pandoc archive SHA-256 mismatch');
  const pandocFields = await Promise.all(['Package', 'Version', 'Architecture'].map(async field => (await exec('dpkg-deb', ['-f', pandocPath, field])).stdout.trim()));
  if (pandocFields[0] !== 'pandoc') fail('pandoc package name mismatch');
  if (pandocFields[1] !== '3.8.2-1') fail('pandoc package version mismatch');
  if (pandocFields[2] !== platformArch) fail('pandoc package architecture mismatch');
  if (buildManifest.runtimeImageDigest && !/^sha256:[0-9a-f]{64}$/.test(buildManifest.runtimeImageDigest)) {
    fail('runtimeImageDigest must be a pinned local image ID');
  }

  const [{ stdout: gitHead }, { stdout: imageJson }] = await Promise.all([
    exec('git', ['rev-parse', 'HEAD'], { cwd: context }),
    exec('docker', ['image', 'inspect', image], { maxBuffer: 4 * 1024 * 1024 }),
  ]);
  const [imageInfo] = JSON.parse(imageJson);
  if (imageInfo.Architecture !== platformArch || imageInfo.Os !== 'linux') fail('image must match ' + buildManifest.platform);
  if (buildManifest.runtimeImageDigest && imageInfo.Config?.Labels?.['org.opencontainers.image.revision']) {
    // Labels are recorded below; absence is a provenance gap, not a reason to invent one.
  }

  const lockComponents = [];
  for (const [path, entry] of Object.entries(packageLock.packages ?? {})) {
    if (!path || path === '') continue;
    if (!entry?.version) continue;
    const name = npmNameFromPath(path);
    if (!name) continue;
    const component = {
      type: 'library',
      name,
      version: entry.version,
      purl: `pkg:npm/${purlPart(name)}@${purlPart(entry.version)}`,
      properties: [
        { name: 'source', value: 'package-lock.json' },
        { name: 'inventory', value: 'lock-declared' },
      ],
    };
    if (entry.integrity) component.properties.push({ name: 'npm:integrity', value: entry.integrity });
    lockComponents.push(component);
  }

  const { stdout: dpkgOutput } = await exec('docker', [
    'run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh', image,
    '-lc', "dpkg-query -W -f='\${Package}\\t\${Version}\\t\${Architecture}\\n' | sort",
  ], { maxBuffer: 4 * 1024 * 1024 });
  const baseDebComponents = dpkgOutput.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const [name, version, architecture] = line.split('\t');
    return {
      type: 'library',
      name,
      version,
      purl: `pkg:deb/debian/${purlPart(name)}@${purlPart(version)}?arch=${purlPart(architecture)}`,
      properties: [
        { name: 'source', value: 'base-image dpkg database' },
        { name: 'inventory', value: 'installed' },
        { name: 'architecture', value: architecture },
      ],
    };
  });
  const installedDebVersions = new Map(baseDebComponents.map(component => [component.name, component.version]));
  const debComponents = runtimeManifest.runtimePackages.map(pkg => ({
    type: 'library',
    scope: 'optional',
    name: pkg.name,
    version: pkg.version,
    purl: `pkg:deb/debian/${purlPart(pkg.name)}@${purlPart(pkg.version)}?arch=${purlPart(pkg.architecture)}`,
    hashes: [{ alg: 'SHA-256', content: pkg.sha256 }],
    properties: [
      { name: 'source', value: pkg.source?.origin ?? 'runtime-packages.json' },
      { name: 'inventory', value: 'runtime-input-artifact' },
      { name: 'installed', value: String(installedDebVersions.get(pkg.name) === pkg.version || installedDebVersions.get(pkg.name + ':' + pkg.architecture) === pkg.version) },
      { name: 'source:verified', value: String(pkg.source?.verified === true) },
      { name: 'architecture', value: pkg.architecture },
    ],
  }));

  const pandoc = buildManifest.pandoc;
  const components = [
    {
      type: 'application',
      name: packageJson.name ?? 'hackmd',
      version: packageJson.version ?? 'unknown',
      purl: `pkg:npm/${purlPart(packageJson.name ?? 'hackmd')}@${purlPart(packageJson.version ?? 'unknown')}`,
      properties: [{ name: 'source', value: 'working-tree + package-lock.json' }],
    },
    {
      type: 'library',
      name: 'pandoc',
      version: pandoc.version,
      purl: `pkg:generic/pandoc@${purlPart(pandoc.version)}`,
      hashes: [{ alg: 'SHA-256', content: pandoc.sha256 }],
      properties: [
        { name: 'source', value: 'GitHub release asset' },
        { name: 'source:digest', value: buildManifest.upstreamIntegrity?.pandocReleaseAssetDigest ?? 'unverified' },
      ],
    },
    ...baseDebComponents,
    ...debComponents,
    ...lockComponents,
  ];

  const bom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: (() => { const h = sha256(Buffer.from(String(gitHead).trim())).slice(0, 32); return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; })(),
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: [{ vendor: 'HackMD', name: 'offline-delivery-inventory', version: '1' }],
      component: components[0],
    },
    components,
  };

  const inventory = {
    schemaVersion: 1,
    generatedBy: 'offline-delivery-inventory',
    platform: buildManifest.platform,
    git: { head: gitHead.trim() },
    source: {
      packageJsonSha256: await fileDigest(resolve(context, 'package.json')),
      packageLockSha256: await fileDigest(resolve(context, 'package-lock.json')),
      offlineBuildManifestSha256: await fileDigest(manifestPath),
      runtimePackagesManifestSha256: await fileDigest(resolve(input, 'runtime-packages.json')),
      dockerfileSha256: await fileDigest(resolve(context, 'deployments/Dockerfile.offline')),
      dockerignoreSha256: await fileDigest(resolve(context, '.dockerignore')),
    },
    contextPolicy: { requiredRules: requiredContextRules, status: 'verified' },
    buildInputs: {
      nodeImage: buildManifest.nodeImage,
      runtimeImage: buildManifest.runtimeImage,
      runtimeImageDigest: buildManifest.runtimeImageDigest ?? null,
      pandoc: { version: pandoc.version, archive: pandoc.archive, sha256: pandoc.sha256 },
      npmLockPackages: lockComponents.length,
      debBasePackages: baseDebComponents.length,
      debRuntimePackages: debComponents.length,
      debRuntimeInstalledOverlap: debComponents.filter(component => component.properties.some(property => property.name === 'installed' && property.value === 'true')).length,
      debUniqueInstalledPackages: baseDebComponents.length,
    },
    image: {
      reference: image,
      configId: imageInfo.Id,
      architecture: imageInfo.Architecture,
      os: imageInfo.Os,
      size: imageInfo.Size,
      created: imageInfo.Created,
      rootfsLayers: imageInfo.RootFS?.Layers ?? [],
      repoDigests: imageInfo.RepoDigests ?? [],
      labels: imageInfo.Config?.Labels ?? null,
    },
    trust: {
      debian: 'manifest records signed Debian InRelease/Packages verification',
      pandoc: buildManifest.upstreamIntegrity?.pandocReleaseAssetDigest ?? 'not-verified',
      releaseSignature: 'not-verified',
      ociProvenance: (imageInfo.RepoDigests ?? []).length ? 'digest-present-but-signature-not-verified' : 'not-available',
      deploymentReady: false,
    },
    sbom: bom,
  };

  const text = JSON.stringify(inventory, null, 2) + '\n';
  if (output) await writeFile(resolve(output), text, { mode: 0o644 });
  else process.stdout.write(text);
  if (sbomOutput) await writeFile(resolve(sbomOutput), JSON.stringify(bom, null, 2) + '\n', { mode: 0o644 });
  console.error(JSON.stringify({
    status: 'inventory-ready',
    image: imageInfo.Id,
    components: components.length,
    npmLockPackages: lockComponents.length,
    debBasePackages: baseDebComponents.length,
    debRuntimePackages: debComponents.length,
    debRuntimeInstalledOverlap: debComponents.filter(component => component.properties.some(property => property.name === 'installed' && property.value === 'true')).length,
    debUniqueInstalledPackages: baseDebComponents.length,
    releaseSignature: 'not-verified',
    deploymentReady: false,
  }));
} catch (error) {
  console.error('offline delivery inventory failed: ' + error.message);
  process.exitCode = 1;
}
