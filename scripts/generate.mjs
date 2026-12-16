#!/usr/bin/env node
// 生成 GitHub 主页 README 的三块内容：终端卡片、链接按钮、贡献热力图。
// 所有数据（用户资料 / 仓库 / 语言 / 提交数 / 贡献日历）每次运行时实时拉取，不写死。
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MONO = "'JetBrains Mono','Cascadia Code','Fira Code',Consolas,'DejaVu Sans Mono',Menlo,monospace";
const SANS = "-apple-system,'Segoe UI','Helvetica Neue',Helvetica,Arial,sans-serif";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const num = (n) => String(Math.round(n * 10) / 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));

// ---------------------------------------------------------------------------
// GitHub 数据拉取
// ---------------------------------------------------------------------------

function createClient(token) {
  async function request(url, init = {}, attempt = 1) {
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "profile-readme-generator",
      ...(init.headers || {}),
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(url, { ...init, headers });
    } catch (err) {
      if (attempt < 3) {
        await sleep(600 * attempt);
        return request(url, init, attempt + 1);
      }
      throw new Error(`网络请求失败 ${url}: ${err.message}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`GitHub API ${res.status} ${url}: ${body.slice(0, 300)}`);
    }
    return res;
  }
  return {
    async json(url) {
      return (await request(url)).json();
    },
    async graphql(query, variables) {
      const res = await request("https://api.github.com/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }),
      });
      const payload = await res.json();
      if (payload.errors?.length) throw new Error(payload.errors.map((e) => e.message).join("; "));
      return payload.data;
    },
  };
}

const CONTRIB_LEVELS = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };

async function fetchContributions(api, username) {
  try {
    const data = await api.graphql(
      `query($login: String!) {
        user(login: $login) {
          contributionsCollection {
            contributionCalendar {
              totalContributions
              weeks { contributionDays { date contributionCount contributionLevel } }
            }
          }
        }
      }`,
      { login: username },
    );
    const cal = data.user?.contributionsCollection?.contributionCalendar;
    if (!cal?.weeks?.length) throw new Error("contributionCalendar 为空");
    return {
      total: cal.totalContributions,
      weeks: cal.weeks.map((w) => ({
        days: w.contributionDays.map((d) => ({
          date: d.date,
          count: d.contributionCount,
          level: CONTRIB_LEVELS[d.contributionLevel] ?? 0,
        })),
      })),
    };
  } catch (err) {
    console.warn(`GraphQL 贡献数据失败（${err.message}），回退到 contributions 页面解析`);
    return scrapeContributions(username);
  }
}

async function scrapeContributions(username, attempt = 1) {
  const url = `https://github.com/users/${encodeURIComponent(username)}/contributions`;
  let html;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "profile-readme-generator", Accept: "text/html" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    html = await res.text();
  } catch (err) {
    if (attempt < 3) {
      await sleep(500 * attempt);
      return scrapeContributions(username, attempt + 1);
    }
    throw new Error(`无法获取贡献数据（GraphQL 与 ${url} 均失败）: ${err.message}`);
  }
  const days = [];
  for (const m of html.matchAll(/<td\b[^>]*>/g)) {
    const tag = m[0];
    const date = /data-date="(\d{4}-\d{2}-\d{2})"/.exec(tag);
    const level = /data-level="(\d)"/.exec(tag);
    if (date && level) days.push({ date: date[1], level: Number(level[1]), count: 0 });
  }
  if (!days.length) throw new Error("贡献页面解析不到 data-date / data-level");
  days.sort((a, b) => a.date.localeCompare(b.date));
  const weeks = [];
  let cur = [];
  for (const d of days) {
    const dow = new Date(`${d.date}T00:00:00Z`).getUTCDay();
    if (dow === 0 && cur.length) {
      weeks.push({ days: cur });
      cur = [];
    }
    cur.push(d);
  }
  if (cur.length) weeks.push({ days: cur });
  const tm = /([\d,]+)\s+contributions?\s+in the last year/.exec(html);
  return { total: tm ? Number(tm[1].replace(/,/g, "")) : 0, weeks };
}

async function gatherData(cfg, token) {
  const api = createClient(token);
  const u = cfg.username;
  const user = await api.json(`https://api.github.com/users/${u}`);
  const allRepos = await api.json(`https://api.github.com/users/${u}/repos?per_page=100&sort=pushed`);
  const repos = allRepos.filter((r) => !r.fork);

  const langBytes = {};
  for (const r of repos.slice(0, 20)) {
    if (!r.languages_url) continue;
    const langs = await api.json(r.languages_url);
    for (const [name, bytes] of Object.entries(langs)) langBytes[name] = (langBytes[name] || 0) + bytes;
  }
  const languages = Object.entries(langBytes)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name]) => name);

  const search = await api.json(`https://api.github.com/search/commits?q=author:${encodeURIComponent(u)}&per_page=1`);
  const contributions = await fetchContributions(api, u);
  const stars = repos.reduce((sum, r) => sum + r.stargazers_count, 0);

  return { user, repos, languages, commits: search.total_count ?? 0, contributions, stars };
}

