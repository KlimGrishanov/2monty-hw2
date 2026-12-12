import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createHw2Server } from '../src/server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const deps = path.resolve(option('--deps') || root);
const requireDeps = createRequire(path.join(deps, 'package.json'));
const { chromium } = requireDeps('playwright-core');
const { marked } = await import(pathToFileURL(requireDeps.resolve('marked')).href);
const mermaidBundle = requireDeps.resolve('mermaid/dist/mermaid.min.js');
const out = path.join(root, 'exports');
await fs.mkdir(out, { recursive: true });

async function findBrowser() {
  if (option('--browser')) return option('--browser');
  const cache = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  const entries = (await fs.readdir(cache)).sort().reverse();
  for (const name of entries) {
    if (name.startsWith('chromium_headless_shell-')) {
      const c = path.join(cache, name, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
      try { await fs.access(c); return c; } catch {}
    }
    if (name.startsWith('chromium-')) {
      const c = path.join(cache, name, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
      try { await fs.access(c); return c; } catch {}
    }
  }
  throw new Error('Браузер Chromium не найден; передайте --browser /path/to/chrome');
}

const validation = { diagrams: [], screenshots: [], html: {}, localReferences: {} };
const browser = await chromium.launch({ executablePath: await findBrowser(), headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 });

// Start live HW2 server briefly to capture real UI screenshots
const { server, db } = createHw2Server();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const liveUrl = `http://127.0.0.1:${server.address().port}`;

try {
  // 1. Capture live UI screenshots
  await page.goto(liveUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('.case-item');
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(out, 'ui-workspace.png'), fullPage: false });
  validation.screenshots.push('exports/ui-workspace.png');

  // Switch to quantitative case and open Comparison tab
  const quantItem = page.locator('.case-item', { hasText: 'CASE-V11-QUANT-01' }).first();
  if (await quantItem.count()) {
    await quantItem.click();
    await page.waitForTimeout(300);
  }
  await page.screenshot({ path: path.join(out, 'ui-decision-card.png'), fullPage: false });
  validation.screenshots.push('exports/ui-decision-card.png');

  // 2. Render Mermaid architecture diagram
  await page.setViewportSize({ width: 1900, height: 1200 });
  await page.setContent('<html lang="ru"><head><meta charset="utf-8"></head><body style="margin:0;background:#0D100C"><div id="diagram"></div></body></html>');
  await page.addScriptTag({ path: mermaidBundle });
  await page.evaluate(() => {
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'loose',
      theme: 'base',
      maxTextSize: 150000,
      fontFamily: 'Inter, Arial, sans-serif',
      themeVariables: {
        darkMode: true,
        background: '#0D100C',
        fontFamily: 'Inter, Arial, sans-serif',
        fontSize: '14px',
        primaryColor: '#172014',
        primaryBorderColor: '#8FBE42',
        primaryTextColor: '#F3F6F0',
        lineColor: '#90A87E',
        secondaryColor: '#1B2218',
        tertiaryColor: '#222618',
        noteBkgColor: '#1F2616',
        noteTextColor: '#E9F2DE',
        clusterBkg: '#121710',
        clusterBorder: '#3D5031',
        edgeLabelBackground: '#121710',
        textColor: '#F3F6F0',
      },
      flowchart: { useMaxWidth: false, htmlLabels: true, nodeSpacing: 32, rankSpacing: 55, wrappingWidth: 260, curve: 'linear' },
    });
  });

  const mmdSource = await fs.readFile(path.join(root, '02-architecture.mmd'), 'utf8');
  const diagRes = await page.evaluate(async ({ source }) => {
    await window.mermaid.parse(source);
    const { svg } = await window.mermaid.render('diagram_arch_hw2', source);
    document.getElementById('diagram').innerHTML = svg;
    await document.fonts.ready;
    const el = document.querySelector('#diagram svg');
    const [, , w, h] = el.getAttribute('viewBox').split(/[ ,]+/).map(Number);
    return { svg, width: Math.ceil(w), height: Math.ceil(h), text: el.textContent };
  }, { source: mmdSource });

  await fs.writeFile(path.join(out, '02-architecture.svg'), diagRes.svg);
  await page.setContent(`<html lang="ru"><head><meta charset="utf-8"><style>@page{margin:0;background:#0D100C}body{margin:0;padding:20px;background:#0D100C;color:#F3F6F0;font:14px Inter,Arial,sans-serif}h1{font-size:20px;margin:0 0 18px;color:#C5F154}#diagram{width:${diagRes.width}px}svg{display:block;max-width:none!important;width:${diagRes.width}px!important;height:${diagRes.height}px!important;background:#0D100C}</style></head><body><h1>Архитектура ИИ-агента 2monty Decision Intelligence (ДЗ 2)</h1><div id="diagram">${diagRes.svg}</div></body></html>`);
  await page.locator('#diagram').screenshot({ path: path.join(out, '02-architecture.png') });
  await page.pdf({
    path: path.join(out, '02-architecture.pdf'),
    width: `${diagRes.width + 40}px`,
    height: `${diagRes.height + 90}px`,
    printBackground: true,
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
  });
  validation.diagrams.push({
    source: '02-architecture.mmd',
    parsed: true,
    width: diagRes.width,
    height: diagRes.height,
    containsCyrillic: /[А-Яа-я]/.test(diagRes.text),
  });

  // 3. Compile chapters into HW2-report.md, HW2-2monty.html, report-body.pdf
  const chapters = [
    { title: '1 Паспорт ИИ-агента', file: '01-agent-passport.md' },
    { title: '2 Архитектура и соответствие TO-BE', file: '02-architecture-and-pipeline.md', diagram: '02-architecture' },
    { title: '3 Взаимодействие с пользователем и сценарии', file: '03-ux-and-scenarios.md' },
    { title: '4 Тестирование и надёжность', file: '04-testing-and-reliability.md' },
    { title: '5 Покрытие критериев курса и источники', file: '05-criteria-and-sources.md' },
  ];

  const intro = '# HW2 — Реализация ИИ-агента Decision Intelligence для 2monty\n\n**Направление:** Аналитика. **База процесса:** целевая модель TO-BE из HW1 (`CASE-2MONTY-REAL`).\n\nРабота представляет собой полностью реализованный гибридный ИИ-агент на Node.js 24 и SQLite (`node:sqlite`) с веб-интерфейсом CEO, изолированным RAG, 9+ детерминированными инструментами, защитой от галлюцинаций и инъекций, 17 автотестами и экспортируемыми воркфлоу для `n8n`.\n';
  let markdown = intro;
  let html = `<header class="cover">${marked.parse(intro)}<nav>${chapters.map((c, i) => `<a href="#chapter-${i + 1}">${c.title}</a>`).join(' · ')}</nav></header>`;

  for (const [idx, ch] of chapters.entries()) {
    let body = await fs.readFile(path.join(root, ch.file), 'utf8');
    body = body.replace(/^# .+\n\n/, '').replace(/^(#{2,5}) /gm, '$1# ');
    const diagMd = ch.diagram ? `\n\n![Архитектура ИИ-агента](exports/${ch.diagram}.svg)\n\n[Исходник Mermaid](${ch.diagram}.mmd) · [Схема SVG](exports/${ch.diagram}.svg) · [Схема PDF](exports/${ch.diagram}.pdf).\n` : '';
    markdown += `\n\n## ${ch.title}\n\n${body}${diagMd}`;

    let chHtml = marked.parse(body);
    // Relative paths inside HTML (exports/HW2-2monty.html is one dir below hw2/)
    chHtml = chHtml
      .replace(/src="exports\/([^"]+)"/g, 'src="$1"')
      .replace(/href="(?!https?:|#|mailto:|exports\/)([^"]+)"/g, 'href="../$1"')
      .replace(/href="exports\/([^"]+)"/g, 'href="$1"');

    if (ch.diagram) {
      chHtml += `<figure class="diagram-preview"><a href="${ch.diagram}.svg">${diagRes.svg}</a><figcaption>Схема пайплайна. Полная векторная схема: <a href="${ch.diagram}.svg">SVG</a> и <a href="${ch.diagram}.pdf">PDF</a> (также в конце итогового отчёта).</figcaption></figure>`;
    }
    html += `<section class="chapter" id="chapter-${idx + 1}"><h2>${ch.title}</h2>${chHtml}</section>`;
  }

  const style = `
    @page{size:A4 landscape;margin:13mm 12mm 15mm;background:#090B08}
    *{box-sizing:border-box}html{color:#E8EEE4;background:#090B08}body{margin:0;font:14px/1.55 Inter,Arial,sans-serif;background:#090B08;color:#E8EEE4;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    main{max-width:1440px;margin:32px auto;background:#111510;border:1px solid #263022;border-radius:12px;padding:40px 48px;box-shadow:0 14px 40px rgba(0,0,0,0.45)}
    h1{font-size:30px;line-height:1.2;color:#FFFFFF}h2{font-size:23px;line-height:1.25;color:#FFFFFF;border-bottom:2px solid #C5F154;padding-bottom:8px}h3{font-size:17px;color:#C5F154}
    p{margin:10px 0}a{color:#C5F154;text-decoration:none}a:hover{text-decoration:underline}
    nav{font-size:13px;padding:12px 0}table{width:100%;border-collapse:collapse;margin:14px 0;font-size:12px;line-height:1.4}
    th,td{border:1px solid #263022;padding:6px 8px;text-align:left;vertical-align:top;overflow-wrap:anywhere}th{background:#182015;color:#C5F154}tr:nth-child(even)td{background:#141913}
    code{font:11px ui-monospace,monospace;background:#1C2319;color:#D6FA72;padding:1px 4px;border-radius:3px}
    img{max-width:100%;height:auto;border:1px solid #263022;border-radius:8px;margin:10px 0}
    .chapter{margin-top:44px}.diagram-preview{margin:20px 0;padding:12px;border:1px solid #263022;border-radius:8px;background:#0D100C}
    .diagram-preview svg{display:block;width:100%!important;max-width:100%!important;height:auto!important;max-height:620px;background:#0D100C}
    figcaption{font-size:11px;color:#9AA496;margin-top:8px}
    @media print{html,body{background:#090B08;color:#E8EEE4}body{font-size:9.5pt;line-height:1.4}main{max-width:none;margin:0;padding:0;border:none;border-radius:0;background:#090B08;box-shadow:none}.chapter{break-before:page;margin-top:0}h1,h2,h3{break-after:avoid}tr{break-inside:avoid}thead{display:table-header-group}a{color:#C5F154}img{max-height:145mm;break-inside:avoid}nav{display:none}}
  `;
  const docHtml = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>HW2 — Агент Decision Intelligence для 2monty</title><style>${style}</style></head><body><main>${html}</main></body></html>`;
  await fs.writeFile(path.join(root, 'HW2-report.md'), markdown);
  await fs.writeFile(path.join(out, 'HW2-2monty.html'), docHtml);

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(pathToFileURL(path.join(out, 'HW2-2monty.html')).href, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);

  const issues = await page.evaluate(() => ({
    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
    brokenImages: [...document.images].filter(img => !img.complete || img.naturalWidth === 0).length,
    svgCount: document.querySelectorAll('figure svg').length,
    chapterCount: document.querySelectorAll('.chapter').length,
    emptyCells: [...document.querySelectorAll('td')].filter(c => !c.textContent.trim()).length,
  }));
  validation.html = issues;
  if (issues.horizontalOverflow || issues.brokenImages || issues.svgCount !== 1 || issues.chapterCount !== 5 || issues.emptyCells) {
    throw new Error(`Проверка HTML HW2 не пройдена: ${JSON.stringify(issues)}`);
  }

  // Check local references stay inside hw2/
  const refs = await page.evaluate(() => [...new Set([...document.querySelectorAll('a[href]')].map(l => l.getAttribute('href')))]);
  const checkedFiles = [];
  for (const r of refs) {
    if (!r || r.startsWith('#')) continue;
    const resolved = new URL(r, pathToFileURL(path.join(out, 'HW2-2monty.html')));
    if (resolved.protocol !== 'file:') continue;
    const target = fileURLToPath(resolved);
    const rel = path.relative(root, target);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`Ссылка выходит за пределы комплекта HW2: ${r}`);
    }
    await fs.access(target);
    checkedFiles.push(rel);
  }
  validation.localReferences = { checked: true, outsideSubmission: [], files: checkedFiles };

  await page.pdf({
    path: path.join(out, 'report-body.pdf'),
    format: 'A4',
    landscape: true,
    printBackground: true,
    preferCSSPageSize: true,
    displayHeaderFooter: true,
    headerTemplate: '<span></span>',
    footerTemplate: '<div style="font:8px Arial;color:#9AA496;background:#090B08;width:100%;padding:2px 40px;display:flex;justify-content:space-between"><span>HW2 · 2monty · Decision Intelligence Agent</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>',
  });
  await fs.writeFile(path.join(out, 'validation.json'), JSON.stringify(validation, null, 2) + '\n');
  console.log('HW2 отчёт и скриншоты собраны успешно:', validation.html);
} finally {
  db.close();
  await new Promise(resolve => server.close(resolve));
  await browser.close();
}
