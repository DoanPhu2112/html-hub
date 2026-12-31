// Website content on the Board page. The panels are HTML laid over the svg, not part of it: the svg
// is rebuilt on every render, and rebuilding (or even moving) an iframe reloads its page.
import { PANEL_FOOT, PANEL_HEAD, PANEL_SIDE, isPanel, nodeSize } from '/board-view.js';

const RUNNER_REFRESH_MS = 30_000;
const STATUS = {
  online: ['ok', 'Online'], offline: ['bad', 'Offline'], stale: ['bad', 'Lâu không liên lạc'], never_contacted: ['idle', 'Chưa kết nối lần nào'],
};
const TYPE = { instance: 'Instance', group: 'Group', project: 'Project' };
const BLOCKED = {
  headers: 'Trang này không cho phép nhúng vào trang khác.',
  mixed: 'Trang này chạy HTTP, còn hub chạy HTTPS nên trình duyệt chặn hiển thị.',
  gitlab_not_configured: 'Trang GitLab runner cần được kết nối qua API: đặt GITLAB_URL và GITLAB_TOKEN trên server của hub.',
};

const GITLAB_ERRORS = {
  gitlab_unavailable: 'Server của hub không lấy được dữ liệu từ GitLab.',
  gitlab_token: 'GitLab từ chối token của hub (hết hạn hoặc đã bị thu hồi?).',
  gitlab_access: 'Token của hub không có quyền xem runner của trang này.',
  gitlab_query: 'GitLab không chấp nhận truy vấn runner (phiên bản không tương thích?).',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function anchor(className, text, href) {
  const node = el('a', className, text);
  node.href = href;
  node.target = '_blank';
  node.rel = 'noreferrer';
  return node;
}

function button(text, onClick) {
  const node = el('button', 'btn', text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function ago(iso) {
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 60) return 'vừa xong';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} phút trước`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} giờ trước`;
  return `${Math.floor(seconds / 86400)} ngày trước`;
}

async function getJson(path) {
  let response;
  try {
    response = await fetch(path);
  } catch {
    throw new Error('Không kết nối được tới hub. Hãy tải lại trang.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(GITLAB_ERRORS[data.code] || data.error || `Lỗi ${response.status}`);
  return data;
}

/** `layer` holds the panels; `onLinkOnly(nodeId)` switches a node to a plain link. */
export function createPanels(layer, { onLinkOnly }) {
  const panels = new Map(); // node id -> { url, box, body, timer, closed }

  function close(id) {
    const panel = panels.get(id);
    panel.closed = true;
    clearInterval(panel.timer);
    panel.box.remove();
    panels.delete(id);
  }

  function open(id, url) {
    const panel = { url, box: el('div', 'panel'), body: el('div', 'panel-body'), timer: null, closed: false };
    panel.box.append(panel.body);
    layer.append(panel.box);
    panels.set(id, panel);
    load(id, panel);
  }

  function showMessage(id, panel, text) {
    const box = el('div', 'panel-message');
    const actions = el('div', 'panel-actions');
    actions.append(anchor('btn', 'Mở trang ↗', panel.url), button('Chỉ hiện link', () => onLinkOnly(id)));
    box.append(el('p', '', text), actions);
    panel.body.replaceChildren(box);
  }

  async function load(id, panel) {
    panel.body.replaceChildren(el('div', 'panel-message', 'Đang tải…'));
    let info;
    try {
      info = await getJson(`/api/board/embed?url=${encodeURIComponent(panel.url)}`);
    } catch (error) {
      if (!panel.closed) showMessage(id, panel, error.message);
      return;
    }
    if (panel.closed) return;
    if (info.kind === 'gitlab-runners') return startRunners(panel);
    if (info.kind === 'blocked') return showMessage(id, panel, BLOCKED[info.reason] || BLOCKED.headers);
    if (location.protocol === 'https:' && info.url.startsWith('http:')) return showMessage(id, panel, BLOCKED.mixed);
    const frame = el('iframe');
    // No allow-top-navigation: a framed site must not be able to replace the board.
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads');
    frame.title = info.url;
    frame.src = info.url;
    panel.body.replaceChildren(frame);
    if (!info.checked) panel.body.append(el('div', 'panel-note', 'Hub không kiểm tra được trang này. Nếu khung trống, trang chặn nhúng hoặc máy bạn không vào được.'));
  }

  function startRunners(panel) {
    const head = el('div', 'runner-head');
    const summary = el('span', 'runner-summary', 'Đang tải…');
    const time = el('span', 'runner-time');
    const error = el('div', 'runner-error');
    error.hidden = true;
    const list = el('ul', 'runner-list');
    const refresh = async () => {
      try {
        const data = await getJson(`/api/board/gitlab-runners?url=${encodeURIComponent(panel.url)}`);
        const online = data.runners.filter((runner) => runner.status === 'online').length;
        const busy = data.runners.filter((runner) => runner.busy).length;
        summary.textContent = `${online}/${data.runners.length} online · ${busy} đang chạy job${data.total > data.runners.length ? ` · hiện ${data.runners.length} trên ${data.total} runner` : ''}`;
        time.textContent = `lúc ${new Date(data.fetchedAt).toLocaleTimeString('vi-VN')}`;
        list.replaceChildren(...(data.runners.length ? data.runners.map(runnerRow) : [el('li', 'panel-message', 'Chưa có runner nào.')]));
        error.hidden = true;
      } catch (problem) {
        // The last answer stays visible, with its time, under the error.
        if (!time.textContent) summary.textContent = 'Không lấy được dữ liệu';
        error.textContent = problem.message;
        error.hidden = false;
      }
    };
    const reload = button('↻', refresh);
    reload.title = 'Làm mới';
    head.append(summary, time, reload);
    panel.body.replaceChildren(head, error, list);
    refresh();
    panel.timer = setInterval(() => { if (!document.hidden) refresh(); }, RUNNER_REFRESH_MS);
  }

  function runnerRow(runner) {
    const [tone, label] = STATUS[runner.status] || ['idle', runner.status || '?'];
    const row = el('li', 'runner');
    const top = el('div', 'runner-top');
    top.append(el('span', `dot ${runner.paused ? 'idle' : tone}`), anchor('runner-name', runner.description || `#${runner.id}`, runner.url), el('span', `pill ${tone}`, label));
    if (runner.paused) top.append(el('span', 'pill idle', 'Tạm dừng'));
    if (runner.busy) top.append(el('span', 'pill busy', 'Đang chạy job'));
    const meta = [`#${runner.id}${runner.shortSha ? ` (${runner.shortSha})` : ''}`, TYPE[runner.type], runner.version && `v${runner.version}`, runner.contactedAt && `liên lạc ${ago(runner.contactedAt)}`];
    row.append(top, el('div', 'runner-meta', meta.filter(Boolean).join(' · ')));
    if (runner.tags.length) {
      const tags = el('div', 'runner-tags');
      tags.append(...runner.tags.map((tag) => el('span', '', tag)));
      row.append(tags);
    }
    return row;
  }

  return {
    /** Opens, moves, resizes and closes panels so they match the nodes. */
    sync(nodes) {
      const shown = new Map(nodes.filter(isPanel).map((node) => [node.id, node]));
      for (const [id, panel] of panels) if (shown.get(id)?.url !== panel.url) close(id);
      for (const [id, node] of shown) {
        if (!panels.has(id)) open(id, node.url);
        const { box } = panels.get(id);
        const { w, h } = nodeSize(node);
        box.style.left = `${node.x + PANEL_SIDE}px`;
        box.style.top = `${node.y + PANEL_HEAD}px`;
        box.style.width = `${w - PANEL_SIDE * 2}px`;
        box.style.height = `${h - PANEL_HEAD - PANEL_FOOT}px`;
      }
    },
    reload(id) {
      const panel = panels.get(id);
      if (!panel) return;
      const { url } = panel;
      close(id);
      open(id, url);
    },
  };
}