// ---------------------------------------------------------------------------
// 终端卡片
// ---------------------------------------------------------------------------

function buildDynamic(data, cfg, now) {
  const u = data.user;
  const days = Math.max(0, Math.floor((now - new Date(u.created_at)) / 86400000));
  const site = (cfg.contact.website || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return {
    uptime: `${days} days · since ${u.created_at.slice(0, 10)}`,
    languages: data.languages.join(" · ") || "-",
    contact: [site, `github.com/${cfg.username}`].filter(Boolean).join(" · "),
    stats: [
      `${data.repos.length} repos · ${data.commits} commits · ${data.stars} stars · ${u.followers} followers`,
      `${data.contributions.total} contributions in the last year`,
    ],
  };
}

function buildInfoLines(cfg, dyn) {
  const lines = [];
  for (const row of cfg.terminal.rows) {
    const val = row.dynamic ? dyn[row.dynamic] : row.value;
    const values = Array.isArray(val) ? val : [val];
    values.forEach((value, i) => lines.push({ key: i === 0 ? row.key : null, value: String(value) }));
  }
  return lines;
}

function renderTerminal(cfg, dots, infoLines) {
  const T = cfg.theme;
  const W = 960, H = 420, BAR = 36;
  const cell = 7;
  const gw = dots.cols * cell, gh = dots.rows * cell;
  const gx = 28, gy = BAR + Math.round((H - BAR - gh) / 2);

  const byColor = new Map();
  for (let r = 0; r < dots.rows; r++) {
    for (let c = 0; c < dots.cols; c++) {
      const v = dots.grid[r][c];
      if (v < 0 || dots.palette[v] === undefined) continue;
      if (!byColor.has(v)) byColor.set(v, []);
      byColor.get(v).push([gx + (c + 0.5) * cell, gy + (r + 0.5) * cell]);
    }
  }
  let dotsSvg = "";
  for (const [idx, pts] of byColor) {
    dotsSvg += `<g fill="${esc(dots.palette[idx])}">`;
    for (const [x, y] of pts) dotsSvg += `<circle cx="${num(x)}" cy="${num(y)}" r="2.5"/>`;
    dotsSvg += `</g>`;
  }

  const X = 408;
  const fontSize = 13.5;
  const lineH = 24;
  const V = 14; // 值统一从第 14 列开始
  const blockH = 24 + infoLines.length * lineH;
  const top = BAR + (H - BAR - blockH) / 2 - 6;
  const headY = Math.round(top + 16);
  const sepY = headY + 11;
  const rowsTop = sepY + 28;

  let rowsSvg = "";
  infoLines.forEach((ln, i) => {
    const y = rowsTop + i * lineH;
    if (ln.key) {
      const dotCount = Math.max(2, V - 2 - ln.key.length);
      const leader = " " + ".".repeat(dotCount) + " ";
      rowsSvg += `<text x="${X}" y="${y}" font-family="${MONO}" font-size="${fontSize}" xml:space="preserve"><tspan fill="${T.accent}">${esc(ln.key)}</tspan><tspan fill="${T.dimmer}">${leader}</tspan><tspan fill="${T.text}">${esc(ln.value)}</tspan></text>\n  `;
    } else {
      rowsSvg += `<text x="${X}" y="${y}" font-family="${MONO}" font-size="${fontSize}" fill="${T.text}" xml:space="preserve">${" ".repeat(V)}${esc(ln.value)}</text>\n  `;
    }
  });

  const promptY = H - 28;
  const prompt = cfg.terminal.prompt;
  const colon = prompt.indexOf(":");
  const hostPart = colon >= 0 ? prompt.slice(0, colon) : prompt;
  const restPart = colon >= 0 ? prompt.slice(colon) : "";
  const cursorX = X + prompt.length * fontSize * 0.6;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(cfg.terminal.windowTitle)}">
  <defs>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${T.accent}" stop-opacity="0.18"/>
      <stop offset="65%" stop-color="${T.accent}" stop-opacity="0.05"/>
      <stop offset="100%" stop-color="${T.accent}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="14" fill="${T.bg}" stroke="${T.panelBorder}" stroke-width="1.5"/>
  <line x1="1" y1="${BAR}" x2="${W - 1}" y2="${BAR}" stroke="${T.line}"/>
  <circle cx="24" cy="18" r="5.5" fill="${T.red}"/>
  <circle cx="43" cy="18" r="5.5" fill="${T.yellow}"/>
  <circle cx="62" cy="18" r="5.5" fill="${T.green}"/>
  <text x="${W / 2}" y="22" text-anchor="middle" font-family="${MONO}" font-size="11.5" fill="${T.dim}" letter-spacing="0.4">${esc(cfg.terminal.windowTitle)}</text>
  <ellipse cx="${num(gx + gw / 2)}" cy="${num(gy + gh / 2)}" rx="${num(gw * 0.62)}" ry="${num(gh * 0.62)}" fill="url(#glow)"/>
  ${dotsSvg}
  <text x="${X}" y="${headY}" font-family="${MONO}" font-size="15" font-weight="700"><tspan fill="${T.accent}">${esc(cfg.terminal.host)}</tspan><tspan fill="${T.dim}" font-size="12" font-weight="400">  ~/profile</tspan></text>
  <line x1="${X}" y1="${sepY}" x2="${num(X + 64 * fontSize * 0.6)}" y2="${sepY}" stroke="${T.line}"/>
  ${rowsSvg}<text x="${X}" y="${promptY}" font-family="${MONO}" font-size="${fontSize}" xml:space="preserve"><tspan fill="${T.green}">${esc(hostPart)}</tspan><tspan fill="${T.dim}">${esc(restPart.slice(0, 1))}</tspan><tspan fill="${T.accent2}">${esc(restPart.slice(1))}</tspan></text>
  <rect x="${num(cursorX)}" y="${promptY - 12}" width="8" height="15" rx="1" fill="${T.text}" opacity="0.85"/>
</svg>
`;
}

// ---------------------------------------------------------------------------
// 贡献热力图
// ---------------------------------------------------------------------------

function renderHeatmap(cfg, contributions) {
  const T = cfg.theme;
  const levels = cfg.heatmap.levels;
  const W = 960, H = 208;
  const weeks = contributions.weeks;
  const cell = 11, gap = 3, step = cell + gap;
  const gridW = weeks.length * step - gap;
  const left = Math.round((W - gridW) / 2) + 6;
  const top = 66;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  let cellsSvg = "";
  weeks.forEach((w, i) => {
    for (const d of w.days) {
      const dow = new Date(`${d.date}T00:00:00Z`).getUTCDay();
      const x = left + i * step;
      const y = top + dow * step;
      cellsSvg += `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2.5" fill="${esc(levels[d.level] ?? levels[0])}"/>`;
    }
  });

  let monthSvg = "";
  let lastMonth = -1;
  weeks.forEach((w, i) => {
    const dt = new Date(`${w.days[0].date}T00:00:00Z`);
    const m = dt.getUTCMonth();
    if (m !== lastMonth && dt.getUTCDate() <= 7) {
      lastMonth = m;
      monthSvg += `<text x="${left + i * step}" y="${top - 9}" font-family="${SANS}" font-size="10" fill="${T.dim}">${months[m]}</text>`;
    }
  });

  let wdSvg = "";
  for (const [row, name] of [[1, "Mon"], [3, "Wed"], [5, "Fri"]]) {
    wdSvg += `<text x="${left - 8}" y="${top + row * step + 9}" text-anchor="end" font-family="${SANS}" font-size="10" fill="${T.dim}">${name}</text>`;
  }

  const legendY = H - 22;
  const lessW = 26;
  const legendW = lessW + 6 + levels.length * step - gap + 6 + 30;
  const lx = left + gridW - legendW;
  let legendSvg = `<text x="${lx}" y="${legendY + 9}" font-family="${SANS}" font-size="10" fill="${T.dim}">Less</text>`;
  levels.forEach((lvl, i) => {
    legendSvg += `<rect x="${lx + lessW + 6 + i * step}" y="${legendY}" width="${cell}" height="${cell}" rx="2.5" fill="${esc(lvl)}"/>`;
  });
  legendSvg += `<text x="${lx + lessW + 6 + levels.length * step - gap + 6}" y="${legendY + 9}" font-family="${SANS}" font-size="10" fill="${T.dim}">More</text>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${contributions.total} contributions in the last year">
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="14" fill="${T.bg}" stroke="${T.panelBorder}" stroke-width="1.5"/>
  <text x="32" y="32" font-family="${SANS}" font-size="14" font-weight="600" fill="${T.bright}">${contributions.total} ${esc(cfg.heatmap.title)}</text>
  <text x="${W - 30}" y="32" text-anchor="end" font-family="${MONO}" font-size="12" fill="${T.dim}">@${esc(cfg.username)}</text>
  ${monthSvg}
  ${wdSvg}
  ${cellsSvg}
  ${legendSvg}
</svg>
`;
}

