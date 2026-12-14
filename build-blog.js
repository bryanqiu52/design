/* build-blog.js
 * 博客静态页 + 索引生成器
 *
 * 运行：node build-blog.js（ESA Pages 每次 push 后自动执行；也可手动跑）
 *
 * 唯一真源：blog/posts/*.md（含 frontmatter）
 * 产物（全部自动生成，不要手改）：
 *   1. blog/<slug>.html      —— 每篇文章的真静态页（正文写死在 HTML 里，爬虫不跑 JS 也能读）
 *   2. blog/index.json       —— 文章索引（含完整元数据）
 *   3. blog/index-data.js    —— window.__blogIndex，给 blog.html 列表页与首页用
 *   4. sitemap.xml           —— 追加/刷新博客 URL
 *
 * 设计要点：
 *   - 静态页的正文在构建时就用 marked 渲染成 HTML 写死，SEO 最优
 *   - 元数据只此一处（frontmatter），不再硬编码进任何 HTML
 *   - 删文章后产生的孤儿静态页会被清理
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SITE_URL = 'https://www.xifofly.com';
const POSTS_DIR = path.join(ROOT, 'blog', 'posts');
const OUT_DIR = path.join(ROOT, 'blog');

/* ---------- 加载依赖：marked（复用 vendor 里的，保持前端一致） ---------- */
let marked = null;
try {
    marked = require(path.join(ROOT, 'vendor', 'marked', 'marked.min.js'));
} catch (e) {
    try {
        marked = require('marked');
    } catch (e2) {
        marked = null;
    }
}

/* ---------- 站点配置 ---------- */
function loadSiteConfig() {
    try {
        const src = fs.readFileSync(path.join(ROOT, 'js', 'config.js'), 'utf8');
        return new Function(src + '\nreturn siteConfig;')();
    } catch (e) {
        return {};
    }
}
const siteConfig = loadSiteConfig();

/* ---------- 工具函数 ---------- */
function esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
function escAttr(s) { return esc(s); }

/* ---------- 响应式图片（srcset）----------
 * 800px 变体由 xifofly-writer 的 temp/_a-srcset.js 批量生成，命名固定 xxx-800w.webp。
 * 读 WebP 头拿原图真实宽度，把「800w 变体 + 原图」一起写进 srcset：手机取小图，
 * 桌面 / 视网膜屏取原图。变体不存在或宽度读不出来就整条不写（宁缺勿错）。
 * 与 build-static.js 里的同名函数保持一致。 */
function webpWidth(abs) {
    let buf;
    try {
        const fd = fs.openSync(abs, 'r');
        buf = Buffer.alloc(40);
        fs.readSync(fd, buf, 0, 40, 0);
        fs.closeSync(fd);
    } catch (e) { return 0; }
    if (buf.slice(0, 4).toString() !== 'RIFF' || buf.slice(8, 12).toString() !== 'WEBP') return 0;
    const chunk = buf.slice(12, 16).toString();
    if (chunk === 'VP8X') return 1 + buf.readUIntLE(24, 3);
    if (chunk === 'VP8 ') return buf.readUInt16LE(26) & 0x3fff;
    if (chunk === 'VP8L') return 1 + ((buf[22] | (buf[23] << 8) | (buf[24] << 16)) & 0x3fff);
    return 0;
}
function srcsetOf(src, sizes) {
    const s = String(src || '');
    if (!/\.webp$/i.test(s)) return '';
    const abs = path.join(ROOT, s.replace(/^\/+/, ''));
    const small = abs.replace(/\.webp$/i, '-800w.webp');
    if (!fs.existsSync(small) || !fs.existsSync(abs)) return '';
    const w = webpWidth(abs);
    if (!w || w <= 800) return '';
    const relSmall = path.relative(ROOT, small).split(path.sep).join('/');
    return ` srcset="${esc(relSmall)} 800w, ${esc(s)} ${w}w" sizes="${esc(sizes || '(max-width: 900px) 100vw, 900px')}"`;
}

