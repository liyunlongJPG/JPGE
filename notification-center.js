/* GunWright 消息中心：全站共用的右上角入口、红点与通知面板 */
(function () {
  'use strict';
  const POLL_MS = 10000;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    comment: '<path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/>',
    reply: '<path d="m9 17-5-5 5-5"/><path d="M4 12h11a5 5 0 0 1 5 5v1"/>',
    closed: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    reopened: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>',
    inbox: '<path d="M4 4h16v16H4z"/><path d="M4 13h5l2 3h2l2-3h5"/>'
  };
  const TYPES = {
    comment: { action: '评论了你的议题', label: '评论', icon: ICONS.comment },
    reply: { action: '回复了你的留言', label: '回复', icon: ICONS.reply },
    closed: { action: '关闭了你的议题', label: '关闭议题', icon: ICONS.closed },
    reopened: { action: '重新开启了你的议题', label: '重新开启议题', icon: ICONS.reopened }
  };
  let button = null, badge = null, drawer = null, list = null, subtitle = null;
  let open = false, authenticated = false, unreadCount = 0, items = [], hasMore = false;
  let requestSeq = 0, loadingMore = false, refreshing = false;

  function makeIcon(name, size = 18) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = ICONS[name] || ICONS.bell;
    return svg;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  async function request(path, options = {}) {
    const init = { method: options.method || 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' } };
    if (options.body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(options.body); }
    let response;
    try { response = await fetch(path, init); }
    catch (err) { return { ok: false, status: 0, error: '网络连接失败，请稍后重试。' }; }
    let data = null;
    try { data = await response.json(); } catch (err) { data = null; }
    if (!response.ok) return { ok: false, status: response.status, unauthorized: response.status === 401, error: (data && data.error) || '加载失败，请稍后重试。' };
    return { ok: true, data: data || {} };
  }

  function setUnread(count) {
    unreadCount = Math.max(0, Number(count) || 0);
    if (!badge || !button) return;
    badge.hidden = unreadCount <= 0;
    badge.title = unreadCount > 0 ? unreadCount + ' 条未读消息' : '';
    button.setAttribute('aria-label', unreadCount > 0 ? '消息中心，' + unreadCount + ' 条未读' : '消息中心');
    button.title = unreadCount > 0 ? '消息中心（' + unreadCount + ' 条未读）' : '消息中心';
  }

  function setAuthenticated(value) {
    authenticated = Boolean(value);
    if (button) button.hidden = !authenticated;
    if (!authenticated) { closeDrawer(); setUnread(0); }
  }

  async function refreshUnread() {
    if (refreshing) return;
    refreshing = true;
    try {
      const result = await request('/api/notifications/unread-count');
      if (!result.ok) { if (result.unauthorized) setAuthenticated(false); return; }
      setAuthenticated(true);
      setUnread(result.data.unreadCount);
    } finally { refreshing = false; }
  }

  function formatTime(timestamp) {
    const value = Number(timestamp);
    if (!Number.isFinite(value)) return '';
    const diff = Math.max(0, Date.now() - value);
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
    if (diff < 604800000) return Math.floor(diff / 86400000) + ' 天前';
    const date = new Date(value);
    return date.getFullYear() === new Date().getFullYear()
      ? (date.getMonth() + 1) + '月' + date.getDate() + '日'
      : date.getFullYear() + '年' + (date.getMonth() + 1) + '月' + date.getDate() + '日';
  }

  function showState(iconName, title, detail, retry) {
    if (!list) return;
    list.replaceChildren();
    const state = el('div', 'nc-state');
    state.appendChild(makeIcon(iconName, 30));
    if (title) state.appendChild(el('strong', '', title));
    if (detail) state.appendChild(el('span', '', detail));
    if (retry) {
      const again = el('button', 'nc-retry', '重试');
      again.type = 'button';
      again.addEventListener('click', retry);
      state.appendChild(again);
    }
    list.appendChild(state);
  }

  function renderItems() {
    if (!list) return;
    if (!items.length) {
      showState('inbox', '暂无消息', '有人评论、回复，或管理员关闭、重新开启你的议题时会显示在这里。');
      return;
    }
    list.replaceChildren();
    items.forEach((item) => list.appendChild(buildItem(item)));
    if (hasMore) {
      const more = el('button', 'nc-more', loadingMore ? '加载中…' : '加载更多');
      more.type = 'button';
      more.disabled = loadingMore;
      more.addEventListener('click', () => loadItems(false));
      list.appendChild(more);
    }
  }

  function buildItem(item) {
    const info = TYPES[item.type] || { action: '更新了你的议题', label: '消息', icon: ICONS.bell };
    const link = el('a', 'nc-item nc-type-' + item.type + (item.readAt ? '' : ' nc-unread'));
    link.href = '/issue#/issue/' + item.issue.id;
    link.dataset.notificationId = String(item.id);
    link.dataset.type = item.type;
    link.setAttribute('aria-label', info.label + '：' + item.actor.displayName + ' ' + info.action + '《' + item.issue.title + '》');
    link.addEventListener('click', closeDrawer);
    const icon = el('span', 'nc-item-icon');
    icon.appendChild(makeIcon(item.type in TYPES ? item.type : 'bell', 17));
    const main = el('div', 'nc-item-main');
    const heading = el('div', 'nc-item-title');
    heading.appendChild(el('strong', '', item.actor.displayName));
    heading.appendChild(document.createTextNode(' '));
    heading.appendChild(el('span', '', info.action));
    main.appendChild(heading);
    if ((item.type === 'comment' || item.type === 'reply') && item.comment && item.comment.excerpt) {
      main.appendChild(el('div', 'nc-item-quote', item.comment.excerpt));
    }
    const foot = el('div', 'nc-item-foot');
    foot.appendChild(el('span', 'nc-item-issue', '议题：' + item.issue.title));
    foot.appendChild(el('time', 'nc-item-time', formatTime(item.createdAt)));
    main.appendChild(foot);
    link.append(icon, main);
    if (!item.readAt) link.appendChild(el('span', 'nc-item-dot'));
    return link;
  }

  async function loadItems(reset) {
    if (!drawer) return;
    const seq = reset ? ++requestSeq : requestSeq;
    if (!reset) { if (loadingMore || !hasMore || !open) return; loadingMore = true; renderItems(); }
    const before = !reset && items.length ? items[items.length - 1].id : null;
    const result = await request('/api/notifications?limit=20' + (before ? '&before=' + encodeURIComponent(before) : ''));
    if (seq !== requestSeq || !open) return;
    loadingMore = false;
    if (!result.ok) {
      if (result.unauthorized) { setAuthenticated(false); return; }
      if (reset) showState('bell', '消息加载失败', result.error || '请稍后重试。', () => loadItems(true));
      else renderItems();
      return;
    }
    setAuthenticated(true);
    const incoming = Array.isArray(result.data.notifications) ? result.data.notifications : [];
    items = reset ? incoming : items.concat(incoming);
    hasMore = Boolean(result.data.hasMore);
    if (subtitle) subtitle.textContent = '收到的评论、回复，以及议题关闭或重新开启的通知';
    renderItems();
    if (reset) {
      setUnread(result.data.unreadCount);
      const marked = await request('/api/notifications/read', { method: 'POST' });
      if (marked.ok) {
        const readAt = Number(marked.data.readAt) || Date.now();
        items = items.map((item) => item.readAt ? item : { ...item, readAt });
        setUnread(0);
      }
    }
  }

  function openDrawer() {
    if (!drawer || !authenticated) return;
    open = true;
    drawer.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    items = []; hasMore = false; loadingMore = false; requestSeq++;
    showState('bell', '加载中…', '');
    loadItems(true).catch(() => { if (open) showState('bell', '消息加载失败', '请稍后重试。', () => loadItems(true)); });
  }

  function closeDrawer() {
    if (!drawer) return;
    open = false;
    drawer.hidden = true;
    if (button) button.setAttribute('aria-expanded', 'false');
  }

  async function tick() {
    if (document.hidden) return;
    if (open) {
      const previous = unreadCount;
      await refreshUnread();
      if (open && unreadCount > previous) await loadItems(true);
    } else await refreshUnread();
  }

  function init() {
    const mount = document.getElementById('notificationCenterMount');
    if (!mount) return;
    button = el('button', 'nc-bell');
    button.type = 'button';
    button.id = 'notificationBellBtn';
    button.hidden = true;
    button.setAttribute('aria-label', '消息中心');
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', 'notificationDrawer');
    button.setAttribute('aria-expanded', 'false');
    button.appendChild(makeIcon('bell', 20));
    badge = el('span', 'nc-badge');
    badge.id = 'notificationBadge';
    badge.hidden = true;
    button.appendChild(badge);
    button.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); if (open) closeDrawer(); else openDrawer(); });
    mount.appendChild(button);

    drawer = el('aside', 'nc-drawer');
    drawer.id = 'notificationDrawer';
    drawer.hidden = true;
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-label', '消息中心');
    const head = el('header', 'nc-head');
    const copy = el('div', 'nc-head-copy');
    const title = el('strong', 'nc-title', '消息中心');
    title.id = 'notificationDrawerTitle';
    subtitle = el('span', 'nc-subtitle', '收到的评论、回复，以及议题状态变更');
    copy.append(title, subtitle);
    const close = el('button', 'nc-close');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭消息中心');
    close.appendChild(makeIcon('close', 17));
    close.addEventListener('click', closeDrawer);
    head.append(copy, close);
    list = el('div', 'nc-list');
    list.setAttribute('aria-live', 'polite');
    drawer.append(head, list);
    drawer.setAttribute('aria-labelledby', title.id);
    document.body.appendChild(drawer);
    document.addEventListener('click', (event) => { if (open && !drawer.contains(event.target) && !button.contains(event.target)) closeDrawer(); });
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && open) { closeDrawer(); button.focus(); } });

    const authArea = document.getElementById('authArea');
    if (authArea && typeof MutationObserver === 'function') {
      let authTimer = null;
      new MutationObserver(() => { clearTimeout(authTimer); authTimer = setTimeout(() => { refreshUnread(); if (open) loadItems(true); }, 350); }).observe(authArea, { childList: true });
    }
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
    refreshUnread();
    setInterval(tick, POLL_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
