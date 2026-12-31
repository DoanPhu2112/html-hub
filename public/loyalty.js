// The MCP LOYALTY panel on the hub home page: fixed links for readers; upload, history and publish for BAs.

export const LOYALTY_CATEGORY_ID = 'mcp-loyalty';
export const LOYALTY_FILE_IDS = ['mcp-loyalty-admin', 'mcp-loyalty-customer', 'mcp-loyalty-xlsx'];

/** "mcp-loyalty-v5 (1).xlsx" -> 5: the version a copy downloaded here was made from; null for any other name. */
export function versionFromFileName(name) {
  const match = /^mcp-loyalty(?:-admin|-customer)?-v(\d{1,9})(?:\s*\(\d+\))?\.[a-z]+$/i.exec(String(name || ''));
  return match ? Number(match[1]) : null;
}

/** Date and time in the reader's time zone. The hub stores UTC as "2026-12-30 07:05:00", without saying so. */
export function formatTime(value) {
  const text = String(value);
  const date = new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(text) ? `${text.replace(' ', 'T')}Z` : text);
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}

export function createLoyaltyPanel({ escapeHtml, escapeAttr, onChange }) {
  let state = null;
  const dialog = document.createElement('dialog');
  dialog.id = 'loyaltyDialog';
  document.body.appendChild(dialog);

  const absolute = (url) => new URL(url, location.href).href;
  const versionUrl = (file, version, download = false) => `${file.url}?version=${version}${download ? '&download=1' : ''}`;
  /** A page that shows this version in the browser; a BA can open drafts too. */
  const viewUrl = (file, version) => versionUrl(file, version) + (file.extension === '.xlsx' ? '&view=1' : '');
  /** The fixed link: always the latest published version, so an address copied from that page stays valid. */
  const latestUrl = (file) => file.url + (file.extension === '.xlsx' ? '?view=1' : '');
  const viewLink = (file, version, text, className, href = viewUrl(file, version)) => `<a class="${className}" href="${escapeAttr(href)}" target="_blank" rel="noreferrer">${text}</a>`;

  const icon = (paths) => `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const ICONS = {
    copy: icon('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-1.5a1.5 1.5 0 0 0-1.5-1.5h-5a1.5 1.5 0 0 0-1.5 1.5v5a1.5 1.5 0 0 0 1.5 1.5h1.5"/>'),
    upload: icon('<path d="M8 10.5v-8M4.75 5.5 8 2.25l3.25 3.25M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2"/>'),
  };

  /** One version with what can be done with it. */
  function versionRow(file, version, { label, className, info, hint = '', href }) {
    return `
      <li class="loyalty-version">
        <div class="loyalty-version-main"><strong>v${version}</strong> <span class="loyalty-pill ${className}">${label}</span>
          <div class="muted">${info}</div>${hint}</div>
        <div class="loyalty-version-actions">${viewLink(file, version, 'View', 'link-btn', href)}<a class="link-btn" href="${escapeAttr(versionUrl(file, version, true))}">Download</a></div>
      </li>`;
  }

  const cardTop = (file, type) => `
        <div class="loyalty-card-head"><span class="loyalty-type">${type}</span><h3>${escapeHtml(file.label)}</h3></div>
        <div class="loyalty-link"><code title="${escapeAttr(absolute(file.url))}">${escapeHtml(new URL(absolute(file.url)).pathname)}</code><button type="button" data-copy="${escapeAttr(file.url)}" title="Copy the fixed link" aria-label="Copy the link of ${escapeAttr(file.label)}">${ICONS.copy}Copy</button></div>`;

  /** The Excel file while it is a Google Sheet: no drafts, everyone always gets the Sheet as it is now. */
  function sheetCard(kind, file) {
    const { url, authorName, connectedAt } = file.googleSheet;
    return `
      <div class="loyalty-card">${cardTop(file, 'SHEET')}
        <ul class="loyalty-versions"><li class="loyalty-version">
          <div class="loyalty-version-main"><strong>Google Sheet</strong> <span class="loyalty-pill published">Live</span>
            <div class="muted">Connected by ${escapeHtml(authorName)}, ${formatTime(connectedAt)}</div>
            <div class="loyalty-note">Every change reaches readers at once</div>
            ${state.canEdit ? '<div class="muted">To edit with Claude, add the Google Sheets connector. The hub connector only reads it.</div>' : ''}</div>
          <div class="loyalty-version-actions"><a class="link-btn" href="${escapeAttr(file.url)}?view=1" target="_blank" rel="noreferrer">${state.canEdit ? 'Edit' : 'View'}</a><a class="link-btn" href="${escapeAttr(url)}" target="_blank" rel="noreferrer">Google</a></div>
        </li></ul>
        <div class="loyalty-actions loyalty-foot">
          ${state.canEdit ? `<button class="btn small secondary" type="button" data-loyalty-sheet="${kind}">Change or disconnect</button>` : ''}
          ${file.publishedVersion || file.draftVersion ? `<button class="link-btn loyalty-history" type="button" data-loyalty-history="${kind}">History</button>` : ''}
        </div>
      </div>`;
  }

  function fileCard(kind) {
    const file = state.files[kind];
    if (file.googleSheet) return sheetCard(kind, file);
    const pending = state.canEdit && (file.draftVersion ?? null) !== file.publishedVersion;
    const by = (name, date, note) => `${escapeHtml(name)}, ${formatTime(date)}${note ? `: ${escapeHtml(note)}` : ''}`;
    const rows = [
      pending ? versionRow(file, file.draftVersion, { label: 'Draft', className: 'draft', info: by(file.draft.authorName, file.draft.createdAt), hint: '<div class="loyalty-note">Readers do not see it yet</div>' }) : '',
      file.published ? versionRow(file, file.publishedVersion, { label: 'Published', className: 'published', href: latestUrl(file), info: by(file.published.authorName, file.published.publishedAt, file.published.note) }) : '',
    ].join('');
    const hasFile = Boolean(rows);
    return `
      <div class="loyalty-card">${cardTop(file, file.extension === '.xlsx' ? 'XLSX' : 'HTML')}
        ${hasFile ? `<ul class="loyalty-versions">${rows}</ul>` : `<p class="loyalty-empty">${state.canEdit ? 'No file yet' : 'Not published yet'}</p>`}
        ${state.canEdit || hasFile ? `<div class="loyalty-actions loyalty-foot">
          ${pending ? `<button class="btn small" type="button" data-loyalty-publish="${kind}">Publish v${file.draftVersion}</button>` : ''}
          ${state.canEdit ? `<button class="btn small${file.draftVersion ? ' secondary' : ''}" type="button" data-loyalty-upload="${kind}">${ICONS.upload}${file.draftVersion ? 'New version' : 'Upload file'}</button>` : ''}
          ${state.canEdit && kind === 'xlsx' ? `<button class="btn small secondary" type="button" data-loyalty-sheet="${kind}">Use Google Sheet</button>` : ''}
          ${hasFile ? `<button class="link-btn loyalty-history" type="button" data-loyalty-history="${kind}">History</button>` : ''}
        </div>` : ''}
      </div>`;
  }

  function render() {
    if (!state) return '<div class="empty">Could not load MCP LOYALTY. Reload the page.</div>';
    return `
      <div class="loyalty">
        ${state.canEdit ? '' : `<p class="muted">${state.hasEditors ? 'These files are read-only for you. BAs edit and publish them.' : 'Nobody can edit these files yet. An admin sets <code>"loyaltyEditor": true</code> for the BAs in users.json.'}</p>`}
        <div class="loyalty-cards">${Object.keys(state.files).map(fileCard).join('')}</div>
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
    open(`Upload ${escapeHtml(state.files[kind].label)}`, `
      <form data-loyalty-form="upload" data-kind="${kind}">
        <label>File <input type="file" name="file" accept="${file.extension === '.xlsx' ? '.xlsx' : '.html,.htm'}" required></label>
        <input type="hidden" name="baseVersion" value="${file.draftVersion || 0}">
        ${file.draftVersion ? `<p class="muted">This will be saved as v${file.draftVersion + 1}. The latest is v${file.draftVersion} (${escapeHtml(file.draft.authorName)}, ${formatTime(file.draft.createdAt)}); it stays in the history.</p>` : ''}
        <div class="modal-actions"><button class="btn">Save draft</button></div>
      </form>`);
  }

  function openSheet(kind) {
    const file = state.files[kind];
    const current = file.googleSheet;
    open(current ? 'Google Sheet' : 'Use a Google Sheet', `
      <form data-loyalty-form="sheet" data-kind="${kind}">
        <label>Google Sheets link <input type="url" name="url" required placeholder="https://docs.google.com/spreadsheets/d/..." value="${escapeAttr(current?.url ?? '')}"></label>
        <p class="muted">In Google Sheets choose Share, then "Anyone with the link" as Viewer, so that agents and other systems can read it. Anyone who gets the Google link can then read the Sheet, also outside the team.</p>
        <p class="muted">The hub link stays the same. There are no drafts: readers get every change at once. Claude changes the Sheet through the Google Sheets connector, no longer through the hub.</p>
        <div class="modal-actions">
          ${current ? `<button class="btn secondary" type="button" data-loyalty-disconnect="${kind}">Disconnect</button>` : ''}
          <button class="btn">${current ? 'Save' : 'Connect'}</button></div>
        ${current ? `<p class="muted">After disconnecting, the hub link gives ${file.publishedVersion ? `the published v${file.publishedVersion}` : 'nothing until a version is published'}. The Sheet itself is not deleted.</p>` : ''}
      </form>`);
  }

  function openPublish(kind) {
    const file = state.files[kind];
    open(`Publish ${escapeHtml(state.files[kind].label)}`, `
      <form data-loyalty-form="publish" data-kind="${kind}" data-version="${file.draftVersion}">
        <p>Other systems and the fixed link will get <strong>v${file.draftVersion}</strong>${file.publishedVersion ? ` instead of v${file.publishedVersion}` : ''}. ${viewLink(file, file.draftVersion, `View v${file.draftVersion} first`, 'link-btn')}</p>
        <div class="modal-actions"><button class="btn">Publish</button></div>
      </form>`);
  }

  async function openHistory(kind) {
    open(`${escapeHtml(state.files[kind].label)} history`, '<p class="muted">Loading…</p>');
    const response = await fetch(`/api/loyalty/${kind}/versions`).catch(() => null);
    if (!response?.ok) return fail('Could not load the history.');
    const { versions } = await response.json();
    const file = state.files[kind];
    open(`${escapeHtml(file.label)} history`, `<ul class="cm-list">${versions.map((item, index) => {
      const pill = item.version === file.publishedVersion ? '<span class="loyalty-pill published">Published</span>'
        : item.published ? '<span class="loyalty-pill">Published before</span>'
          : index === 0 ? '<span class="loyalty-pill draft">Draft</span>' : '';
      return `
      <li class="cm-row loyalty-history-row"><div class="cm-main"><strong>v${item.version}</strong> ${pill}
        <div class="desc muted">${escapeHtml(item.authorName)}, ${formatTime(item.createdAt)}</div>
        ${item.description === 'New version' ? '' : `<div class="desc">${escapeHtml(item.description)}</div>`}</div>
      <div class="cm-actions">${viewLink(file, item.version, 'View', 'link-btn')}<a class="link-btn" href="${escapeAttr(versionUrl(file, item.version, true))}">Download</a>${state.canEdit && index > 0 && !file.googleSheet ? `<button class="link-btn" type="button" data-loyalty-restore="${item.version}" data-kind="${kind}" data-base="${versions[0].version}">Restore as draft</button>` : ''}</div></li>`;
    }).join('')}</ul>`);
  }

  /** Shows a refused save; on a conflict, with the newer version to start again from. */
  function showProblem(result, kind) {
    const file = kind && state.files[kind];
    if (result.code === 'conflict' && dialog.querySelector('[data-loyalty-form="upload"]')) {
      // Older versions are kept, so a BA who knows about the newer one may still save on top of it.
      return fail(`Not saved yet: v${result.currentVersion} is newer than the version your file is based on, and your file may not have its changes.
        <div class="loyalty-actions"><a class="btn small secondary" href="${escapeAttr(viewUrl(file, result.currentVersion))}" target="_blank" rel="noreferrer">View v${result.currentVersion}</a>
        <button class="btn small" type="button" data-loyalty-save-anyway="${result.currentVersion}">Save as v${result.currentVersion + 1} anyway</button></div>`);
    }
    fail(escapeHtml(result.error) + (result.code === 'conflict' && file ? ` <a href="${escapeAttr(versionUrl(file, result.currentVersion, true))}">Download v${result.currentVersion}</a>` : ''));
  }

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-loyalty-upload], [data-loyalty-history], [data-loyalty-publish], [data-loyalty-restore], [data-loyalty-save-anyway], [data-loyalty-sheet], [data-loyalty-disconnect], [data-loyalty-close]');
    if (!button) return;
    const { loyaltyUpload, loyaltyHistory, loyaltyRestore, loyaltyPublish, loyaltySaveAnyway, loyaltySheet, loyaltyDisconnect, kind, base } = button.dataset;
    if (loyaltySheet) openSheet(loyaltySheet);
    else if (loyaltyDisconnect) {
      button.disabled = true;
      const result = await send(`/api/loyalty/${loyaltyDisconnect}/sheet`, { url: null });
      button.disabled = false;
      if (result.error) return fail(escapeHtml(result.error));
      dialog.close();
      onChange();
    } else if (loyaltyUpload) openUpload(loyaltyUpload);
    else if (loyaltyHistory) await openHistory(loyaltyHistory);
    else if (loyaltyRestore) {
      button.disabled = true;
      const result = await send(`/api/loyalty/${kind}/restore`, { version: Number(loyaltyRestore), baseVersion: Number(base) });
      if (result.error) { button.disabled = false; return showProblem(result, kind); }
      onChange();
      await openHistory(kind);
    } else if (loyaltySaveAnyway) {
      const form = dialog.querySelector('form');
      form.elements.baseVersion.value = loyaltySaveAnyway;
      form.requestSubmit();
    } else if (loyaltyPublish) openPublish(loyaltyPublish);
    else dialog.close();
  });

  dialog.addEventListener('change', (event) => {
    if (event.target.name !== 'file') return;
    const name = event.target.files[0]?.name ?? '';
    const { fileId, draftVersion } = state.files[event.target.form.dataset.kind];
    // Downloaded copies are named after their file, so a mix-up of the two designs shows right away.
    const other = Object.values(state.files).find((file) => file.fileId !== fileId && name.toLowerCase().startsWith(file.fileId));
    if (other) fail(`This is a copy of the ${escapeHtml(other.label)}. Upload it there instead.`);
    else dialog.querySelector('.dialog-notice').innerHTML = '';
    // Without a version in its name, the file is taken as a change of the latest version shown in the dialog.
    event.target.form.elements.baseVersion.value = versionFromFileName(name) ?? (draftVersion || 0);
  });

  dialog.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    const submit = form.querySelector('.modal-actions .btn:not([type="button"])');
    const { kind, version } = form.dataset;
    submit.disabled = true;
    const result = form.dataset.loyaltyForm === 'upload'
      ? await send(`/api/loyalty/${kind}/versions`, new FormData(form))
      : form.dataset.loyaltyForm === 'sheet' ? await send(`/api/loyalty/${kind}/sheet`, { url: form.elements.url.value })
      : await send(`/api/loyalty/${kind}/publish`, { version: Number(version) });
    submit.disabled = false;
    if (result.error) {
      showProblem(result, kind);
      await refresh();
    } else if (result.unchanged) fail(`Nothing new to save: this file is identical to v${result.version}.`);
    else dialog.close();
    onChange();
  });

  return { refresh, render };
}
