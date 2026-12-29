// The MCP LOYALTY panel on the hub home page: fixed links for readers; upload, history and publish for BAs.

export const LOYALTY_CATEGORY_ID = 'mcp-loyalty';
export const LOYALTY_FILE_IDS = ['mcp-loyalty-html', 'mcp-loyalty-xlsx'];
const LABELS = { html: 'HTML', xlsx: 'Excel' };
const ACCEPT = { html: '.html,.htm', xlsx: '.xlsx' };

/** "mcp-loyalty-v5 (1).xlsx" -> 5: the version a downloaded copy was made from. */
export function versionFromFileName(name) {
  const match = /-v(\d{1,9})(?:\s*\(\d+\))?\.[a-z]+$/i.exec(String(name || ''));
  return match ? Number(match[1]) : null;
}

export function createLoyaltyPanel({ escapeHtml, escapeAttr, formatDate, onChange }) {
  let state = null;
  const dialog = document.createElement('dialog');
  dialog.id = 'loyaltyDialog';
  document.body.appendChild(dialog);

  const absolute = (url) => new URL(url, location.href).href;
  const versionUrl = (file, version, download = false) => `${file.url}?version=${version}${download ? '&download=1' : ''}`;

  function fileCard(kind) {
    const file = state.files[kind];
    const pending = state.canEdit && (file.draftVersion ?? null) !== file.publishedVersion;
    return `
      <div class="loyalty-card">
        <div class="loyalty-card-head"><strong>${LABELS[kind]}</strong>
          <span class="muted">${file.publishedVersion ? `Published: v${file.publishedVersion}` : 'Not published yet'}</span>
          ${pending ? `<span class="loyalty-draft">Draft v${file.draftVersion}</span>` : ''}
        </div>
        <div class="loyalty-link"><code>${escapeHtml(absolute(file.url))}</code><button class="btn small secondary" type="button" data-copy="${escapeAttr(file.url)}">Copy link</button></div>
        ${file.published ? `<p class="muted">Published by ${escapeHtml(file.published.authorName)}, ${formatDate(file.published.publishedAt)}: ${escapeHtml(file.published.note)}</p>` : ''}
        ${pending ? `<p class="loyalty-note">Readers do not see the draft yet. Last change: ${escapeHtml(file.draft.description)} (${escapeHtml(file.draft.authorName)}, ${formatDate(file.draft.createdAt)})</p>` : ''}
        <div class="loyalty-actions">
          ${pending ? `<button class="btn small" type="button" data-loyalty-publish="${kind}">Publish v${file.draftVersion}</button>` : ''}
          ${file.publishedVersion ? `<a class="btn small secondary" href="${escapeAttr(file.url)}" target="_blank" rel="noreferrer">${kind === 'html' ? 'Open' : 'Download'}</a>` : ''}
          ${state.canEdit && file.draftVersion ? `<a class="btn small secondary" href="${escapeAttr(versionUrl(file, file.draftVersion, true))}">Download v${file.draftVersion} to edit</a>` : ''}
          ${state.canEdit ? `<button class="btn small${file.draftVersion ? ' secondary' : ''}" type="button" data-loyalty-upload="${kind}">${file.draftVersion ? 'Upload new version' : 'Upload file'}</button>` : ''}
          ${file.publishedVersion || file.draftVersion ? `<button class="btn small ghost" type="button" data-loyalty-history="${kind}">History</button>` : ''}
        </div>
      </div>`;
  }

  function render() {
    if (!state) return '<div class="empty">Could not load MCP LOYALTY. Reload the page.</div>';
    return `
      <div class="loyalty">
        ${state.canEdit ? '' : `<p class="muted">${state.hasEditors ? 'These files are read-only for you. BAs edit and publish them.' : 'Nobody can edit these files yet. An admin sets <code>"loyaltyEditor": true</code> for the BAs in users.json.'}</p>`}
        <div class="loyalty-cards">${fileCard('html')}${fileCard('xlsx')}</div>
      </div>`;
  }

  function open(title, body) {
    dialog.innerHTML = `<div class="modal-head"><h2>${title}</h2><button class="btn secondary" type="button" data-loyalty-close>Close</button></div><div class="modal-body"><div class="dialog-notice"></div>${body}</div>`;
    if (!dialog.open) dialog.showModal();
  }
  const fail = (html) => { dialog.querySelector('.dialog-notice').innerHTML = `<div class="notice error" role="alert">${html}</div>`; };

  async function send(url, body) {
    const form = body instanceof FormData;
    try {
      const response = await fetch(url, { method: 'POST', body: form ? body : JSON.stringify(body), headers: form ? {} : { 'content-type': 'application/json' } });
      const data = await response.json().catch(() => ({}));
      if (data.state) state = data.state;
      return response.ok ? data : { ...data, error: data.error || `The hub answered HTTP ${response.status}` };
    } catch {
      return { error: 'The hub could not be reached. Nothing was saved; try again.' };
    }
  }

  async function refresh() {
    const response = await fetch('/api/loyalty').catch(() => null);
    state = response?.ok ? await response.json() : null;
  }

  function openUpload(kind) {
    const file = state.files[kind];
    open(`Upload ${LABELS[kind]}`, `
      <form data-loyalty-form="upload" data-kind="${kind}">
        <label>File <input type="file" name="file" accept="${ACCEPT[kind]}" required></label>
        ${file.draftVersion ? `<label>Your copy was made from version <input type="number" name="baseVersion" min="1" max="${file.draftVersion}" required></label>
        <p class="muted">Filled in from the file name when you edited a copy downloaded here (…-v${file.draftVersion}). It stops you from overwriting changes made in the meantime.</p>` : '<input type="hidden" name="baseVersion" value="0">'}
        <label>What changed <input name="description" maxlength="300" required></label>
        <div class="modal-actions"><button class="btn">Save draft</button></div>
      </form>`);
  }

  function openPublish(kind) {
    const file = state.files[kind];
    open(`Publish ${LABELS[kind]}`, `
      <form data-loyalty-form="publish" data-kind="${kind}" data-version="${file.draftVersion}">
        <p>Other systems and the fixed link will get <strong>v${file.draftVersion}</strong>${file.publishedVersion ? ` instead of v${file.publishedVersion}` : ''}.</p>
        <label>What changed <input name="note" maxlength="300" required></label>
        <div class="modal-actions"><button class="btn">Publish</button></div>
      </form>`);
  }

  async function openHistory(kind) {
    open(`${LABELS[kind]} history`, '<p class="muted">Loading…</p>');
    const response = await fetch(`/api/loyalty/${kind}/versions`).catch(() => null);
    if (!response?.ok) return fail('Could not load the history.');
    const { versions } = await response.json();
    const file = state.files[kind];
    open(`${LABELS[kind]} history`, `<ul class="cm-list">${versions.map((item, index) => `
      <li class="cm-row"><div class="cm-main"><strong>v${item.version}</strong> <span class="muted">${escapeHtml(item.authorName)}, ${formatDate(item.createdAt)}${item.published ? ' · published' : ''}</span><div class="desc">${escapeHtml(item.description)}</div></div>
      <div class="cm-actions"><a class="link-btn" href="${escapeAttr(versionUrl(file, item.version, true))}">Download</a>${state.canEdit && index > 0 ? `<button class="link-btn" type="button" data-loyalty-restore="${item.version}" data-kind="${kind}" data-base="${versions[0].version}">Restore as draft</button>` : ''}</div></li>`).join('')}</ul>`);
  }

  /** Shows a refused save; on a conflict, with the newer version to start again from. */
  function showProblem(result, kind) {
    const file = kind && state.files[kind];
    fail(escapeHtml(result.error) + (result.code === 'conflict' && file ? ` <a href="${escapeAttr(versionUrl(file, result.currentVersion, true))}">Download v${result.currentVersion}</a>` : ''));
  }

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-loyalty-upload], [data-loyalty-history], [data-loyalty-publish], [data-loyalty-restore], [data-loyalty-close]');
    if (!button) return;
    const { loyaltyUpload, loyaltyHistory, loyaltyRestore, loyaltyPublish, kind, base } = button.dataset;
    if (loyaltyUpload) openUpload(loyaltyUpload);
    else if (loyaltyHistory) await openHistory(loyaltyHistory);
    else if (loyaltyRestore) {
      button.disabled = true;
      const result = await send(`/api/loyalty/${kind}/restore`, { version: Number(loyaltyRestore), baseVersion: Number(base) });
      if (result.error) { button.disabled = false; return showProblem(result, kind); }
      onChange();
      await openHistory(kind);
    } else if (loyaltyPublish) openPublish(loyaltyPublish);
    else dialog.close();
  });

  dialog.addEventListener('change', (event) => {
    if (event.target.name !== 'file') return;
    const base = dialog.querySelector('input[name="baseVersion"][type="number"]');
    if (base) base.value = versionFromFileName(event.target.files[0]?.name) ?? '';
  });

  dialog.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    const submit = form.querySelector('.modal-actions .btn');
    const { kind, version } = form.dataset;
    submit.disabled = true;
    const result = form.dataset.loyaltyForm === 'upload'
      ? await send(`/api/loyalty/${kind}/versions`, new FormData(form))
      : await send(`/api/loyalty/${kind}/publish`, { version: Number(version), note: form.elements.note.value });
    submit.disabled = false;
    if (result.error) {
      showProblem(result, kind);
      await refresh();
    } else dialog.close();
    onChange();
  });

  return { refresh, render };
}