// ---------------------------------------------------------------------------
// 链接按钮
// ---------------------------------------------------------------------------

const ICONS = {
  globe: (c) => `<g fill="none" stroke="${c}" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><ellipse cx="8" cy="8" rx="2.6" ry="6"/><path d="M2.4 6h11.2M2.4 10h11.2"/></g>`,
  code: (c) => `<g fill="none" stroke="${c}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.6 4.4 2.2 8l3.4 3.6M10.4 4.4 13.8 8l-3.4 3.6M9.1 3.3 6.9 12.7"/></g>`,
  mail: (c) => `<g fill="none" stroke="${c}" stroke-width="1.4" stroke-linejoin="round"><rect x="1.8" y="3.2" width="12.4" height="9.6" rx="1.6"/><path d="m2.5 4.4 5.5 4.3 5.5-4.3"/></g>`,
  github: (c) => `<path fill="${c}" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/>`,
};

function renderButton(cfg, btn) {
  const T = cfg.theme;
  const H = 40, padX = 17, icon = 16, gap = 9;
  const fontSize = 12.5, tracking = 1.2;
  const textW = Math.ceil(btn.label.length * (fontSize * 0.68 + tracking)) + 2;
  const W = padX * 2 + icon + gap + textW;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(btn.label)}">
  <rect x="0.75" y="0.75" width="${W - 1.5}" height="${H - 1.5}" rx="10" fill="${T.panel}" stroke="${T.panelBorder}" stroke-width="1.5"/>
  <g transform="translate(${padX}, 12)">${(ICONS[btn.icon] || ICONS.globe)(T.accent)}</g>
  <text x="${padX + icon + gap}" y="25.5" font-family="${SANS}" font-size="${fontSize}" font-weight="600" letter-spacing="${tracking}" fill="${T.bright}">${esc(btn.label)}</text>
