import { describe, expect, test } from "bun:test";
import { findLogoCandidates, pageSummary } from "../src/ai-web/extract.js";

const AGRIBANK_LIKE = `<!doctype html><html><head>
<title>Agribank - Ngân hàng Nông nghiệp &amp; PTNT</title>
<meta property="og:image" content="/images/share.jpg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="icon" href="/favicon.ico">
<style>.header{background:#AE1C3F;color:#fff} .btn{background-color: rgb(0, 102, 51)}</style>
<script>var x = "<h1>not a heading</h1>";</script>
</head><body>
<header class="header"><a href="/"><img src="/static/img/logo-agribank.png" alt="Agribank"></a>
<img src="/banner.jpg" alt="Khuyến mãi"></header>
<nav><img class="site-logo" src="https://cdn.agribank.com.vn/brand.svg"></nav>
<h1>Agribank Plus</h1><h2>Ngân hàng số</h2>
<p>Ứng dụng   Agribank Plus giúp bạn giao dịch mọi lúc.</p>
<div style="color:#ae1c3f">x</div>
</body></html>`;

describe("findLogoCandidates", () => {
  test("ranks logo images first, then touch icons, og:image and favicons, all absolute", () => {
    const candidates = findLogoCandidates(AGRIBANK_LIKE, "https://www.agribank.com.vn/vn/home");
    expect(candidates.map((c) => c.url)).toEqual([
      "https://www.agribank.com.vn/static/img/logo-agribank.png",
      "https://cdn.agribank.com.vn/brand.svg",
      "https://www.agribank.com.vn/apple-touch-icon.png",
      "https://www.agribank.com.vn/images/share.jpg",
      "https://www.agribank.com.vn/favicon.ico",
    ]);
    expect(candidates[0]).toMatchObject({ kind: "img", alt: "Agribank" });
    expect(candidates.some((c) => c.url.includes("banner"))).toBe(false);
  });
  test("ignores data:/javascript: urls and caps the list", () => {
    const html = `<img src="data:image/png;base64,AAA" alt="logo"><img src="javascript:alert(1)" class="logo">${
      Array.from({ length: 30 }, (_, i) => `<img src="/l${i}.png" alt="logo ${i}">`).join("")}`;
    const candidates = findLogoCandidates(html, "https://x.example/");
    expect(candidates).toHaveLength(10);
    expect(candidates.every((c) => c.url.startsWith("https://x.example/l"))).toBe(true);
  });
});

describe("pageSummary", () => {
  test("title, headings, visible text and CSS colors", () => {
    const summary = pageSummary(AGRIBANK_LIKE, "https://www.agribank.com.vn/");
    expect(summary.title).toBe("Agribank - Ngân hàng Nông nghiệp & PTNT");
    expect(summary.headings).toEqual(["Agribank Plus", "Ngân hàng số"]);
    expect(summary.text).toContain("Ứng dụng Agribank Plus giúp bạn giao dịch mọi lúc.");
    expect(summary.text).not.toContain("not a heading");
    expect(summary.colors[0]).toBe("#ae1c3f");
    expect(summary.colors).toContain("#006633");
    expect(summary.url).toBe("https://www.agribank.com.vn/");
  });
  test("caps the summary at about 6 KB", () => {
    const html = `<p>${"word ".repeat(5000)}</p>`;
    expect(JSON.stringify(pageSummary(html, "https://x.example/")).length).toBeLessThanOrEqual(6 * 1024);
  });
});
