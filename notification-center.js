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
    broadcast: '<path d="m3 11 18-5v12L3 14v-3Z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
    inbox: '<path d="M4 4h16v16H4z"/><path d="M4 13h5l2 3h2l2-3h5"/>'
  };
  const TYPES = {
    comment: { action: '评论了你的议题', label: '评论', icon: ICONS.comment },
    reply: { action: '回复了你的留言', label: '回复', icon: ICONS.reply },
    closed: { action: '关闭了你的议题', label: '关闭议题', icon: ICONS.closed },
    reopened: { action: '重新开启了你的议题', label: '重新开启议题', icon: ICONS.reopened },
    broadcast: { action: '发布了全站信', label: '系统', icon: ICONS.broadcast }
  };
  let button = null, badge = null, drawer = null, list = null, subtitle = null, tabs = null, broadcastTrigger = null;
  let open = false, authenticated = false, unreadCount = 0, items = [], hasMore = false;
  let requestSeq = 0, loadingMore = false, refreshing = false, filter = 'all', canBroadcast = false;
  let composeBackdrop = null, popupBackdrop = null, popupChecking = false, shownPopupId = null, popupHistory = null, popupHistorySeq = 0, toastNode = null, toastTimer = null;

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
    if (broadcastTrigger) broadcastTrigger.hidden = !authenticated || !canBroadcast;
    if (!authenticated) { canBroadcast = false; closeDrawer(); closeCompose(); removePopup(); setUnread(0); }
  }

  async function refreshUnread() {
    if (refreshing) return;
    refreshing = true;
    try {
      const result = await request('/api/notifications/unread-count');
      if (!result.ok) { if (result.unauthorized) setAuthenticated(false); return; }
      setAuthenticated(true);
      canBroadcast = Boolean(result.data.canBroadcast);
      if (broadcastTrigger) broadcastTrigger.hidden = !canBroadcast;
      setUnread(result.data.unreadCount);
      checkPendingPopup();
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
      const names = { all: '', comment: '评论', reply: '回复', system: '系统' };
      showState('inbox', filter === 'all' ? '暂无消息' : '暂无' + names[filter] + '消息', filter === 'all' ? '收到的评论、回复和系统通知会显示在这里。' : '切换上方分类查看其他消息。');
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
    const isBroadcast = item.type === 'broadcast' && item.broadcast;
    const link = el(isBroadcast ? 'div' : 'a', 'nc-item nc-type-' + item.type + (item.readAt ? '' : ' nc-unread'));
    link.dataset.notificationId = String(item.id);
    link.dataset.type = item.type;
    if (!isBroadcast) {
      link.href = '/issue#/issue/' + item.issue.id;
      link.setAttribute('aria-label', info.label + '：' + item.actor.displayName + ' ' + info.action + '《' + item.issue.title + '》');
      link.addEventListener('click', closeDrawer);
    }
    const icon = el('span', 'nc-item-icon');
    icon.appendChild(makeIcon(item.type in TYPES ? item.type : 'bell', 17));
    const main = el('div', 'nc-item-main');
    const heading = el('div', 'nc-item-title');
    heading.appendChild(el('strong', '', item.actor.displayName));
    heading.appendChild(document.createTextNode(' '));
    heading.appendChild(el('span', '', info.action));
    main.appendChild(heading);
    if (isBroadcast) {
      main.appendChild(el('div', 'nc-broadcast-title', item.broadcast.title));
      if (item.broadcast.excerpt) main.appendChild(el('div', 'nc-item-quote', item.broadcast.excerpt));
    } else if ((item.type === 'comment' || item.type === 'reply') && item.comment && item.comment.excerpt) {
      main.appendChild(el('div', 'nc-item-quote', item.comment.excerpt));
    }
    const foot = el('div', 'nc-item-foot');
    foot.appendChild(el('span', 'nc-item-issue', isBroadcast ? '全站信 · 系统通知' : '议题：' + item.issue.title));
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
    const result = await request('/api/notifications?limit=20&type=' + encodeURIComponent(filter) + (before ? '&before=' + encodeURIComponent(before) : ''));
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
    if (subtitle) subtitle.textContent = '评论、回复与系统通知';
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
    filter = 'all'; syncTabs();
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

  function showToast(message, isError = false) {
    if (!toastNode) {
      toastNode = el('div', 'nc-toast');
      toastNode.setAttribute('role', 'status');
      document.body.appendChild(toastNode);
    }
    clearTimeout(toastTimer);
    toastNode.textContent = message;
    toastNode.className = 'nc-toast' + (isError ? ' is-error' : '');
    toastNode.hidden = false;
    requestAnimationFrame(() => { if (toastNode) toastNode.classList.add('show'); });
    toastTimer = setTimeout(() => { if (toastNode) { toastNode.classList.remove('show'); setTimeout(() => { if (toastNode) toastNode.hidden = true; }, 220); } }, 3600);
  }

  function createCompose() {
    composeBackdrop = el('div', 'nc-overlay');
    composeBackdrop.id = 'broadcastCompose';
    composeBackdrop.hidden = true;
    composeBackdrop.innerHTML = [
      '<section class="nc-compose" role="dialog" aria-modal="true" aria-labelledby="broadcastComposeTitle">',
      '  <header class="nc-compose-head"><div><strong id="broadcastComposeTitle">发布全站信</strong><span>仅网站管理员和任命的管理员可以发布</span></div><button type="button" class="nc-close" id="broadcastComposeClose" aria-label="关闭发布窗口"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button></header>',
      '  <form id="broadcastForm" class="nc-compose-form" novalidate>',
      '    <fieldset class="nc-delivery"><legend>发送方式</legend>',
      '      <label class="nc-delivery-option"><input type="radio" name="broadcastDelivery" value="inbox" checked><span class="nc-radio-ui"></span><span><strong>消息中心</strong><small>发送到每个人的消息中心，未读时右上角显示红点</small></span></label>',
      '      <label class="nc-delivery-option"><input type="radio" name="broadcastDelivery" value="popup"><span class="nc-radio-ui"></span><span><strong>全站弹窗</strong><small>向在线登录用户弹出全站通知，确认后不再重复显示</small></span></label>',
      '    </fieldset>',
      '    <label class="nc-field"><span>标题</span><input id="broadcastTitle" type="text" maxlength="50" autocomplete="off" placeholder="输入全站信标题"></label>',
      '    <label class="nc-field"><span>正文</span><textarea id="broadcastBody" maxlength="1000" rows="6" placeholder="输入通知正文…"></textarea></label>',
      '    <div class="nc-form-meta"><span id="broadcastTitleCount">0 / 50</span><span id="broadcastBodyCount">0 / 1000</span></div>',
      '    <div class="nc-form-error" id="broadcastError" hidden></div>',
      '    <footer class="nc-compose-foot"><button type="button" class="nc-btn-secondary" id="broadcastCancel">取消</button><button type="submit" class="nc-btn-primary" id="broadcastSubmit">发布</button></footer>',
      '  </form>',
      '  <section class="nc-popup-history" aria-labelledby="popupHistoryTitle"><div class="nc-popup-history-head"><strong id="popupHistoryTitle">已发布的全站弹窗</strong><span>仅弹窗类型可以删除</span></div><div class="nc-popup-history-list" id="broadcastPopupList"></div></section>',
      '</section>'
    ].join('');
    document.body.appendChild(composeBackdrop);
    const form = composeBackdrop.querySelector('#broadcastForm');
    const title = composeBackdrop.querySelector('#broadcastTitle');
    const body = composeBackdrop.querySelector('#broadcastBody');
    const error = composeBackdrop.querySelector('#broadcastError');
    const submit = composeBackdrop.querySelector('#broadcastSubmit');
    const updateCounts = () => {
      composeBackdrop.querySelector('#broadcastTitleCount').textContent = title.value.length + ' / 50';
      composeBackdrop.querySelector('#broadcastBodyCount').textContent = body.value.length + ' / 1000';
    };
    const showError = (message) => { error.textContent = message; error.hidden = !message; };
    title.addEventListener('input', () => { showError(''); updateCounts(); });
    body.addEventListener('input', () => { showError(''); updateCounts(); });
    composeBackdrop.querySelector('#broadcastComposeClose').addEventListener('click', closeCompose);
    composeBackdrop.querySelector('#broadcastCancel').addEventListener('click', closeCompose);
    composeBackdrop.addEventListener('click', (event) => { if (event.target === composeBackdrop) closeCompose(); });
    let sending = false;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (sending) return;
      const deliveryInput = form.querySelector('input[name="broadcastDelivery"]:checked');
      const delivery = deliveryInput ? deliveryInput.value : '';
      const cleanTitle = title.value.replace(/\s+/g, ' ').trim();
      const cleanBody = body.value.replace(/\r\n?/g, '\n').trim();
      if (!cleanTitle) { showError('请填写标题。'); title.focus(); return; }
      if (cleanTitle.length > 50) { showError('标题最多 50 个字。'); title.focus(); return; }
      if (!cleanBody) { showError('请填写正文。'); body.focus(); return; }
      if (cleanBody.length > 1000) { showError('正文最多 1000 个字。'); body.focus(); return; }
      sending = true; submit.disabled = true; submit.textContent = '发布中…'; showError('');
      const result = await request('/api/broadcasts', { method: 'POST', body: { delivery, title: cleanTitle, body: cleanBody } });
      sending = false; submit.disabled = false; submit.textContent = '发布';
      if (!result.ok) {
        if (result.unauthorized) setAuthenticated(false);
        showError(result.error || '发布失败，请稍后重试。');
        return;
      }
      form.reset(); updateCounts(); closeCompose();
      const count = Number(result.data.recipients) || 0;
      showToast(delivery === 'inbox' ? '已发送到 ' + count + ' 位用户的消息中心' : '全站弹窗已发布');
      if (delivery === 'popup') setTimeout(checkPendingPopup, 350);
    });
  }

  async function loadPopupHistory() {
    const box = popupHistory || (composeBackdrop && composeBackdrop.querySelector('#broadcastPopupList'));
    if (!box) return;
    const seq = ++popupHistorySeq;
    box.replaceChildren(el('div', 'nc-popup-history-empty', '加载中…'));
    const result = await request('/api/broadcasts');
    if (seq !== popupHistorySeq) return;
    if (!result.ok) {
      box.replaceChildren(el('div', 'nc-popup-history-empty is-error', result.error || '加载失败，请稍后重试。'));
      return;
    }
    const rows = Array.isArray(result.data.broadcasts) ? result.data.broadcasts : [];
    if (!rows.length) { box.replaceChildren(el('div', 'nc-popup-history-empty', '暂无已发布的弹窗')); return; }
    box.replaceChildren();
    rows.forEach((item) => {
      const row = el('div', 'nc-popup-history-item');
      row.dataset.broadcastId = String(item.id);
      const main = el('div', 'nc-popup-history-main');
      const heading = el('strong', 'nc-popup-history-title', item.title);
      const meta = el('span', 'nc-popup-history-meta', item.actor.displayName + ' · ' + formatTime(item.createdAt) + ' · 已确认 ' + item.seenCount + '/' + item.recipientCount);
      main.append(heading, meta);
      const remove = el('button', 'nc-popup-delete', '删除');
      remove.type = 'button';
      remove.dataset.id = String(item.id);
      remove.setAttribute('aria-label', '删除全站弹窗《' + item.title + '》');
      remove.addEventListener('click', async () => {
        if (remove.dataset.confirming !== '1') {
          box.querySelectorAll('.nc-popup-delete').forEach((other) => { other.dataset.confirming = ''; other.classList.remove('confirming'); other.textContent = '删除'; });
          remove.dataset.confirming = '1'; remove.classList.add('confirming'); remove.textContent = '确认删除';
          return;
        }
        remove.disabled = true; remove.textContent = '删除中…';
        const deleted = await request('/api/broadcasts/' + item.id, { method: 'DELETE' });
        if (!deleted.ok) {
          remove.disabled = false; remove.dataset.confirming = ''; remove.classList.remove('confirming'); remove.textContent = '删除';
          showToast(deleted.error || '删除失败，请稍后重试。', true);
          if (deleted.unauthorized) setAuthenticated(false);
          return;
        }
        showToast('全站弹窗已删除');
        loadPopupHistory();
      });
      row.append(main, remove);
      box.appendChild(row);
    });
  }

  function openCompose() {
    if (!composeBackdrop || !authenticated || !canBroadcast) return;
    closeDrawer();
    composeBackdrop.hidden = false;
    const form = composeBackdrop.querySelector('#broadcastForm');
    form.reset();
    composeBackdrop.querySelector('#broadcastError').hidden = true;
    composeBackdrop.querySelector('#broadcastTitleCount').textContent = '0 / 50';
    composeBackdrop.querySelector('#broadcastBodyCount').textContent = '0 / 1000';
    loadPopupHistory();
    setTimeout(() => { const input = composeBackdrop && composeBackdrop.querySelector('#broadcastTitle'); if (input && !composeBackdrop.hidden) input.focus(); }, 30);
  }

  function closeCompose() {
    if (composeBackdrop) composeBackdrop.hidden = true;
  }

  function removePopup() {
    if (popupBackdrop) { popupBackdrop.remove(); popupBackdrop = null; }
    shownPopupId = null;
  }

  async function checkPendingPopup() {
    if (!authenticated || popupChecking) return;
    popupChecking = true;
    try {
      const result = await request('/api/broadcasts/pending');
      if (!result.ok) { if (result.unauthorized) setAuthenticated(false); return; }
      if (!authenticated) return;
      const next = result.data.popup || null;
      if (shownPopupId !== null && (!next || Number(next.id) !== Number(shownPopupId))) removePopup();
      if (!shownPopupId && next) showPopup(next);
    } finally { popupChecking = false; }
  }

  function showPopup(popup) {
    removePopup();
    const overlay = el('div', 'nc-popup-overlay');
    overlay.id = 'broadcastPopup';
    const dialog = el('section', 'nc-popup-dialog');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'broadcastPopupTitle');
    const kicker = el('div', 'nc-popup-kicker');
    kicker.append(makeIcon('broadcast', 17), document.createTextNode('全站通知'));
    const title = el('h2', 'nc-popup-title', popup.title);
    title.id = 'broadcastPopupTitle';
    const meta = el('div', 'nc-popup-meta', '发布人：' + popup.actor.displayName + ' · ' + formatTime(popup.createdAt));
    const body = el('div', 'nc-popup-body', popup.body);
    body.id = 'broadcastPopupBody';
    const error = el('div', 'nc-popup-error');
    error.hidden = true;
    const foot = el('footer', 'nc-popup-foot');
    const dismiss = el('button', 'nc-btn-primary', '我知道了');
    dismiss.type = 'button';
    dismiss.id = 'broadcastPopupDismiss';
    let sending = false;
    dismiss.addEventListener('click', async () => {
      if (sending) return;
      sending = true; dismiss.disabled = true; dismiss.textContent = '确认中…'; error.hidden = true;
      const result = await request('/api/broadcasts/' + popup.id + '/seen', { method: 'POST', body: {} });
      if (!result.ok) {
        if (result.status === 404) { removePopup(); checkPendingPopup(); return; }
        sending = false; dismiss.disabled = false; dismiss.textContent = '我知道了';
        error.textContent = result.error || '确认失败，请稍后重试。'; error.hidden = false;
        return;
      }
      removePopup();
      checkPendingPopup();
    });
    foot.appendChild(dismiss);
    dialog.append(kicker, title, meta, body, error, foot);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    popupBackdrop = overlay;
    shownPopupId = Number(popup.id);
    setTimeout(() => { if (popupBackdrop === overlay) dismiss.focus(); }, 30);
  }

  function syncTabs() {
    if (!tabs) return;
    tabs.querySelectorAll('.nc-tab').forEach((tab) => {
      const active = tab.dataset.filter === filter;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  function selectFilter(value) {
    if (!['all', 'comment', 'reply', 'system'].includes(value) || value === filter) return;
    filter = value;
    syncTabs();
    if (!open) return;
    items = []; hasMore = false; loadingMore = false; requestSeq++;
    showState('bell', '加载中…', '');
    loadItems(true).catch(() => { if (open) showState('bell', '消息加载失败', '请稍后重试。', () => loadItems(true)); });
  }

  function init() {
    const mount = document.getElementById('notificationCenterMount');
    if (!mount) return;
    broadcastTrigger = el('button', 'nc-broadcast-trigger');
    broadcastTrigger.type = 'button';
    broadcastTrigger.id = 'broadcastComposeBtn';
    broadcastTrigger.hidden = true;
    broadcastTrigger.setAttribute('aria-label', '发布全站信');
    broadcastTrigger.title = '发布全站信';
    broadcastTrigger.append(makeIcon('broadcast', 17), el('span', 'nc-broadcast-label', '全站信'));
    broadcastTrigger.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); openCompose(); });
    mount.appendChild(broadcastTrigger);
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
    subtitle = el('span', 'nc-subtitle', '评论、回复与系统通知');
    copy.append(title, subtitle);
    const close = el('button', 'nc-close');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭消息中心');
    close.appendChild(makeIcon('close', 17));
    close.addEventListener('click', closeDrawer);
    head.append(copy, close);
    tabs = el('div', 'nc-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '消息分类');
    [['all', '全部'], ['comment', '评论'], ['reply', '回复'], ['system', '系统']].forEach(([value, label]) => {
      const tab = el('button', 'nc-tab' + (value === filter ? ' active' : ''), label);
      tab.type = 'button';
      tab.dataset.filter = value;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', value === filter ? 'true' : 'false');
      tab.addEventListener('click', () => selectFilter(value));
      tabs.appendChild(tab);
    });
    list = el('div', 'nc-list');
    list.setAttribute('aria-live', 'polite');
    drawer.append(head, tabs, list);
    drawer.setAttribute('aria-labelledby', title.id);
    document.body.appendChild(drawer);
    document.addEventListener('click', (event) => { if (open && !drawer.contains(event.target) && !button.contains(event.target)) closeDrawer(); });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (composeBackdrop && !composeBackdrop.hidden) { closeCompose(); return; }
      if (open) { closeDrawer(); button.focus(); }
    });

    const authArea = document.getElementById('authArea');
    if (authArea && typeof MutationObserver === 'function') {
      let authTimer = null;
      new MutationObserver(() => { clearTimeout(authTimer); authTimer = setTimeout(() => { refreshUnread(); if (open) loadItems(true); }, 350); }).observe(authArea, { childList: true });
    }
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
    createCompose();
    refreshUnread();
    setInterval(tick, POLL_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
