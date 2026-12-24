/*
 * AppGenie phone drawers.
 *
 * On phone-sized screens the Designer's side panels become
 * drawers (see appgenie-responsive.css). This script adds the small
 * arrow tabs on the screen edges that open and close them: Palette
 * from the left, Components / Properties / AI Agent from the right.
 * Tapping a tab opens its panel and the arrow flips to point back;
 * tapping again, or tapping the dimmed backdrop, closes it and the
 * Viewer gets the full width again.
 *
 * The tabs only show while the project editor is on screen. Desktop
 * widths never see them and no body class is left behind there.
 */
(function () {
  'use strict';

  var PANELS = [
    { id: 'palette', label: 'Palette', side: 'left', openArrow: '›', closeArrow: '‹' },
    { id: 'components', label: 'Components', side: 'right', openArrow: '‹', closeArrow: '›' },
    { id: 'properties', label: 'Properties', side: 'right', openArrow: '‹', closeArrow: '›' },
    { id: 'agent', label: 'AI Agent', side: 'right', openArrow: '‹', closeArrow: '›' }
  ];

  var tabs = {};
  var scrim = null;
  var built = false;

  // Same query as appgenie-responsive.css. Width alone misses phones
  // in desktop-site mode (they report a ~980px viewport), so coarse
  // touch pointers count as phone layout up to 1400px too.
  function isPhone() {
    return window.matchMedia(
      '(max-width: 1100px), (pointer: coarse) and (max-width: 1400px)'
    ).matches;
  }

  function editorVisible() {
    var editor = document.querySelector('.ode-ProjectEditor');
    if (!editor) return false;
    // DeckPanel keeps every screen in the DOM and hides the inactive
    // ones with display:none on the editor or its deck wrapper.
    var el = editor;
    while (el && el !== document.body) {
      var style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
      }
      el = el.parentElement;
    }
    return true;
  }

  function closeAll(except) {
    PANELS.forEach(function (p) {
      if (p.id !== except) {
        document.body.classList.remove('ag-' + p.id + '-open');
      }
    });
    syncTabs();
  }

  function toggle(id) {
    var cls = 'ag-' + id + '-open';
    var opening = !document.body.classList.contains(cls);
    closeAll(id);
    document.body.classList.toggle(cls, opening);
    syncTabs();
  }

  function syncTabs() {
    PANELS.forEach(function (p) {
      var tab = tabs[p.id];
      if (!tab) return;
      var open = document.body.classList.contains('ag-' + p.id + '-open');
      tab.classList.toggle('ag-open', open);
      tab.querySelector('.ag-edge-arrow').textContent =
        open ? p.closeArrow : p.openArrow;
      tab.setAttribute('aria-expanded', open ? 'true' : 'false');
      tab.title = (open ? 'Close ' : 'Open ') + p.label;
    });
  }

  function build() {
    if (built || !document.body) return;
    built = true;

    scrim = document.createElement('div');
    scrim.className = 'ag-scrim ag-hidden';
    scrim.addEventListener('click', function () { closeAll(null); });
    document.body.appendChild(scrim);

    PANELS.forEach(function (p) {
      var tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'ag-edge-tab ag-edge-tab-' + p.side + ' ag-hidden';
      tab.setAttribute('data-panel', p.id);
      tab.setAttribute('aria-label', p.label + ' panel');
      tab.innerHTML = '<span class="ag-edge-arrow">' + p.openArrow + '</span>' +
        '<span class="ag-edge-label">' + p.label + '</span>';
      tab.addEventListener('click', function () { toggle(p.id); });
      document.body.appendChild(tab);
      tabs[p.id] = tab;
    });
    syncTabs();
  }

  function refresh() {
    build();
    var show = isPhone() && editorVisible();
    if (scrim) scrim.classList.toggle('ag-hidden', !show);
    PANELS.forEach(function (p) {
      if (tabs[p.id]) tabs[p.id].classList.toggle('ag-hidden', !show);
    });
    if (!isPhone()) closeAll(null);
  }

  // The GWT app swaps screens without page loads, so watch the DOM
  // (cheaply: only class/style/child changes near the root) and the
  // viewport, and keep the tabs in step.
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
        childList: true, subtree: true,
        attributes: true, attributeFilter: ['style', 'class']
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
