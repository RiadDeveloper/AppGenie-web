/*
 * AppGenie phone panels.
 *
 * On phone-sized screens the Designer's side panels collapse
 * inline, Kodular-style (see appgenie-responsive.css): Palette on
 * the left, Components / Properties on the right, each
 * with a narrow arrow strip on its edge, in the row itself. This
 * script inserts those arrow strips next to their panels inside
 * .ode-WorkColumns and toggles the body classes the CSS keys off.
 * Tapping an arrow collapses its panel and the Viewer takes the
 * space; tapping again brings the panel back. Panels are fully
 * independent: opening one never closes another. No overlay, no
 * backdrop.
 *
 * Desktop widths never see the strips (CSS hides them) and no body
 * class is left behind there.
 */
(function () {
  'use strict';

  var PANELS = [
    { id: 'palette', label: 'Palette', selector: '.palette-box-wrapper',
      after: true, openArrow: '›', closeArrow: '‹' },
    { id: 'components', label: 'All Components', selector: '.ode-StructureAndAssets',
      after: false, openArrow: '‹', closeArrow: '›' },
    { id: 'properties', label: 'Properties', selector: '.properties-box-wrapper',
      after: false, openArrow: '‹', closeArrow: '›' }
    // No AI Agent panel: AI is not wired up yet, so the panel and
    // its arrow tab stay hidden (see appgenie-responsive.css).
  ];

  // Same query as appgenie-responsive.css. Width alone misses phones
  // in desktop-site mode (they report a ~980px viewport), so coarse
  // touch pointers count as phone layout up to 1400px too.
  function isPhone() {
    return window.matchMedia(
      '(max-width: 1100px), (pointer: coarse) and (max-width: 1400px)'
    ).matches;
  }

  function closeAll(except) {
    PANELS.forEach(function (p) {
      if (p.id !== except) {
        document.body.classList.remove('ag-' + p.id + '-open');
      }
    });
    syncArrows();
  }

  // A freshly opened project starts with every panel open. The
  // user collapses what they do not need; nothing starts hidden.
  function openAll() {
    PANELS.forEach(function (p) {
      document.body.classList.add('ag-' + p.id + '-open');
    });
    syncArrows();
  }

  // Each panel toggles on its own. Opening one must never close
  // another; the user decides which panels stay open.
  function toggle(id) {
    document.body.classList.toggle('ag-' + id + '-open');
    syncArrows();
  }

  function syncArrows() {
    PANELS.forEach(function (p) {
      var arrow = document.querySelector(
        '.ag-panel-arrow[data-panel="' + p.id + '"]');
      if (!arrow) return;
      var open = document.body.classList.contains('ag-' + p.id + '-open');
      arrow.classList.toggle('ag-open', open);
      var handle = arrow.querySelector('.ag-arrow-handle');
      if (handle) handle.textContent = open ? p.closeArrow : p.openArrow;
      arrow.setAttribute('aria-expanded', open ? 'true' : 'false');
      arrow.title = p.label;
    });
  }

  // Put each arrow strip in the row, tight against its panel edge:
  // after the Palette (its right edge), before each right panel
  // (its left edge). The GWT editor builds its DOM after load and
  // may rebuild it, so this runs on every refresh and only inserts
  // what is missing.
  function ensureArrows() {
    PANELS.forEach(function (p) {
      var panel = document.querySelector(p.selector);
      if (!panel || !panel.parentElement) return;
      var existing = document.querySelector(
        '.ag-panel-arrow[data-panel="' + p.id + '"]');
      if (existing && existing.parentElement === panel.parentElement) return;
      if (existing) existing.remove();
      var arrow = document.createElement('button');
      arrow.type = 'button';
      arrow.className = 'ag-panel-arrow ' +
        (p.after ? 'ag-arrow-left' : 'ag-arrow-right');
      arrow.setAttribute('data-panel', p.id);
      arrow.setAttribute('aria-label', p.label + ' panel');
      arrow.title = p.label;
      var handle = document.createElement('span');
      handle.className = 'ag-arrow-handle';
      handle.textContent = p.openArrow;
      arrow.appendChild(handle);
      arrow.addEventListener('click', function () { toggle(p.id); });
      if (p.after) {
        panel.parentElement.insertBefore(arrow, panel.nextSibling);
      } else {
        panel.parentElement.insertBefore(arrow, panel);
      }
      // A panel that has just appeared (editor just built for a
      // newly opened project) starts open.
      document.body.classList.add('ag-' + p.id + '-open');
    });
    syncArrows();
  }

  // Opening another project may reuse the editor DOM, so no new
  // arrow is inserted then. Watch the project name in the editor
  // toolbar instead: a different name means a different project
  // just opened, and its panels start open again.
  var lastProject = null;
  function watchProject() {
    var label = document.querySelector(
      '.ya-Toolbar-editor .ya-ProjectName');
    var name = label ? label.textContent.trim() : '';
    if (!name) return;
    if (lastProject !== null && name !== lastProject && isPhone()) {
      openAll();
    }
    lastProject = name;
  }

  function refresh() {
    ensureArrows();
    watchProject();
    if (!isPhone()) closeAll(null);
  }

  // The GWT app swaps screens without page loads, so watch the DOM
  // and the viewport, and keep the arrows in step.
  var scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(function () { scheduled = false; refresh(); }, 250);
  }

  function start() {
    refresh();
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);
    if (window.MutationObserver) {
      new MutationObserver(schedule).observe(document.body, {
        childList: true, subtree: true
      });
    }
    // Safety net for screen swaps the observer somehow misses.
    setInterval(refresh, 2000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
