/* tools/case-sales-sync.js
 * 把「案例对象里写的 sales」同步进仓库根的 case-sales.json。
 *
 * 为什么要有它：
 *   后台（写作台案例管理）编辑案例时，销售数据是写在 js/data.js 的 case.sales 里的，
 *   而已上线的读取方（详情页 salesBar、列表卡在售微标）只认 case-sales.json 这一个源。
 *   两边各写一份，就会出现「后台明明填了，页面不显示」。这里在构建时补齐。
 *
 * 口径（老板 2026-12-03 定）：
 *   - 已经有记录的 slug → 一个字都不改（已有信息不更新）
 *   - 第一次出现 → 落一条，visible 没写就按显示，updated 没填就补当天日期
 *   - visible === false 的不落盘（本来就不打算显示，落了一条反而会被"已有不更新"锁死）
 *
 * 只增不改，所以反复构建是幂等的。
 */
'use strict';

const fs = require('fs');
const path = require('path');

function today() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function syncCaseSales(ROOT, projects) {
    const salesPath = path.join(ROOT, 'case-sales.json');
    let doc;
    try {
        doc = JSON.parse(fs.readFileSync(salesPath, 'utf8')) || {};
    } catch (e) {
        console.warn('[在售数据] case-sales.json 读取失败，跳过同步（' + e.message + '）');
        return [];
    }
    doc.cases = doc.cases || {};

    const added = [];
    (projects || []).forEach(p => {
        const s = p && p.sales;
        if (!p || !p.slug || !s) return;
        if (s.visible === false) return;
        if (doc.cases[p.slug]) return;
        const items = (Array.isArray(s.items) ? s.items : [])
            .filter(it => it && it.platform)
            .map(it => ({
                platform: String(it.platform),
                label: String(it.label || ''),
                value: String(it.value == null ? '' : it.value),
                unit: String(it.unit || ''),
                extra: String(it.extra || ''),
                url: String(it.url || '')
            }));
        if (!items.length) return;
        doc.cases[p.slug] = {
            visible: true,
            updated: String(s.updated || '').trim() || today(),
            items
        };
        added.push(p.slug);
    });

    if (!added.length) return added;

    try {
        fs.writeFileSync(salesPath, JSON.stringify(doc, null, 4) + '\n', 'utf8');
        console.log(`[在售数据] 从案例同步 ${added.length} 条进 case-sales.json：${added.join(', ')}`);
    } catch (e) {
        console.warn('[在售数据] 写 case-sales.json 失败（' + e.message + '）');
    }
    return added;
}

module.exports = { syncCaseSales };
