// Pieces of the drawing and design pages' top bar, shared so both pages look the same.
import React from "react";

/** "‹  Category / Title": back to the hub, the category, then the file's title (owner in the tooltip). */
export function Crumbs({ slide }) {
  const hubHref = `/#${encodeURIComponent(slide.categoryId)}`;
  return (
    <>
      <a className="hh-back" href={hubHref} title="Back to the hub" aria-label="Back to the hub">‹</a>
      <nav className="hh-crumbs" aria-label="Breadcrumb">
        <a className="hh-crumb-cat" href={hubHref}>{slide.categoryName}</a>
        <span className="hh-crumb-sep" aria-hidden="true">/</span>
        <strong className="hh-crumb-title" title={`${slide.title} · owner ${slide.ownerName}`}>{slide.title}</strong>
      </nav>
    </>
  );
}

/** The latest saved version; opens the History panel. */
export function VersionChip({ version, open, onClick }) {
  return (
    <button
      type="button"
      className={`hh-version${open ? " active" : ""}`}
      onClick={onClick}
      aria-expanded={open}
      aria-label={`Version ${version}: open History`}
      title="Version history"
    >
      v{version}<span className="hh-caret" aria-hidden="true">▾</span>
    </button>
  );
}

/** Download the latest saved version, as an icon button. */
export function DownloadButton({ href, title }) {
  return (
    <a className="hh-icon-btn" href={href} title={title} aria-label="Download">
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 4v11" /><path d="m7 10 5 5 5-5" /><path d="M5 20h14" />
      </svg>
    </a>
  );
}

export function RightPanelToggle({ hidden, onClick }) {
  const label = hidden ? "Show right panel" : "Hide right panel";
  return (
    <button type="button" className="hh-icon-btn" onClick={onClick} title={label} aria-label={label} aria-pressed={hidden}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M15 4v16" />
        {!hidden && <path d="M17.5 9v6" />}
      </svg>
    </button>
  );
}
