/* Shared first-paint skin and appearance controller for Web and native documents. */
(function (root) {
  'use strict';
  if (root.AcpSkin) return;
  var list = Object.freeze([
    {id:'porcelain',label:'瓷白极简',scheme:'light'},
    {id:'record',label:'模拟唱片室',scheme:'dark'},
    {id:'glass',label:'雾光玻璃',scheme:'light'},
    {id:'soft',label:'柔感浮雕',scheme:'light'},
    {id:'cyberpunk',label:'霓虹边界',scheme:'dark'},
    {id:'terminal',label:'零号终端',scheme:'dark'},
    {id:'hologram',label:'星舰全息',scheme:'dark'}
  ].map(Object.freeze));
  var key = 'acp.skin.v1', modeKey = 'acp.appearance.v1', selected = list[1], media = null;
  try { if (root.matchMedia) media = root.matchMedia('(prefers-color-scheme: dark)'); } catch (_) {}
  function systemScheme() { return media && media.matches ? 'dark' : 'light'; }
  function validMode(mode) { return mode === 'light' || mode === 'dark' || mode === 'system'; }
  var appearance = Object.freeze({mode:'system',scheme:systemScheme()});
  function find(id) { return list.find(function (skin) { return skin.id === id; }) || list[1]; }
  function saved(name) { try { return root.localStorage.getItem(name); } catch (_) { return null; } }
  function apply(id, mode, persist) {
    var next = find(id), nextMode = validMode(mode) ? mode : 'system', scheme = nextMode === 'system' ? systemScheme() : nextMode;
    var changed = selected.id !== next.id || appearance.mode !== nextMode || appearance.scheme !== scheme;
    selected = next;
    if (appearance.mode !== nextMode || appearance.scheme !== scheme) appearance = Object.freeze({mode:nextMode,scheme:scheme});
    if (root.document) {
      var dataset = root.document.documentElement.dataset;
      dataset.skin = next.id; dataset.appearance = nextMode; dataset.colorScheme = scheme;
    }
    if (persist) try { root.localStorage.setItem(key, next.id); root.localStorage.setItem(modeKey, nextMode); } catch (_) { /* Storage may be blocked; switching still works. */ }
    if (changed && root.dispatchEvent) root.dispatchEvent(new root.CustomEvent('acp:skin-change', {detail:{id:next.id,mode:nextMode,scheme:scheme}}));
    return next;
  }
  root.AcpSkin = Object.freeze({list:list, current:function () { return selected; }, appearance:function () { return appearance; }, set:function (id) { return apply(id, appearance.mode, true); }, setMode:function (mode) { apply(selected.id, mode, true); return appearance; }});
  var initial = saved(key), initialMode = saved(modeKey), linked = false;
  try {
    if (root.location && root.URL) {
      var url = new root.URL(root.location.href), requested = url.searchParams.get('skin'), requestedMode = url.searchParams.get('appearance');
      if (requested !== null || requestedMode !== null) {
        if (list.some(function (skin) { return skin.id === requested; })) { initial = requested; linked = true; }
        if (validMode(requestedMode)) { initialMode = requestedMode; linked = true; }
        url.searchParams.delete('skin'); url.searchParams.delete('appearance');
        if (root.history) root.history.replaceState(root.history.state, '', url.pathname + url.search + url.hash);
      }
    }
  } catch (_) { /* Restricted locations still use stored preferences. */ }
  apply(initial, initialMode, linked);
  if (root.addEventListener) root.addEventListener('storage', function (event) {
    if (event.key === key || event.key === modeKey || event.key === null) apply(saved(key), saved(modeKey), false);
  });
  if (media) media.addEventListener('change', function () { if (appearance.mode === 'system') apply(selected.id, 'system', false); });
})(globalThis);
