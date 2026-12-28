/**
 * Prepare the Vite build output for embedding inside the Scripting App's
 * "Folia In Scripting" script. Run AFTER `vite build`:
 *
 *   FOLIA_NO_PWA=true bun node_modules/vite/bin/vite.js build
 *   bun dev/build/prepare-scripting-web.mjs
 *
 * What it does:
 *  1. Copies dist/ -> <scripting repo>/scripts/Folia In Scripting/web/
 *  2. Removes the CDN importmap from index.html (all those libs are already
 *     bundled into the local JS by Vite; the importmap is a stale leftover
 *     that otherwise makes WKWebView request aistudiocdn.com on first load).
 *  3. Drops build outputs the script never uses (stage-client / mod-export).
 *  4. Stabilizes Vite/Rolldown content-hashed asset names (e.g. main-02IQf-yW.js ->
 *     main.js), rewrites every reference, and appends `?v=<content stamp>` so the in-app
 *     HttpServer can serve `/assets/*` as `immutable` while HTML/runtime-config.js stay
 *     `no-store`. Scripting's remoteResource sync never deletes files, so hashes only
 *     caused unbounded accumulation of stale assets. Stable names + one content stamp
 *     mean every rebuild produces exactly the same file set with a fresh cache URL.
 *  5. Converts PNG/JPG images to WebP and inlines them as base64 data URLs in the JS,
 *     then deletes the image files. Cuts total image bytes by ~90% and the asset count
 *     by ~28 files. Requires the `sharp` devDependency (declared in package.json).
 *  6. Prunes unreferenced assets via a transitive reference closure (safety net; after
 *     stabilization there should be nothing to prune).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')
const distDir = path.join(repoRoot, 'dist')

const DEFAULT_TARGET = path.resolve(repoRoot, '../Scripting/scripts/Folia In Scripting/web')
const targetArg = process.argv[2]
const webDir = targetArg ? path.resolve(targetArg) : DEFAULT_TARGET

if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  console.error('dist/index.html not found - run vite build first')
  process.exit(1)
}

// 1. Fresh target
fs.rmSync(webDir, { recursive: true, force: true })
fs.mkdirSync(webDir, { recursive: true })
fs.cpSync(distDir, webDir, { recursive: true })
console.log('copied dist ->', webDir)

// 1b. Stabilize hashed asset names so the published file set is byte-for-byte stable across
// rebuilds. The in-app HttpServer serves versioned `/assets/*` with Cache-Control: immutable
// and all other files with no-store; step 1d stamps the stable names with the build content
// hash so a rebuild always gets a fresh URL. Hashed file names only hurt: Scripting's
// remoteResource sync ADDS/OVERWRITES but never DELETES, so each rebuild left a brand-new set
// of hash-named files on the device forever.
//
// Vite/Rolldown emits `<base>-<8 char base64url hash>.<ext>`. We strip the hash and rewrite
// every textual reference (index.html, JS, CSS, worker code, sw, source maps). Rewriting the
// full file name (not just the hash) covers both `assets/name-HASH.js` and `/assets/name-HASH.js`
// and bare `name-HASH.js` forms. The walker is declared as a function below and hoisted here.
const STABLE_HASH_RE = /^(.+)-([A-Za-z0-9_-]{8})\.([A-Za-z0-9]+)$/;
const TEXT_FILE_RE = /\.(?:js|css|html|json|svg|map|txt)$/i;

function stabilizeAssetNames(dir) {
  const assetDir = path.join(dir, 'assets');
  if (!fs.existsSync(assetDir)) return;

  const mapping = new Map();   // hashed file name -> stable file name
  const owner = new Map();     // stable file name -> hashed file name (collision guard)
  const collisions = [];

  for (const name of fs.readdirSync(assetDir)) {
    const full = path.join(assetDir, name);
    if (!fs.statSync(full).isFile()) continue;
    const m = name.match(STABLE_HASH_RE);
    if (!m) continue;
    const stable = `${m[1]}.${m[3]}`;
    const previous = owner.get(stable);
    if (previous && previous !== name) {
      // Two different hashes collapsing to one stable name would lose a file. Keep both hashed.
      collisions.push(`${name} and ${previous} both map to ${stable}; kept hashed`);
      continue;
    }
    owner.set(stable, name);
    mapping.set(name, stable);
  }
  if (mapping.size === 0) {
    console.log('asset names already stable (no hash suffix found)');
    return;
  }

  let rewritten = 0;
  for (const rel of walkFiles(dir)) {
    if (!TEXT_FILE_RE.test(rel)) continue;
    const full = path.join(dir, rel);
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
    let next = text;
    for (const [hashed, stable] of mapping) {
      if (next.includes(hashed)) next = next.split(hashed).join(stable);
    }
    if (next !== text) {
      fs.writeFileSync(full, next, 'utf8');
      rewritten++;
    }
  }

  let renamed = 0;
  for (const [hashed, stable] of mapping) {
    const from = path.join(assetDir, hashed);
    const to = path.join(assetDir, stable);
    if (!fs.existsSync(from) || fs.existsSync(to)) continue;
    fs.renameSync(from, to);
    renamed++;
  }
  console.log(`stabilized asset names: ${renamed} renamed, ${rewritten} files rewritten` +
    (collisions.length ? `, ${collisions.length} collision(s) kept hashed` : ''));
  for (const c of collisions) console.warn('  ', c);
}
stabilizeAssetNames(webDir)

// 1c. Convert PNG/JPG assets to WebP and inline as base64 data URLs, then delete the image
// files. Vite compiles image imports into plain strings like `/assets/avatar5.png`, so a
// literal string replacement is sufficient and safe (base64 has no backtick / `${` / `<`).
// Degrades gracefully when sharp is unavailable: images stay as files, build still succeeds.
const INLINE_QUALITY = 82;
const INLINE_EXT = /\.(?:png|jpe?g)$/i;

async function inlineImagesAsDataUrls(dir) {
  let sharp;
  try {
    sharp = (await import('sharp')).default;
  } catch {
    console.warn('sharp unavailable - skipping image inlining (PNG/JPG kept as files)');
    return;
  }
  const assetDir = path.join(dir, 'assets');
  if (!fs.existsSync(assetDir)) return;
  const images = fs.readdirSync(assetDir).filter(n => INLINE_EXT.test(n));
  if (!images.length) return;

  const replacements = new Map();
  let rawBytes = 0, webpBytes = 0;
  for (const name of images) {
    try {
      const raw = fs.readFileSync(path.join(assetDir, name));
      const webp = await sharp(raw).webp({ quality: INLINE_QUALITY }).toBuffer();
      rawBytes += raw.length; webpBytes += webp.length;
      replacements.set(name, 'data:image/webp;base64,' + webp.toString('base64'));
    } catch (e) {
      console.warn('  image convert failed:', name, '-', e.message);
    }
  }
  if (!replacements.size) return;

  let rewritten = 0;
  for (const rel of walkFiles(dir)) {
    if (!TEXT_FILE_RE.test(rel)) continue;
    const full = path.join(dir, rel);
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
    let next = text;
    for (const [name, url] of replacements) {
      next = next.split('/assets/' + name).join(url).split('assets/' + name).join(url);
    }
    if (next !== text) {
      fs.writeFileSync(full, next, 'utf8');
      rewritten++;
    }
  }
  for (const name of replacements.keys()) fs.rmSync(path.join(assetDir, name));
  console.log(`inlined ${replacements.size} images: ${(rawBytes / 1048576).toFixed(2)}MB -> ${(webpBytes / 1048576).toFixed(2)}MB webp, ${rewritten} files rewritten, ${replacements.size} files removed`);
}
await inlineImagesAsDataUrls(webDir)

// 1d. Version stable asset URLs with a content stamp so WKWebView can cache `/assets/*`
// with `immutable` without ever serving a stale bundle. Scripting's remoteResource sync
// never deletes files, so stable names + `?v=<stamp>` is the only cache-busting handle
// that keeps the published file set bounded. The in-app HttpServer reads
// `assets/build-stamp.txt` once at boot and only sends `public, max-age=31536000,
// immutable` when the URL carries the current stamp; documents and runtime-config.js
// stay `no-store`.
import crypto from 'node:crypto';

function versionAssetRefs(dir) {
  const assetDir = path.join(dir, 'assets');
  if (!fs.existsSync(assetDir)) return;
  const assetNames = new Set(fs.readdirSync(assetDir).filter(n => fs.statSync(path.join(assetDir, n)).isFile()));
  const mainPath = path.join(assetDir, 'main.js');
  const hash = crypto.createHash('sha256');
  for (const name of [...assetNames].sort()) {
    hash.update(name);
    hash.update(fs.readFileSync(path.join(assetDir, name)));
  }
  const stamp = hash.digest('hex').slice(0, 12);
  fs.writeFileSync(path.join(assetDir, 'build-stamp.txt'), stamp + '\n', 'utf8');

  // Only rewrite textual references to files that exist in assets/. Handles Vite's
  // `/assets/foo.js`, `assets/foo.js`, and relative `./foo.js` (dynamic imports/workers).
  const refRe = /(?:\/assets\/|assets\/|\.\/)([A-Za-z0-9_.@-]+\.(?:js|css|svg|woff2?|ttf|png|jpe?g|webp|ico|json))(?![A-Za-z0-9_?&=./-])/g;
  let rewritten = 0;
  for (const rel of walkFiles(dir)) {
    if (!TEXT_FILE_RE.test(rel) || rel === 'assets/build-stamp.txt') continue;
    const full = path.join(dir, rel);
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
    const next = text.replace(refRe, (match, name) => {
      if (!assetNames.has(name)) return match;
      const prefix = match.slice(0, match.length - name.length);
      return `${prefix}${name}?v=${stamp}`;
    });
    if (next !== text) {
      fs.writeFileSync(full, next, 'utf8');
      rewritten++;
    }
  }
  console.log(`versioned asset refs: stamp=${stamp}, ${rewritten} files rewritten`);
}
versionAssetRefs(webDir)

// 2. Strip the CDN importmap from index.html
const indexPath = path.join(webDir, 'index.html')
let html = fs.readFileSync(indexPath, 'utf8')
// Rolldown emits modulepreload hints for every dynamic-import group reachable anywhere in the
// graph. pixi-runtime / three-runtime are only used by lazy visualizers (hanabi/lumiere/diorama),
// so preloading them would download ~1.7 MB of WebGL/3D code on the home screen for nothing.
const lazyPreloadRe = /<link\s+rel=["']modulepreload["'][^>]*href=["']\/assets\/(?:pixi-runtime|three-runtime)\.js[^>]*>\s*/gi
const preloadsRemoved = (html.match(lazyPreloadRe) || []).length
html = html.replace(lazyPreloadRe, '')
if (preloadsRemoved) console.log('removed lazy runtime modulepreloads:', preloadsRemoved)
const importmapRe = /<script\s+type=["']importmap["'][^>]*>[\s\S]*?<\/script>/gi
const stripped = html.replace(importmapRe, '')
if (stripped === html) {
  console.warn('WARN: no importmap block found in index.html (already stripped?)')
} else {
  const removed = (html.length - stripped.length)
  html = stripped
  console.log('removed CDN importmap (' + removed + ' chars)')
}
// 3. Inject a boot diagnostic. The inline splash is removed by React on mount;
//    if a module is blocked / 404s / throws, the splash used to stay forever with
//    no visible reason. Capture resource + JS errors and, after 8s, replace the
//    splash with the concrete cause so a real-device run is self-diagnosing.
const BOOT_DIAGNOSTIC = `
<script>
(function () {
  var problems = [];
  function note(msg) {
    problems.push(msg);
    window.__foliaBootProblems = problems;
    console.error('[Folia boot]', msg);
  }
  window.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t !== window && (t.src || t.href)) {
      note('resource failed: ' + (t.src || t.href));
    } else {
      note('js error: ' + (e.message || '') + ' @ ' + (e.filename || '') + ':' + (e.lineno || 0));
    }
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    note('unhandled promise: ' + String(e.reason));
  });
  var tries = 0;
  var timer = setInterval(function () {
    tries++;
    if (!document.getElementById('app-splash')) { clearInterval(timer); return; }
    if (tries < 16) return;
    clearInterval(timer);
    var box = document.createElement('div');
    box.setAttribute('style', 'position:fixed;inset:0;z-index:2147483647;background:#09090b;color:#fff;font:12px/1.6 ui-monospace,monospace;padding:18px;overflow:auto;white-space:pre-wrap');
    var title = document.createElement('div');
    title.textContent = 'Folia boot diagnostic - React did not mount';
    box.appendChild(title);
    var pre = document.createElement('pre');
    pre.textContent = problems.length ? problems.join('\\n') : 'No JS/resource error captured. The main bundle may be empty or served with a wrong MIME type.';
    box.appendChild(pre);
    var loc = document.createElement('div');
    loc.textContent = 'URL: ' + location.href;
    box.appendChild(loc);
    document.body.appendChild(box);
  }, 500);
})();
</script>
`
if (html.includes('__foliaBootProblems')) {
  console.warn('WARN: boot diagnostic already present')
} else if (html.includes('</body>')) {
  html = html.replace('</body>', BOOT_DIAGNOSTIC + '\n  </body>')
  console.log('injected boot diagnostic into index.html')
} else {
  console.warn('WARN: no </body> anchor for boot diagnostic')
}
fs.writeFileSync(indexPath, html, 'utf8')

// 4. Prune every unreferenced hashed asset via a transitive reference closure.
// Scripting's remoteResource sync only ADDS/OVERWRITES files on the device, never deletes, so
// a content-hashed rebuild accumulates stale workers/images/chunks forever. The device has a
// runtime janitor button; this build-time pass guarantees the copy we publish to GitHub is
// clean to begin with, so fresh installs never start with garbage.
//
// Closure: seed from the always-served root files, extract hashed asset names from each reached
// text file (Vite emits both `/assets/name-HASH.ext` and bare `name-HASH.ext` forms), follow them
// until stable, then delete any hashed file under assets/ that was never reached.
const TEXT_EXT = /\.(js|css|html|json|svg|map)$/i;

function walkFiles(dir, base = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

const webFiles = walkFiles(webDir);
const allAssets = webFiles
  .filter(f => f.startsWith('assets/'))
  .map(f => path.basename(f));
const assetNames = new Set(allAssets);

const referenced = new Set();
const queue = ['index.html', 'runtime-config.js', 'folia-cover-sw.js', 'icon.svg'];
const visited = new Set();
while (queue.length) {
  const rel = queue.shift();
  if (visited.has(rel)) continue;
  visited.add(rel);
  const full = path.join(webDir, rel);
  if (!fs.existsSync(full) || !TEXT_EXT.test(rel)) continue;
  let text;
  try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
  // Match by known file name so every reference form counts: `/assets/name`, bare
  // `assets/name`, and relative `./name` (audio parsers use the last form), whether or
  // not the name still carries a content hash.
  const found = [];
  for (const name of assetNames) {
    if (text.includes(name)) found.push(name);
  }
  for (const name of found) {
    if (!assetNames.has(name)) continue;
    const key = `assets/${name}`;
    if (referenced.has(key)) continue;
    referenced.add(key);
    queue.push(key);
  }
}
for (const rel of webFiles) {
  if (!rel.startsWith('assets/')) continue;
  const name = path.basename(rel);
  if (referenced.has(`assets/${name}`)) continue;
  // Only delete content-hashed files; preserve any non-hashed asset deliberately placed there.
  if (!/-[A-Za-z0-9_-]{8,10}\.(?:js|css|png|jpe?g|webp|svg|gif|ico|woff2?|ttf|wasm|json)$/.test(name)) continue;
  fs.rmSync(path.join(webDir, rel));
  console.log('removed stale asset', rel);
}
console.log(`reference closure: ${allAssets.length} assets, ${referenced.size} reachable`);
for (const file of ['stage-client.html', 'mod-export.html', 'icon.svg.bak', 'manifest.webmanifest', 'registerSW.js', 'sw.js']) {
  const p = path.join(webDir, file)
  if (fs.existsSync(p)) {
    fs.rmSync(p)
    console.log('removed unused', file)
  }
}

// 5. Report size
let bytes = 0
let count = 0
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(p)
    else { bytes += fs.statSync(p).size; count++ }
  }
}
walk(webDir)
console.log(`ready: ${count} files, ${(bytes / 1024 / 1024).toFixed(1)} MB`)
