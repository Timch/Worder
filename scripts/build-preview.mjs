#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT_DIR, '.preview-cache');

// Modern browser User-Agent so Google Fonts returns compact woff2 files
const BROWSER_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const MIME_TYPES = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
};

function parseArgs(argv) {
    const options = {
        input: path.join(ROOT_DIR, 'index.html'),
        output: path.join(ROOT_DIR, 'preview.html'),
        useCache: true,
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--input' || arg === '-i') {
            options.input = path.resolve(argv[++i]);
        } else if (arg === '--out' || arg === '-o') {
            options.output = path.resolve(argv[++i]);
        } else if (arg === '--no-cache') {
            options.useCache = false;
        } else if (!arg.startsWith('-')) {
            options.output = path.resolve(arg);
        }
    }

    return options;
}

function isRemoteUrl(url) {
    return /^https?:\/\//i.test(url);
}

function getMimeType(filePathOrUrl, fallback = 'application/octet-stream') {
    const clean = filePathOrUrl.split('?')[0].split('#')[0];
    const ext = path.extname(clean).toLowerCase();
    return MIME_TYPES[ext] ?? fallback;
}

async function fetchCached(url, { asBuffer = false, useCache = true } = {}) {
    const hash = createHash('sha256').update(url).digest('hex');
    const cachePath = path.join(CACHE_DIR, hash);

    if (useCache) {
        try {
            const cached = await readFile(cachePath);
            return asBuffer ? cached : cached.toString('utf8');
        } catch {
            // Cache miss; fetch below
        }
    }

    const res = await fetch(url, { headers: { 'User-Agent': BROWSER_UA } });
    if (!res.ok) {
        throw new Error(`Failed to fetch ${url}: ${res.status} ${res.statusText}`);
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (useCache) {
        await mkdir(CACHE_DIR, { recursive: true });
        await writeFile(cachePath, buf);
    }

    return asBuffer ? buf : buf.toString('utf8');
}

async function toDataUri(ref, baseDir, useCache) {
    if (ref.startsWith('data:')) {
        return ref;
    }

    if (isRemoteUrl(ref)) {
        const buf = await fetchCached(ref, { asBuffer: true, useCache });
        return `data:${getMimeType(ref)};base64,${buf.toString('base64')}`;
    }

    const absPath = path.resolve(baseDir, ref);
    const buf = await readFile(absPath);
    return `data:${getMimeType(absPath)};base64,${buf.toString('base64')}`;
}

async function inlineCssUrls(css, baseUrlOrDir, { isRemote, useCache, latinOnly = false }) {
    let processed = css;

    // For Google Fonts CSS, keep only the /* latin */ blocks so the bundle stays lightweight
    if (latinOnly && /\/\*\s*latin\s*\*\//.test(processed)) {
        const blocks = processed.split(/(?=\/\* )/);
        const latinBlocks = blocks.filter((block) => /^\/\*\s*latin\s*\*\//.test(block));
        if (latinBlocks.length > 0) {
            processed = latinBlocks.join('\n');
        }
    }

    // Resolve nested @import url(...)
    const importRegex = /@import\s+url\(\s*(['"]?)([^)'"]+)\1\s*\)\s*;/g;
    const importMatches = [...processed.matchAll(importRegex)];
    for (const match of importMatches) {
        const [fullMatch, , rawUrl] = match;
        const resolvedUrl = isRemote
            ? new URL(rawUrl, baseUrlOrDir).href
            : isRemoteUrl(rawUrl)
                ? rawUrl
                : path.resolve(baseUrlOrDir, rawUrl);

        const remoteImport = isRemoteUrl(resolvedUrl);
        const importedCss = remoteImport
            ? await fetchCached(resolvedUrl, { useCache })
            : await readFile(resolvedUrl, 'utf8');

        const inlinedImport = await inlineCssUrls(
            importedCss,
            remoteImport ? resolvedUrl : path.dirname(resolvedUrl),
            {
                isRemote: remoteImport,
                useCache,
                latinOnly: resolvedUrl.includes('fonts.googleapis.com'),
            }
        );

        processed = processed.replace(fullMatch, () => `/* inlined ${rawUrl} */\n${inlinedImport}`);
    }

    // Inline url(...) asset references (fonts, images) that are not already data URIs
    const urlRegex = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/g;
    const urlMatches = [...processed.matchAll(urlRegex)];
    for (const match of urlMatches) {
        const [fullMatch, , rawUrl] = match;
        if (rawUrl.startsWith('data:') || rawUrl.startsWith('#')) {
            continue;
        }
        const target = isRemote
            ? new URL(rawUrl, baseUrlOrDir).href
            : isRemoteUrl(rawUrl)
                ? rawUrl
                : path.resolve(baseUrlOrDir, rawUrl);

        const dataUri = await toDataUri(target, isRemote ? ROOT_DIR : baseUrlOrDir, useCache);
        processed = processed.replace(fullMatch, () => `url("${dataUri}")`);
    }

    return processed;
}

async function bundleLocalJs(entryPath, seen = new Set()) {
    const absPath = path.resolve(entryPath);
    if (seen.has(absPath)) {
        return '';
    }
    seen.add(absPath);

    let code = await readFile(absPath, 'utf8');
    const dir = path.dirname(absPath);

    // Inline relative static imports if any are added in the future
    const importRegex = /^\s*import\s+[^;]+?\s+from\s+['"](\.[^'"]+)['"]\s*;?\s*$/gm;
    const imports = [...code.matchAll(importRegex)];
    let preamble = '';
    for (const match of imports) {
        const [fullMatch, relPath] = match;
        const depPath = path.resolve(dir, relPath);
        preamble += `${await bundleLocalJs(depPath, seen)}\n`;
        code = code.replace(fullMatch, () => '');
    }

    // Strip ES module export keywords so the inlined code runs in a classic <script> tag
    code = code
        .replace(/^\s*export\s+default\s+/gm, '')
        .replace(/^\s*export\s+(?=(async\s+)?(function|const|let|var|class)\b)/gm, '');

    return `${preamble}${code}`.trim();
}

async function buildPreview({ input, output, useCache }) {
    const baseDir = path.dirname(input);
    let html = await readFile(input, 'utf8');
    const summary = [];

    // 1. Resolve @import and url(...) inside existing <style> blocks
    const styleBlockRegex = /<style\b([^>]*)>([\s\S]*?)<\/style>/gi;
    for (const match of [...html.matchAll(styleBlockRegex)]) {
        const [fullMatch, attrs, cssContent] = match;
        if (!/@import\b|url\(/i.test(cssContent)) continue;

        const inlinedCss = await inlineCssUrls(cssContent, baseDir, {
            isRemote: false,
            useCache,
        });
        html = html.replace(fullMatch, () => `<style${attrs}>${inlinedCss}</style>`);
        summary.push('Inlined @import/url assets in <style>');
    }

    // 2. Inline <link rel="stylesheet" href="...">
    const stylesheetLinkRegex = /<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi;
    for (const match of [...html.matchAll(stylesheetLinkRegex)]) {
        const tag = match[0];
        const hrefMatch = tag.match(/\bhref=["']([^"']+)["']/i);
        if (!hrefMatch) continue;

        const href = hrefMatch[1];
        const remote = isRemoteUrl(href);
        const css = remote
            ? await fetchCached(href, { useCache })
            : await readFile(path.resolve(baseDir, href), 'utf8');

        const inlinedCss = await inlineCssUrls(
            css,
            remote ? href : path.dirname(path.resolve(baseDir, href)),
            {
                isRemote: remote,
                useCache,
                latinOnly: href.includes('fonts.googleapis.com'),
            }
        );

        html = html.replace(tag, () => `<style>/* inlined ${href} */\n${inlinedCss}\n</style>`);
        summary.push(`CSS: ${href}`);
    }

    // 3. Inline local icon <link> tags (e.g., apple-touch-icon, icon)
    const iconLinkRegex = /<link\b[^>]*rel=["'][^"']*icon[^"']*["'][^>]*>/gi;
    for (const match of [...html.matchAll(iconLinkRegex)]) {
        const tag = match[0];
        const hrefMatch = tag.match(/\bhref=["']([^"']+)["']/i);
        if (!hrefMatch || isRemoteUrl(hrefMatch[1]) || hrefMatch[1].startsWith('data:')) continue;

        const dataUri = await toDataUri(hrefMatch[1], baseDir, useCache);
        const updatedTag = tag.replace(hrefMatch[0], () => `href="${dataUri}"`);
        html = html.replace(tag, () => updatedTag);
        summary.push(`Icon: ${hrefMatch[1]}`);
    }

    // 4. Inline local <img src="..."> tags
    const imgRegex = /<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
    for (const match of [...html.matchAll(imgRegex)]) {
        const [tag, src] = match;
        if (isRemoteUrl(src) || src.startsWith('data:')) continue;

        const dataUri = await toDataUri(src, baseDir, useCache);
        html = html.replace(tag, () => tag.replace(src, () => dataUri));
        summary.push(`Image: ${src}`);
    }

    // 5. Inline <script ... src="..."> tags
    const scriptRegex = /<script\b([^>]*)\bsrc=["']([^"']+)["']([^>]*)><\/script>/gi;
    for (const match of [...html.matchAll(scriptRegex)]) {
        const [fullMatch, , src] = match;
        const js = isRemoteUrl(src)
            ? await fetchCached(src, { useCache })
            : await bundleLocalJs(path.resolve(baseDir, src));

        // Prevent accidental script tag termination inside string literals
        const safeJs = js.replace(/<\/script>/gi, '<\\/script>');
        html = html.replace(fullMatch, () => `<script>\n(() => {\n${safeJs}\n})();\n</script>`);
        summary.push(`JS: ${src}`);
    }

    // 6. Preserve page root styling inside sandboxed preview frames that inject body resets
    const sandboxResetGuard =
        '<style data-preview-guard>body { color: var(--pico-color, inherit); font-size: inherit; background-color: var(--pico-background-color, transparent); }</style>';
    html = html.replace(/<\/head>/i, () => `    ${sandboxResetGuard}\n</head>`);

    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, html, 'utf8');

    console.log(`Built self-contained preview: ${output} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
    for (const item of summary) {
        console.log(`  - ${item}`);
    }
}

buildPreview(parseArgs(process.argv.slice(2))).catch((err) => {
    console.error(err);
    process.exit(1);
});
