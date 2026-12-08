import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const css = readFileSync(path.join(import.meta.dir, "..", "public", "theme.css"), "utf8");
const token = (name) => {
  const value = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,6})`))?.[1];
  if (!value) throw new Error(`no --${name} in theme.css`);
  return value;
};
const luminance = (hex) => {
  const full = hex.length === 4 ? `#${[...hex.slice(1)].map((c) => c + c).join("")}` : hex;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(full.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// WCAG AA for normal-size text: 4.5:1. Every pair below is small text somewhere on the site.
describe("theme contrast (WCAG AA, small text)", () => {
  const pairs = [
    ["white on filled buttons", "#ffffff", "accent"],
    ["white on filled buttons (hover)", "#ffffff", "accent-hover"],
    ["muted text on the page", "muted", "bg"],
    ["muted text on white", "muted", "surface"],
    ["muted text on table headers and dialog heads", "muted", "surface-2"],
    ["links on the page", "accent-text", "bg"],
    ["links on white", "accent-text", "surface"],
    ["selected items", "accent-text", "accent-soft"],
    ["body text on the page", "text", "bg"],
  ];
  const color = (value) => (value.startsWith("#") ? value : token(value));
  for (const [label, fg, bg] of pairs) {
    test(`${label}: ${fg} on ${bg} ≥ 4.5`, () => {
      expect(contrast(color(fg), color(bg))).toBeGreaterThanOrEqual(4.5);
    });
  }
});
