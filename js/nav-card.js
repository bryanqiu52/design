/* 案例详情页底部「上一个 / 返回案例 / 下一个」导航卡的吸附逻辑
 *
 * 行为：
 *   1. 默认 position:fixed 悬浮在视口底部，跟着页面滚动
 *   2. 锚点（.project-nav-anchor，即正文末尾）快要钻进悬浮卡所占的那条底部空间时，
 *      加 .fixed-at-anchor 切成 absolute 落回文档流，不再挡着页脚和「其他案例」
 *
 * 依赖 DOM：.project-nav-card 和 .project-nav-anchor 两个元素同时存在才生效
 *
 * ⚠️ 别再用 anchor.offsetTop：它相对 offsetParent，而这里的 offsetParent 是
 *    .project-content（页头上方还有 hero / 面包屑），算出来比文档绝对位置小一屏左右，
 *    结果卡片老早就吸附到正文末尾。一律用 getBoundingClientRect() + scrollY 取绝对值。
 * ⚠️ 吸附线也要按视口和卡高算，不能写死 800px：笔记本 812px 高和 1440px 高差别很大。
 */
(function () {
    function init() {
        var navCard = document.querySelector('.project-nav-card');
        var anchor = document.querySelector('.project-nav-anchor');
        if (!navCard || !anchor) return;

        /* 移动端不做浮窗，保持文档流展示，避免遮挡内容 */
        if (window.matchMedia && window.matchMedia('(max-width: 768px)').matches) return;

        /* 悬浮卡底部留的安全距：卡落回文档流前，先让出卡自身高度 + 这点空隙 */
        var GAP = 24;

        function update() {
            var scrollTop = window.pageYOffset || document.documentElement.scrollTop;
            var anchorTop = anchor.getBoundingClientRect().top + scrollTop;
            var cardH = navCard.offsetHeight || 0;
            var dockLine = anchorTop - (window.innerHeight - cardH - GAP);

            if (scrollTop >= dockLine) {
                navCard.classList.add('fixed-at-anchor');
            } else {
                navCard.classList.remove('fixed-at-anchor');
            }
        }

        window.addEventListener('scroll', update, { passive: true });
        window.addEventListener('resize', update, { passive: true });
        update();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
