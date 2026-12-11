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
 *  4. Patches absolute asset paths ("/assets/...") to be served by the local
 *     HttpServer mounted at "/"; no rewrite needed there, but we assert them.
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

// 2. Strip the CDN importmap from index.html
const indexPath = path.join(webDir, 'index.html')
let html = fs.readFileSync(indexPath, 'utf8')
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
  fs.writeFileSync(indexPath, html, 'utf8')
  console.log('injected boot diagnostic into index.html')
} else {
  console.warn('WARN: no </body> anchor for boot diagnostic')
}

// 4. Drop unused HTML entry points. index.html is the only one the WebView loads.
// The target is rebuilt fresh from dist/, but a rename/copy of an older script folder can
// leave stale hashed bundles behind. Only keep the hashes index.html actually references.
const referencedAssets = new Set(
  [...html.matchAll(/\/assets\/([\w.-]+)/g)].map(m => m[1]),
);
const assetsDir = path.join(webDir, 'assets');
if (fs.existsSync(assetsDir)) {
  for (const entry of fs.readdirSync(assetsDir)) {
    if (/^main-/.test(entry) && !referencedAssets.has(entry)) {
      fs.rmSync(path.join(assetsDir, entry));
      console.log('removed stale bundle', entry);
    }
  }
}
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