</svg>
`;
}

// ---------------------------------------------------------------------------
// 组装输出
// ---------------------------------------------------------------------------

async function writeAll(cfg, data) {
  const now = new Date();
  const dyn = buildDynamic(data, cfg, now);
  const infoLines = buildInfoLines(cfg, dyn);
  const dots = await readJson(path.join(ROOT, "assets", "dots.json"));

  const svgs = new Map();
  svgs.set("terminal.svg", renderTerminal(cfg, dots, infoLines));
  svgs.set("heatmap.svg", renderHeatmap(cfg, data.contributions));
  for (const btn of cfg.buttons) svgs.set(`btn-${btn.id}.svg`, renderButton(cfg, btn));

  // camo 按 URL 缓存图片，带内容哈希作为版本号，内容变了才失效
  const refs = new Map();
  for (const [name, content] of svgs) {
    const hash = createHash("sha256").update(content).digest("hex").slice(0, 8);
    refs.set(name, `assets/${name}?v=${hash}`);
  }

  const buttonsMd = cfg.buttons
    .map((b) => `  <a href="${esc(b.href)}"><img src="${refs.get(`btn-${b.id}.svg`)}" alt="${esc(b.label)}" height="40" /></a>`)
    .join("\n  &nbsp;\n");

  const readme = `<p align="center">
  <img src="${refs.get("terminal.svg")}" alt="${esc(cfg.terminal.host)} terminal card" width="960" />
</p>

<p align="center">
${buttonsMd}
</p>

<p align="center">
  <img src="${refs.get("heatmap.svg")}" alt="${data.contributions.total} contributions in the last year" width="960" />
</p>
`;

  const assetsDir = path.join(ROOT, "assets");
  await mkdir(assetsDir, { recursive: true });
  for (const [name, content] of svgs) await writeFile(path.join(assetsDir, name), content, "utf8");
  await writeFile(path.join(ROOT, "README.md"), readme, "utf8");
  return { dyn, refs };
}

async function main() {
  const cfg = await readJson(path.join(ROOT, "profile.config.json"));
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
  if (!token) console.warn("未设置 GITHUB_TOKEN / GH_TOKEN，使用未认证请求（速率受限）");

  const data = await gatherData(cfg, token);
  const { refs } = await writeAll(cfg, data);

  console.log(`用户 ${data.user.login} · ${data.repos.length} 仓库 · ${data.commits} 提交 · 年度贡献 ${data.contributions.total}`);
  console.log(`语言: ${data.languages.join(", ")}`);
  console.log(`提交数: ${data.stars} stars · ${data.user.followers} followers`);
  for (const [, ref] of refs) console.log(`  ${ref}`);
}

main().catch((err) => {
  console.error(`生成失败: ${err.message}`);
  process.exit(1);
});
