/* GunWright 导航页：注册成员列表与公开资料 */
(function () {
  'use strict';
  const PAGE_SIZE = 8;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    shield: '<path d="M12 22s8-3.5 8-10V5l-8-3-8 3v7c0 6.5 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    message: '<path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/>',
    heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21l7.8-7.5 1.1-1.1a5.5 5.5 0 0 0-.1-7.8Z"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>'
  };
  const ROLE_NAMES = { site_admin: '网站管理员', admin: '管理员', member: '成员' };
  const state = { items: [], total: 0, page: 0, totalPages: 0, loading: false, error: '', seq: 0 };
  let mount = null, dialog = null, profileSeq = 0;

  function icon(name, size = 18) {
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
    svg.innerHTML = ICONS[name] || '';
    return svg;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function hueFor(member) {
    const seed = Number(member.id) * 47 + Array.from(String(member.displayName || ''))[0].codePointAt(0);
    return seed % 360;
  }

  function avatar(member) {
    const node = el('span', 'hm-avatar', Array.from(String(member.displayName || '用'))[0] || '用');
    const hue = hueFor(member);
    node.style.background = 'linear-gradient(145deg, hsl(' + hue + ' 72% 58%), hsl(' + ((hue + 28) % 360) + ' 78% 46%))';
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  function roleBadge(role) {
    if (role !== 'site_admin' && role !== 'admin') return null;
    const badge = el('span', 'hm-role ' + role, ROLE_NAMES[role]);
    return badge;
  }

  function formatDate(timestamp) {
    const date = new Date(Number(timestamp));
    if (!Number.isFinite(date.getTime())) return '';
    return date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
  }

  async function fetchJson(path) {
    try {
      const response = await fetch(path, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      let data = null;
      try { data = await response.json(); } catch (error) { data = null; }
      if (!response.ok) return { ok: false, error: (data && data.error) || '加载失败，请稍后重试。' };
      return { ok: true, data: data || {} };
    } catch (error) { return { ok: false, error: '网络连接失败，请检查网络后重试。' }; }
  }

  function renderState(text, retry) {
    const stateNode = el('div', 'hm-state');
    stateNode.appendChild(el('span', 'hm-spinner'));
    stateNode.appendChild(el('span', '', text));
    if (retry) {
      const button = el('button', 'hm-retry', '重试');
      button.type = 'button';
      button.addEventListener('click', () => load(true));
      stateNode.appendChild(button);
    }
    return stateNode;
  }

  function render() {
    if (!mount) return;
    const card = el('section', 'home-members');
    card.setAttribute('aria-label', '注册成员列表');
    const head = el('div', 'hm-head');
    const title = el('div', 'hm-title');
    const titleIcon = el('span', 'hm-title-icon');
    titleIcon.appendChild(icon('users', 20));
    title.append(titleIcon, el('h2', '', '注册成员'));
    head.append(title, el('span', 'hm-count', state.loading && !state.total ? '…' : String(state.total)));
    card.appendChild(head);
    card.appendChild(el('p', 'hm-sub', '社区已注册的成员，点击头像或昵称查看公开资料。'));
    if (state.loading && !state.items.length) {
      card.appendChild(renderState('正在加载注册成员…', false));
      mount.replaceChildren(card);
      return;
    }
    if (state.error && !state.items.length) {
      card.appendChild(renderState(state.error, true));
      mount.replaceChildren(card);
      return;
    }
    if (!state.items.length) {
      card.appendChild(el('p', 'hm-empty', '还没有注册成员。'));
      mount.replaceChildren(card);
      return;
    }
    const grid = el('div', 'hm-grid');
    state.items.forEach((member) => {
      const row = el('button', 'hm-member');
      row.type = 'button';
      row.dataset.memberId = String(member.id);
      row.title = '查看 ' + member.displayName + ' 的公开资料';
      row.setAttribute('aria-label', '查看 ' + member.displayName + ' 的公开资料');
      row.addEventListener('click', () => openProfile(member));
      row.appendChild(avatar(member));
      const info = el('span', 'hm-info');
      const nameLine = el('span', 'hm-name-line');
      nameLine.appendChild(el('span', 'hm-name', member.displayName));
      const badge = roleBadge(member.role);
      if (badge) nameLine.appendChild(badge);
      info.append(nameLine, el('span', 'hm-subline', '成员 #' + member.id + ' · ' + formatDate(member.createdAt) + ' 加入'));
      row.appendChild(info);
      grid.appendChild(row);
    });
    card.appendChild(grid);
    if (state.items.length < state.total) {
      const more = el('button', 'hm-more', state.loading ? '正在加载…' : '显示更多成员（还有 ' + (state.total - state.items.length) + ' 位）');
      more.type = 'button';
      more.id = 'homeMembersMore';
      more.disabled = state.loading;
      more.addEventListener('click', () => load(false));
      card.appendChild(more);
    }
    const foot = el('div', 'hm-foot');
    foot.append(icon('shield', 12), document.createTextNode('角色身份由云端账号系统自动识别'));
    card.appendChild(foot);
    mount.replaceChildren(card);
  }

  async function load(reset = true) {
    if (!mount) return;
    const nextPage = reset ? 1 : state.page + 1;
    const seq = ++state.seq;
    state.loading = true;
    state.error = '';
    if (reset) { state.items = []; state.total = 0; state.page = 0; state.totalPages = 0; }
    render();
    const result = await fetchJson('/api/members?page=' + nextPage + '&limit=' + PAGE_SIZE);
    if (seq !== state.seq) return;
    state.loading = false;
    if (!result.ok) { state.error = result.error || '成员列表加载失败。'; render(); return; }
    const incoming = Array.isArray(result.data.members) ? result.data.members : [];
    if (reset) state.items = incoming;
    else {
      const seen = new Set(state.items.map((item) => item.id));
      incoming.forEach((item) => { if (!seen.has(item.id)) state.items.push(item); });
    }
    state.total = Number(result.data.total) || 0;
    state.page = Number(result.data.page) || nextPage;
    state.totalPages = Number(result.data.totalPages) || 0;
    render();
  }

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = el('dialog', 'hm-dialog');
    dialog.id = 'homeProfileDialog';
    dialog.setAttribute('aria-label', '成员公开资料');
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    document.body.appendChild(dialog);
    return dialog;
  }

  function closeButton() {
    const close = el('button', 'hm-close');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭公开资料');
    close.appendChild(icon('close', 17));
    close.addEventListener('click', () => dialog.close());
    return close;
  }

  async function openProfile(member) {
    const box = ensureDialog();
    const seq = ++profileSeq;
    if (!box.open) box.showModal();
    box.replaceChildren(el('div', 'hm-profile'));
    const loading = el('div', 'hm-state');
    loading.append(el('span', 'hm-spinner'), el('span', '', '正在加载公开资料…'));
    box.firstChild.append(loading);
    const result = await fetchJson('/api/users/' + member.id + '/profile');
    if (seq !== profileSeq) return;
    box.replaceChildren();
    const profile = el('div', 'hm-profile');
    const head = el('header', 'hm-profile-head');
    if (result.ok && result.data.profile) {
      const info = result.data.profile;
      head.appendChild(avatar(info));
      const who = el('div', 'hm-profile-who');
      const name = el('div', 'hm-profile-name');
      name.appendChild(document.createTextNode(info.displayName));
      const badge = roleBadge(info.role);
      if (badge) name.appendChild(badge);
      who.append(name, el('small', '', ROLE_NAMES[info.role] || '成员' + ' · 成员 #' + info.id + ' · ' + formatDate(info.createdAt) + ' 加入'));
      head.append(who, closeButton());
      profile.appendChild(head);
      const stats = el('div', 'hm-stats');
      const issueStat = el('div', 'hm-stat'); issueStat.append(el('strong', '', String(Number(info.stats && info.stats.issues) || 0)), el('span', '', '发布的议题'));
      const commentStat = el('div', 'hm-stat'); commentStat.append(el('strong', '', String(Number(info.stats && info.stats.comments) || 0)), el('span', '', '发表的留言'));
      stats.append(issueStat, commentStat);
      profile.appendChild(stats);
      profile.appendChild(el('h3', 'hm-section-title', '最近发布的议题'));
      const recent = Array.isArray(info.recentIssues) ? info.recentIssues : [];
      if (!recent.length) profile.appendChild(el('p', 'hm-empty', '还没有发布过议题。'));
      else {
        const list = el('div', 'hm-recent');
        recent.forEach((issue) => {
          const link = el('a', 'hm-recent-item');
          link.href = '/issue#/issue/' + issue.id;
          link.appendChild(el('span', 'hm-recent-title', issue.title));
          const meta = el('span', 'hm-recent-meta' + (issue.likedByMe ? ' liked' : ''));
          meta.append(icon('heart', 12), document.createTextNode(String(Number(issue.likeCount) || 0)));
          const comments = el('span', 'hm-recent-meta');
          comments.append(icon('message', 12), document.createTextNode(String(Number(issue.commentCount) || 0)));
          link.append(meta, comments);
          list.appendChild(link);
        });
        profile.appendChild(list);
      }
    } else {
      head.append(el('div', 'hm-profile-who', '公开资料加载失败'), closeButton());
      profile.append(head, el('p', 'hm-empty', result.error || '请稍后重试。'));
    }
    box.appendChild(profile);
  }

  function init() {
    mount = document.getElementById('homeMembersMount');
    if (!mount) return;
    load(true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