/* ---------- 正文图补 srcset（2026-12-14）----------
 * 正文图有三条渲染路径（marked 原生 img、预渲染的 img-row、fig+figcaption），
 * 都没有走 srcsetOf，导致 pN-800w.webp 全部成了没人引用的死文件
 * （素材中心会把它们显示成「未使用」，那是真的没引用，不是误报）。
 * 这里在正文 HTML 出来后统一补一遍：只处理 <img src="….webp"> 且没有 srcset 的，
 * 800w 变体不存在 / 宽度 ≤800（srcsetOf 自带兜底）就原样不动。
 * 封面与侧栏封面在模板里已经带 srcset，不会重复命中。 */
function addSrcsetToImgs(html) {
    return String(html || '').replace(/<img\s+([^>]*?)>/g, (tag, attrs) => {
        if (/srcset=/i.test(tag)) return tag;
        const m = /src="([^"]+\.webp)"/i.exec(tag);
        if (!m) return tag;
        const add = srcsetOf(m[1], '(max-width: 900px) 100vw, 900px');
        if (!add) return tag;
        return '<img ' + attrs + add + '>';
    });
}

/* 极简 frontmatter 解析：--- 包裹的 key: value（值可带引号） */
function parseFrontmatter(raw) {
    const m = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/);
    const meta = {};
    let body = raw;
    if (m) {
        body = raw.slice(m[0].length);
        m[1].split(/\r?\n/).forEach(line => {
            const mm = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
            if (!mm) return;
            let v = mm[2].trim();
            // 与写作工具的 yamlVal 对齐：写入时 \ → \\ 、" → \"，读回来要反转，
            // 否则标题里的引号会带着斜杠上线上页
            let dq = false;
            if (v.startsWith('"') && v.endsWith('"')) { v = v.slice(1, -1); dq = true; }
            else if (v.startsWith("'") && v.endsWith("'")) { v = v.slice(1, -1); }
            if (dq) v = v.replace(/\\(["\\])/g, '$1');
            if (v.startsWith('[') && v.endsWith(']')) {
                try { v = JSON.parse(v.replace(/'/g, '"')); } catch (e) { /* 保留原串 */ }
            }
            meta[mm[1]] = v;
        });
    }
    return { meta, body: body.trim() };
}

/* ---------- 正文并排图（<!--imgrow:N-->）----------
 * 写作台出稿时在并排组前落一行 <!--imgrow:2--> 或 <!--imgrow:3-->，紧跟 N 个 ![]()
 * 就渲染成一行 N 栏；没有这个标记的图仍是一张一行通栏。
 *
 * 必须在 marked 之前转成 HTML：figure 属 CommonMark 的 block tag，独占一行 + 前后留空行
 * 时 marked 会原样透传，块内不再做 markdown 解析 —— 所以 src / alt 得在这里自己转义。
 * 组内不足 2 张 → 退化单图、标记丢弃（绝不报错，写歪了只是不并排）。
 * ⚠️ public/v2/js/preview.js 里有同名同算法的副本，改这里要点名同步那边。 */
const IMGROW_RE = /^<!--\s*imgrow\s*:\s*([23])\s*-->\s*$/i;
const IMGROW_IMG_RE = /^!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)\s*$/;

function preRenderImgRows(md) {
    const lines = String(md || '').split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const rowM = IMGROW_RE.exec(lines[i].trim());
        if (!rowM) { out.push(lines[i]); continue; }
        const want = parseInt(rowM[1], 10);
        const picked = [];
        let j = i + 1, blanks = 0;
        while (j < lines.length && picked.length < want) {
            const t = lines[j].trim();
            if (!t) { if (++blanks > 2) break; j++; continue; }   /* 组内最多容忍 2 个空行 */
            const im = IMGROW_IMG_RE.exec(t);
            if (!im) break;                                        /* 正文 / 标题 / 另一个标记 → 组到此为止 */
            picked.push({ alt: im[1] || '', src: im[2], raw: t });
            blanks = 0;
            j++;
        }
        if (picked.length < 2) {
            picked.forEach(p => { out.push(p.raw); out.push(''); });
            i = j - 1;
            continue;
        }
        out.push('', '<figure class="img-row n' + picked.length + '">');
        picked.forEach(p => out.push('  <img src="' + esc(p.src) + '" alt="' + esc(p.alt) + '" loading="lazy">'));
        out.push('</figure>', '');
        i = j - 1;
    }
    return out.join('\n');
}

/* ---------- 图注（<!--cap: ...-->，2026-11-27）----------
 * 写作台出稿时在图片的下一行落 <!--cap: 图源：…-->，渲染成 figure.fig + figcaption 小字。
 * 公众号侧同名标记走 wechat.js 的小字图注 —— 同一份 md，两边都能吃。
 * 与 imgrow 同理必须在 marked 之前转 HTML：figure 属 block tag，块内不再做 markdown 解析，
 * 所以正文与属性都得在这里自己转义。图与标记之间最多容忍 2 个空行。
 * ⚠️ public/v2/js/preview.js 里有同名同算法的副本，改这里要点名同步那边。 */
const CAP_RE = /^<!--\s*cap\s*:\s*([\s\S]*?)-->\s*$/i;

function preRenderFigcaptions(md) {
    const lines = String(md || '').split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const im = IMGROW_IMG_RE.exec(lines[i].trim());
        if (!im) { out.push(lines[i]); continue; }
        let j = i + 1, blanks = 0;
        while (j < lines.length && !lines[j].trim()) {
            if (++blanks > 2) break;
            j++;
        }
        const cm = (j < lines.length) ? CAP_RE.exec(lines[j].trim()) : null;
        if (!cm) { out.push(lines[i]); continue; }              /* 没有图注标记 = 仍是通栏图 */
        out.push('', '<figure class="fig">');
        out.push('  <img src="' + esc(im[2]) + '" alt="' + esc(im[1] || '') + '" loading="lazy">');
        out.push('  <figcaption>' + esc(String(cm[1]).trim()) + '</figcaption>');
        out.push('</figure>', '');
        i = j;
    }
    return out.join('\n');
}

/* Markdown -> HTML（返回 { html, headings }） */
function renderMarkdown(body) {
    let html;
    const src = preRenderFigcaptions(preRenderImgRows(body));
    if (marked && typeof marked.parse === 'function') {
        try {
            if (marked.setOptions) marked.setOptions({ breaks: true, gfm: true, headerIds: false, mangle: false });
            html = marked.parse(src);
        } catch (e) { html = null; }
    }
    if (html == null) html = '<pre>' + esc(src) + '</pre>';
    return addSrcsetToImgs(processBlkMarkers(normalizeTaskList(html)));
}

/* 给任务列表项加 task-list-item 类（marked 只输出 <li><input ...>），
 * 便于 CSS 精准控制勾选框样式 */
function normalizeTaskList(html) {
    return html.replace(/<li>(\s*<input[^>]*type="checkbox"[^>]*>)/gi, '<li class="task-list-item">$1');
}

/* ---------- 区块标记（母稿放开结构 2026-11-10 D 官网认 blk）----------
 * 母稿作者在 Markdown 里写 <!--blk:类型--> 独占一行（紧挨着 ## 小标题上一行），
 * marked 会把它原样保留成 HTML 注释。
 * 这里把「标记 + 它后面直到下一个标记/文章结尾的所有兄弟块元素」包进
 * <div class="blk blk-类型">，让 CSS 能给不同区块上不同版式。
 *
 * 支持的类型（母稿提示词里定义的结构语义）：
 *   quote（引语/金句）、data（数字/表格）、list（并列经验）、
 *   compare（两方对照）、conclusion（收尾判断）、question（待解问题）
 * 未知类型 → 退化成 class="blk"，不报错。 */
function processBlkMarkers(html) {
    const BLK_RE = /\s*<!--\s*blk\s*:\s*([a-zA-Z]+)\s*-->\s*\n?/g;

    // 先把所有 <!--blk:类型--> 注释位置和类型记下来
    const markers = [];
    let m;
    while ((m = BLK_RE.exec(html)) !== null) {
        markers.push({ type: (m[1] || '').toLowerCase(), index: m.index, len: m[0].length });
    }
    if (markers.length === 0) return html;

    // 每个标记 → 找它"后面那个兄弟块元素"的起始位置
    // 然后收集从那个块开始到下一个标记之前的所有兄弟块，包进 <div class="blk blk-类型">
    //
    // 块元素：h2/h3/h4/p/ul/ol/blockquote/pre/table
    const BLOCK_TAG = /<(h[2-4]|p|ul|ol|blockquote|pre|table)(\s|>)/i;
    const blockCloseOf = tag => '</' + tag.toLowerCase() + '>';

    let out = html;
    // 倒序处理（后面的标记先包，不会影响前面的 index）
    for (let i = markers.length - 1; i >= 0; i--) {
        const mk = markers[i];
        const openTag = '<div class="blk' + (mk.type ? ' blk-' + mk.type : '') + '">';
        const closeTag = '</div>';

        // 找到这个标记后面的第一个块元素
        const searchFrom = mk.index + mk.len;
        const tagMatch = out.slice(searchFrom).match(BLOCK_TAG);
        if (!tagMatch) {
            // 标记后面没块了 → 只删注释，不包
            out = out.slice(0, mk.index) + out.slice(searchFrom);
            continue;
        }
        const blockStart = searchFrom + tagMatch.index;
        const tagName = tagMatch[1].toLowerCase();

        // 找到"到下一个标记之前"所有兄弟块的总范围
        // 下一个标记的起始位置（或文章结尾）
        const nextMk = markers[i + 1];
        const rangeEnd = nextMk ? nextMk.index : out.length;

        // 从 blockStart 往后找，直到在 rangeEnd 之前遇到一个块的闭合标签
        // 这里简化处理：直接把 blockStart 到 rangeEnd 之间的内容包起来
        // （因为母稿结构是 <!--blk:--> + 块标题 + 内容，整块到下一个 blk 之前都是这个类型）
        const content = out.slice(blockStart, rangeEnd);

        // 删掉注释本身（它在 mk.index 到 mk.index + mk.len）
        // 包之前先把本标记的注释从原文里去掉
        const beforeComment = out.slice(0, mk.index);
        const afterComment = out.slice(searchFrom);  // 已经跳过注释
        // 现在在 afterComment 里，blockStart 变成 blockStart - searchFrom
        const relStart = blockStart - mk.len - mk.index + 0; // 重新算... 算了直接替换
        // 更简单：把 out 里 [mk.index, rangeEnd) 这段换成 openTag + 内容 + closeTag
        const cleaned = out.slice(0, mk.index) + openTag + out.slice(blockStart, rangeEnd) + closeTag + out.slice(rangeEnd);
        out = cleaned;
    }
    return out;
}

/* 给 h2/h3 加锚点 id，并提取目录 */
function buildTocAndIds(html) {
    const items = [];
    let idx = 0;
    const out = html.replace(/<h([23])>([\s\S]*?)<\/h\1>/g, (all, level, inner) => {
        const text = inner.replace(/<[^>]+>/g, '').trim();
        const id = 'blog-sec-' + idx++;
        items.push({ id, tag: 'h' + level, text });
        return `<h${level} id="${id}">${inner}</h${level}>`;
    });
    return { html: out, items };
}

/* 首个非空段加 lead 样式（与旧详情页一致） */
function markLead(html) {
    return html.replace(/<p>(\s*[^<\s][\s\S]*?)<\/p>/, (all, inner) => {
        return `<p class="blog-lead">${inner}</p>`;
    });
}

function estimateReadMinutes(html) {
    const text = html.replace(/<[^>]+>/g, '').replace(/\s+/g, '');
    return Math.max(1, Math.round(text.length / 300));
}

/* 正文字数（不含标记、不含空白）：给搜索引擎做"篇幅/深度"信号 */
function countWords(html) {
    return html.replace(/<[^>]+>/g, '').replace(/\s+/g, '').length;
}

/* 取 .md 文件的最后修改日期（YYYY-MM-DD）。
 * 用途：JSON-LD 的 dateModified —— 只改错别字重发时，靠它告诉搜索引擎"这篇更新过"。 */
function fileModifiedDate(filePath) {
    try {
        const t = fs.statSync(filePath).mtime;
        const p = n => String(n).padStart(2, '0');
        return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
    } catch (e) { return ''; }
}

function fmtDateCN(d) {
    if (!d) return '';
    const parts = String(d).split('-');
    if (parts.length === 3) return `${parts[0]} - ${parts[1]} ${parts[2]}`;
    return d;
}

/* ---------- 扫描文章 ---------- */
if (!fs.existsSync(POSTS_DIR)) {
    console.error('找不到 blog/posts/ 目录，退出');
    process.exit(1);
}

const files = fs.readdirSync(POSTS_DIR).filter(f => f.endsWith('.md'));
const posts = [];

files.forEach(fileName => {
    const raw = fs.readFileSync(path.join(POSTS_DIR, fileName), 'utf8');
    const { meta, body } = parseFrontmatter(raw);
    const slug = meta.slug || fileName.replace(/\.md$/, '');
    const rendered = renderMarkdown(body);
    const tocRes = buildTocAndIds(rendered);
    const finalHtml = markLead(tocRes.html);
    posts.push({
        slug,
        fileName,
        title: meta.title || slug,
        date: meta.date || '',
        category: meta.category || '设计',
        author: meta.author || (siteConfig.company || '溪风设计'),
        cover: meta.cover || '',
        coverAlt: meta.coverAlt || '',
        excerpt: meta.excerpt || '',
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        bodyHtml: finalHtml,
        toc: tocRes.items,
        readMinutes: estimateReadMinutes(rendered),
        wordCount: countWords(finalHtml),
        modified: fileModifiedDate(path.join(POSTS_DIR, fileName))
    });
});

/* 按日期降序 */
posts.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));

/* ---------- 页面模板：文章静态页 ---------- */
function postPage(p, prev, next, related) {
    /* 干净 URL：站点在 ESA 上会把 .html 去掉（307 跳转），对外地址一律不带 .html；
       磁盘文件名仍是 <slug>.html 不变 */
    const url = `${SITE_URL}/blog/${p.slug}`;
    const title = `${p.title} - 溪风设计 XIFOFLY`;
    const desc = p.excerpt || `${p.title}｜溪风设计（XIFOFLY）设计干货分享。`;

    const tocHtml = p.toc.length ? `
                <nav class="sidebar-section toc" id="blogToc">
                    <h3><i class="fas fa-list-ul"></i> 文章目录</h3>
                    <ul>
                        <li class="toc-top"><a href="#blog-start">开篇</a></li>
                        ${p.toc.map(it => `<li class="toc-${it.tag}"><a href="#${it.id}">${esc(it.text)}</a></li>`).join('\n                        ')}
                    </ul>
                </nav>` : '';

    const relatedHtml = related.map(r => `
                        <a href="blog/${esc(r.slug)}" class="sidebar-post-item related-post">
                            <div class="sidebar-post-image">
                                <img src="${esc(r.cover)}"${srcsetOf(r.cover, '(max-width: 900px) 30vw, 280px')} alt="${esc(r.coverAlt || r.title)}" loading="lazy">
                            </div>
                            <div class="sidebar-post-info">
                                <span class="sidebar-post-category">${esc(r.category)}</span>
                                <h4>${esc(r.title)}</h4>
                            </div>
                        </a>`).join('\n');

    const ld = {
        '@context': 'https://schema.org',
        '@type': 'BlogPosting',
        'headline': p.title,
        'description': desc,
        'datePublished': p.date || undefined,
        'dateModified': p.modified || p.date || undefined,
        'articleSection': p.category || undefined,
        'keywords': [p.category].concat(p.tags || []).filter(Boolean).join(',') || undefined,
        'wordCount': p.wordCount || undefined,
        'inLanguage': 'zh-CN',
        'author': { '@type': 'Person', 'name': p.author },
        'publisher': {
            '@type': 'Organization',
            'name': siteConfig.company || '溪风设计',
            'url': SITE_URL
        },
        'mainEntityOfPage': { '@type': 'WebPage', '@id': url },
        'image': p.cover ? [`${SITE_URL}/${p.cover}`] : undefined
    };
    const jsonLd = '<script type="application/ld+json">' + JSON.stringify(ld).replace(/</g, '\\u003c') + '</script>';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta content="width=device-width, initial-scale=1.0" name="viewport"/>
<base href="../"/>
<title>${esc(title)}</title>
<meta name="description" content="${escAttr(desc)}"/>
<meta name="keywords" content="${escAttr([p.title, p.category].concat(p.tags || []).concat(['溪风设计', 'XIFOFLY']).join(','))}"/>
<meta property="og:title" content="${escAttr(p.title)}"/>
<meta property="og:description" content="${escAttr(desc)}"/>
<meta property="og:type" content="article"/>
<meta property="og:url" content="${escAttr(url)}"/>
${p.cover ? `<meta property="og:image" content="${escAttr(SITE_URL + '/' + p.cover)}"/>` : ''}
${p.cover ? `<meta property="og:image:alt" content="${escAttr(p.coverAlt || p.title)}"/>` : ''}
<meta property="og:site_name" content="溪风设计 XIFOFLY"/>
<meta property="og:locale" content="zh_CN"/>
<meta name="twitter:card" content="summary_large_image"/>
<link rel="canonical" href="${escAttr(url)}"/>
${jsonLd}
<link href="vendor/fontawesome/css/all.min.css" rel="stylesheet"/>
<link href="styles.css" rel="stylesheet"/>
<link rel="icon" id="site-favicon"/>
</head>
<body>
<canvas id="spark-canvas"></canvas>
<script src="js/spark.js"></script>

<div id="site-nav"></div>

<article class="blog-detail" id="blogDetail">
    <header class="blog-detail-header"${p.cover ? '' : ' id="blog-start"'}>
        <div class="container">
            <nav class="breadcrumb" aria-label="面包屑导航">
                <a href="./">首页</a>
                <span class="breadcrumb-sep">›</span>
                <a href="blog">博客</a>
                <span class="breadcrumb-sep">›</span>
                <span class="breadcrumb-current">${esc(p.title)}</span>
            </nav>
            <span class="blog-detail-category">${esc(p.category)}</span>
            <h1>${esc(p.title)}</h1>
            <div class="blog-detail-meta">
                <span class="blog-detail-author">
                    <span class="author-avatar">${esc((p.author || '设').charAt(0))}</span>
                    ${esc(p.author)}
                </span>
                <span class="meta-dot">·</span>
                <span class="blog-detail-date"><i class="far fa-calendar-alt"></i> ${esc(fmtDateCN(p.date))}</span>
                <span class="meta-dot">·</span>
                <span class="blog-detail-readtime"><i class="far fa-clock"></i> ${p.readMinutes} 分钟阅读</span>
            </div>
            ${(p.tags && p.tags.length) ? `<div class="blog-detail-tags">
                ${p.tags.map(t => `<span class="blog-tag">${esc(t)}</span>`).join('\n                ')}
            </div>` : ''}
        </div>
    </header>

    ${p.cover ? `<div class="blog-detail-image" id="blog-start">
        <img src="${esc(p.cover)}"${srcsetOf(p.cover, '(max-width: 900px) 100vw, 900px')} alt="${esc(p.coverAlt || p.title)}"
             onerror="this.style.display='none'; let p=this.closest('.blog-detail-image'); if(p) p.classList.add('img-placeholder');">
    </div>` : ''}

    <div class="container article-container">
        <div class="blog-detail-wrapper">
            <section class="blog-detail-content">
${p.bodyHtml}
            </section>

            <aside class="blog-sidebar">
${tocHtml}
            </aside>
        </div>
    </div>

    <section class="blog-detail-end">
        <div class="container">
            <nav class="blog-pager" aria-label="上一篇 / 下一篇">
                ${prev ? `<a class="blog-pager-link prev" href="blog/${esc(prev.slug)}">
                    <span class="pager-label"><i class="fas fa-arrow-left"></i> 上一篇</span>
                    <span class="pager-title">${esc(prev.title)}</span>
                </a>` : '<span class="blog-pager-link placeholder"></span>'}
                ${next ? `<a class="blog-pager-link next" href="blog/${esc(next.slug)}">
                    <span class="pager-label">下一篇 <i class="fas fa-arrow-right"></i></span>
                    <span class="pager-title">${esc(next.title)}</span>
                </a>` : '<span class="blog-pager-link placeholder"></span>'}
            </nav>
            ${relatedHtml ? `<div class="related-posts">
                <h3 class="related-posts-title"><i class="fas fa-file-alt"></i> 相关文章</h3>
                <div class="related-posts-grid">
${relatedHtml}
                </div>
            </div>` : ''}
            <div class="blog-end-back">
                <a href="blog" class="btn btn-outline">
                    <i class="fas fa-arrow-left"></i> 返回博客列表
                </a>
            </div>
        </div>
    </section>
</article>

<div id="site-footer"></div>

<script src="js/config.js"></script>
<script src="js/site-ui.js"></script>
<script src="js/seo.js"></script>
<script src="js/spark.js"></script>
<script>
/* 目录点击平滑滚动 + 滚动高亮（静态页内联，无需额外文件） */
(function () {
    var toc = document.getElementById('blogToc');
    if (!toc) return;
    var links = toc.querySelectorAll('a');
    links.forEach(function (a) {
        a.addEventListener('click', function (e) {
            e.preventDefault();
            var id = a.getAttribute('href').slice(1);
            var el = document.getElementById(id);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    });
    var headings = Array.prototype.slice.call(document.querySelectorAll('.blog-detail-content h2, .blog-detail-content h3'));
    /* 顶部那条「开篇」：还没滚到第一个小标题时点亮它 */
    var startLink = toc.querySelector('a[href="#blog-start"]');
    var firstH = headings[0] || null;
    function syncTop() {
        if (!startLink) return;
        var t = firstH ? firstH.getBoundingClientRect().top : 1e9;
        if (t > 120) {
            links.forEach(function (a) { a.classList.remove('active'); });
            startLink.classList.add('active');
        }
    }
    window.addEventListener('scroll', syncTop, { passive: true });
    syncTop();
    if (!headings.length || !('IntersectionObserver' in window)) return;
    var obs = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
            if (!en.isIntersecting) return;
            links.forEach(function (a) { a.classList.remove('active'); });
            var active = toc.querySelector('a[href="#' + en.target.id + '"]');
            if (active) active.classList.add('active');
        });
    }, { rootMargin: '-80px 0px -70% 0px' });
    headings.forEach(function (h) { obs.observe(h); });
})();
</script>
</body>
</html>
`;
}

/* 相关文章：同分类优先，取 3 篇 */
function relatedOf(p, all) {
    const same = all.filter(x => x.slug !== p.slug && x.category === p.category);
    const other = all.filter(x => x.slug !== p.slug && x.category !== p.category);
    return same.concat(other).slice(0, 3);
}

/* ---------- 生成静态页 ---------- */
posts.forEach((p, i) => {
    const prev = i < posts.length - 1 ? posts[i + 1] : null;
    const next = i > 0 ? posts[i - 1] : null;
    fs.writeFileSync(
        path.join(OUT_DIR, p.slug + '.html'),
        postPage(p, prev, next, relatedOf(p, posts)),
        'utf8'
    );
});

/* ---------- 生成索引 ---------- */
const indexArr = posts.map(p => ({
    slug: p.slug,
    fileName: p.fileName,
    title: p.title,
    date: p.date,
    category: p.category,
    author: p.author,
    cover: p.cover,
    coverAlt: p.coverAlt,
    excerpt: p.excerpt,
    tags: p.tags
}));

fs.writeFileSync(
    path.join(OUT_DIR, 'index.json'),
    JSON.stringify(indexArr, null, 4),
    'utf8'
);

fs.writeFileSync(
    path.join(OUT_DIR, 'index-data.js'),
    '// 自动生成，请勿手动编辑。单一数据源=blog/posts/*.md\n' +
    'window.__blogIndex = ' + JSON.stringify(indexArr, null, 4) + ';\n',
    'utf8'
);

/* posts-data.js 已废弃：旧详情页 blog-detail.html 已删除，文章全文只由静态页承载 */

/* ---------- 更新 sitemap：刷新博客 URL ---------- */
const sitemapPath = path.join(ROOT, 'sitemap.xml');
if (fs.existsSync(sitemapPath)) {
    let xml = fs.readFileSync(sitemapPath, 'utf8');
    const today = new Date().toISOString().slice(0, 10);
    /* 先移除旧的博客详情条目（/blog/<slug>）。注意匹配必须是 /blog/ 带斜杠，
       否则会把博客列表页 /blog 本身也一并删掉（历史 bug）。 */
    xml = xml.replace(/\s*<url>\s*<loc>[^<]*\/blog\/[^<]*<\/loc>[\s\S]*?<\/url>/g, '');
    /* lastmod 用文章自己的发布日期（frontmatter 的 date），不用 .md 的磁盘修改时间。
       文件 mtime 不可靠：批量复制、改目录结构、换机器都会把它刷成同一天，
       于是 2024 年的老文章全被标成"最近更新"，蜘蛛白跑一趟，久了就不信这个字段。
       注意 JSON-LD 里的 dateModified 仍用 mtime —— 那个字段本来就是"内容改过"的信号。 */
    const blogUrls = posts.map(p => `    <url>
        <loc>${SITE_URL}/blog/${p.slug}</loc>
        <lastmod>${p.date || today}</lastmod>
        <changefreq>monthly</changefreq>
        <priority>0.6</priority>
    </url>`).join('\n');
    xml = xml.replace('</urlset>', blogUrls + '\n</urlset>');
    fs.writeFileSync(sitemapPath, xml, 'utf8');
    console.log(`sitemap.xml：博客 URL ${posts.length} 条已刷新`);
} else {
    console.warn('未找到 sitemap.xml，跳过');
}

/* ---------- 清理孤儿静态页 ---------- */
const validPages = new Set(posts.map(p => p.slug + '.html'));
if (validPages.size > 0) {
    const orphans = fs.readdirSync(OUT_DIR).filter(f =>
        f.endsWith('.html') && !validPages.has(f)
    );
    orphans.forEach(f => fs.unlinkSync(path.join(OUT_DIR, f)));
    if (orphans.length) console.log(`清理孤儿静态页：${orphans.join('、')}`);
}

console.log(`博客静态页：${posts.length} 篇 → blog/`);
posts.forEach(p => console.log(`  · blog/${p.slug}.html  《${p.title}》`));
console.log('索引：index.json / index-data.js 已更新');

/* ---------- 列表页静态化 ----------
   博客索引刚更新，首页博客区与 blog 列表页要跟着重写（幂等，build-static.js 末尾也调一次）。 */
require('./build-lists').buildLists();
