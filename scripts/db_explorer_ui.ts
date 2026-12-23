export function buildDashboardHtml(opts: { authEnabled: boolean; authed: boolean }): string {
  const initialState = JSON.stringify({
    authEnabled: opts.authEnabled,
    authed: opts.authed,
  });

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>agy-swing Control Center</title>
<meta name="theme-color" content="#0b1110" />
<meta property="og:title" content="agy-swing Control Center" />
<meta property="og:image" content="/assets/brand-logo.png" />
<link rel="icon" type="image/png" href="/assets/brand-logo-192.png" />
<link rel="shortcut icon" href="/favicon.ico" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<link rel="manifest" href="/manifest.json" />
<style>
  /* agy-swing Brand Theme (extracted from assets/brand-logo.png: Emerald · Teal · Amber · Stone) */
  :root, html[data-theme="dark"] {
    --background: #0b1110;
    --sidebar-bg: #0f1715;
    --card: #121b19;
    --card-elev: #16221f;
    --muted: #182522;
    --accent: #1d2f2b;
    --border: #223531;
    --border-strong: #2f4a44;
    --foreground: #f2f7f5;
    --muted-foreground: #94a8a3;
    --primary: #22c55e;
    --primary-fg: #05160c;
    --code-bg: #070d0c;
    --code-fg: #d6ece5;
    --header-bg: rgba(11, 17, 16, 0.9);
    --row-hover: rgba(34, 197, 94, 0.05);
    --emerald: #22c55e;
    --emerald-fg: #4ade80;
    --emerald-bg: rgba(34, 197, 94, 0.13);
    --emerald-border: rgba(34, 197, 94, 0.38);
    --amber: #f5b041;
    --amber-fg: #f8c462;
    --amber-bg: rgba(245, 176, 65, 0.13);
    --amber-border: rgba(245, 176, 65, 0.4);
    --red: #ef4444;
    --red-fg: #f87171;
    --red-bg: rgba(239, 68, 68, 0.13);
    --red-border: rgba(239, 68, 68, 0.38);
    --blue: #14b8a6;
    --blue-fg: #2dd4bf;
    --blue-bg: rgba(20, 184, 166, 0.14);
    --blue-border: rgba(20, 184, 166, 0.4);
    --violet-fg: #f8c462;
    --violet-bg: rgba(245, 176, 65, 0.13);
    --violet-border: rgba(245, 176, 65, 0.42);
    --shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
  }
  html[data-theme="light"] {
    --background: #f2f1ec;
    --sidebar-bg: #faf9f6;
    --card: #ffffff;
    --card-elev: #ffffff;
    --muted: #eceae3;
    --accent: #e2f1ec;
    --border: #dddad0;
    --border-strong: #c8c4b8;
    --foreground: #10201d;
    --muted-foreground: #4c625c;
    --primary: #0f766e;
    --primary-fg: #ffffff;
    --code-bg: #10201d;
    --code-fg: #e7f5f0;
    --header-bg: rgba(250, 249, 246, 0.92);
    --row-hover: rgba(15, 118, 110, 0.045);
    --emerald: #16a34a;
    --emerald-fg: #15803d;
    --emerald-bg: rgba(34, 197, 94, 0.12);
    --emerald-border: rgba(22, 163, 74, 0.4);
    --amber: #d97706;
    --amber-fg: #b45309;
    --amber-bg: rgba(245, 176, 65, 0.18);
    --amber-border: rgba(217, 119, 6, 0.42);
    --red: #dc2626;
    --red-fg: #b91c1c;
    --red-bg: rgba(239, 68, 68, 0.1);
    --red-border: rgba(220, 38, 38, 0.38);
    --blue: #0f766e;
    --blue-fg: #0f766e;
    --blue-bg: rgba(15, 118, 110, 0.1);
    --blue-border: rgba(15, 118, 110, 0.36);
    --violet-fg: #b45309;
    --violet-bg: rgba(245, 176, 65, 0.17);
    --violet-border: rgba(217, 119, 6, 0.42);
    --shadow: 0 10px 28px rgba(16, 32, 29, 0.1);
  }
  :root {
    --radius: 8px;
    --sidebar-w: 224px;
    --sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }

  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; min-height: 100%;
    background: var(--background); color: var(--foreground);
    font-family: var(--sans); font-size: 13px; line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }

  /* App Frame: Left Sidebar + Main */
  .app { display: flex; min-height: 100vh; }
  .sidebar {
    width: var(--sidebar-w); flex-shrink: 0;
    background: var(--sidebar-bg); border-right: 1px solid var(--border);
    display: flex; flex-direction: column; padding: 12px 10px; gap: 14px;
    position: sticky; top: 0; height: 100vh; overflow-y: auto; z-index: 40;
  }
  .sidebar-brand { display: flex; align-items: center; gap: 9px; padding: 4px 6px 10px; border-bottom: 1px solid var(--border); }
  .logo {
    width: 34px; height: 34px; border-radius: 9px; flex-shrink: 0;
    object-fit: contain; background: var(--card-elev); padding: 2px;
    border: 1.5px solid var(--amber-border);
    box-shadow: 0 0 0 1px var(--emerald-border);
  }
  .login-logo {
    width: 58px; height: 58px; border-radius: 14px;
    object-fit: contain; background: var(--card-elev); padding: 4px;
    border: 1.5px solid var(--amber-border); box-shadow: 0 4px 16px rgba(34, 197, 94, 0.22);
    display: block; margin: 0 auto 12px;
  }
  .brand-title { font-weight: 700; font-size: 14px; letter-spacing: -0.02em; }
  .brand-sub { font-size: 11px; color: var(--muted-foreground); }
  .nav-group { display: flex; flex-direction: column; gap: 3px; }
  .nav-group-label {
    font-size: 10.5px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase;
    color: var(--muted-foreground); padding: 4px 8px 3px; display: flex; align-items: center; gap: 6px;
  }
  .nav-btn {
    width: 100%; justify-content: space-between; padding: 8px 10px; border: 1px solid transparent;
    border-radius: 7px; background: transparent; color: var(--muted-foreground); font-size: 12.5px; font-weight: 500;
  }
  .nav-btn:hover { background: var(--muted); color: var(--foreground); }
  .nav-btn.active { background: var(--accent); color: var(--foreground); font-weight: 600; border-color: var(--border-strong); }
  .nav-btn-left { display: flex; align-items: center; gap: 8px; }
  .sidebar-foot { margin-top: auto; padding-top: 10px; border-top: 1px solid var(--border); font-size: 11px; color: var(--muted-foreground); display: flex; flex-direction: column; gap: 6px; }
  .sidebar-backdrop { display: none; position: fixed; inset: 0; background: rgba(0,0,0,.55); z-index: 35; }

  .main-col { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  header {
    position: sticky; top: 0; z-index: 25;
    background: var(--header-bg); backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border);
    padding: 9px 16px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
  }
  .header-left, .header-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .menu-btn { display: none; padding: 6px 9px; font-size: 15px; line-height: 1; }
  .page-title { font-weight: 700; font-size: 14px; letter-spacing: -0.01em; }
  .content { max-width: 1280px; width: 100%; margin: 0 auto; padding: 14px 16px 36px; flex: 1; }

  /* Mode Banners: Zero confusion between REAL MONEY vs ARENA PAPER */
  .mode-banner {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    padding: 10px 13px; border-radius: var(--radius); margin-bottom: 12px; font-size: 12.5px; border: 1px solid;
  }
  .mode-real { background: var(--emerald-bg); border-color: var(--emerald-border); color: var(--emerald-fg); }
  .mode-paper { background: var(--violet-bg); border-color: var(--violet-border); color: var(--violet-fg); }
  .mode-banner strong { font-weight: 700; letter-spacing: 0.02em; }

  /* Badges */
  .badge {
    display: inline-flex; align-items: center; gap: 4px;
    font-size: 10.5px; font-weight: 600; padding: 2px 7px; border-radius: 999px;
    border: 1px solid var(--border); background: var(--muted); color: var(--foreground); white-space: nowrap;
  }
  .badge-emerald { background: var(--emerald-bg); border-color: var(--emerald-border); color: var(--emerald-fg); }
  .badge-amber { background: var(--amber-bg); border-color: var(--amber-border); color: var(--amber-fg); }
  .badge-red { background: var(--red-bg); border-color: var(--red-border); color: var(--red-fg); }
  .badge-blue { background: var(--blue-bg); border-color: var(--blue-border); color: var(--blue-fg); }
  .badge-violet { background: var(--violet-bg); border-color: var(--violet-border); color: var(--violet-fg); }
  .badge-muted { color: var(--muted-foreground); }
  .dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; display: inline-block; }
  .dot.pulse { animation: pulse 1.8s infinite; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .3; } }

  /* Buttons & Inputs */
  button, select, input, textarea {
    font: inherit; color: var(--foreground); background: var(--card);
    border: 1px solid var(--border); border-radius: 6px;
  }
  button {
    display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    padding: 6px 11px; font-size: 12.5px; font-weight: 500; cursor: pointer;
    background: var(--muted); transition: background .12s, border-color .12s;
  }
  button:hover:not(:disabled) { background: var(--accent); border-color: var(--border-strong); }
  button:disabled { opacity: .55; cursor: not-allowed; }
  button.btn-primary { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); font-weight: 600; }
  button.btn-primary:hover:not(:disabled) { opacity: .9; }
  button.btn-danger { background: var(--red-bg); border-color: var(--red-border); color: var(--red-fg); }
  button.btn-ghost { background: transparent; border-color: transparent; color: var(--muted-foreground); }
  button.btn-ghost:hover:not(:disabled) { background: var(--muted); color: var(--foreground); }
  button.btn-sm { padding: 4px 9px; font-size: 12px; }
  input:focus, select:focus, textarea:focus { outline: none; border-color: var(--border-strong); }
  .search-input { padding: 6px 10px; width: 210px; max-width: 100%; font-size: 12.5px; }

  /* Sub-tabs */
  .subtabs {
    display: inline-flex; max-width: 100%; overflow-x: auto; gap: 3px;
    padding: 3px; border-radius: 7px; background: var(--muted); border: 1px solid var(--border);
    margin-bottom: 12px;
  }
  .subtab {
    padding: 5px 11px; border: 0; border-radius: 5px; background: transparent;
    color: var(--muted-foreground); font-size: 12px; font-weight: 500; white-space: nowrap;
  }
  .subtab:hover { color: var(--foreground); }
  .subtab.active { background: var(--card); color: var(--foreground); font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,.18); }

  /* Alerts */
  .alert {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    padding: 11px 14px; border-radius: var(--radius); border: 1px solid var(--amber-border);
    background: var(--amber-bg); margin-bottom: 12px;
  }
  .alert-error { border-color: var(--red-border); background: var(--red-bg); color: var(--red-fg); }
  .alert-body strong { display: block; font-size: 13px; color: var(--foreground); margin-bottom: 1px; }
  .alert-body span { font-size: 12px; color: var(--muted-foreground); }

  /* Cards & Grids */
  .grid { display: grid; gap: 10px; }
  .grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .grid-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .grid-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 13px; min-width: 0; }
  .card-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
  .card-title { font-size: 13px; font-weight: 600; margin: 0; }
  .card-desc { font-size: 11.5px; color: var(--muted-foreground); margin: 2px 0 0; }
  .kpi-label { font-size: 11.5px; color: var(--muted-foreground); display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .kpi-val { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; margin-top: 3px; font-variant-numeric: tabular-nums; }
  .kpi-sub { font-size: 11px; color: var(--muted-foreground); margin-top: 2px; }

  /* Tables */
  .table-wrap { overflow: auto; border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; white-space: nowrap; vertical-align: middle; }
  tr:last-child td { border-bottom: 0; }
  th { position: sticky; top: 0; z-index: 1; background: var(--muted); color: var(--muted-foreground); font-size: 11.5px; font-weight: 600; user-select: none; }
  th.sortable { cursor: pointer; }
  tbody tr:hover td { background: var(--row-hover); }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  td.mono { font-family: var(--mono); font-size: 12px; }
  td.wrap-cell { white-space: normal; min-width: 170px; max-width: 340px; color: var(--muted-foreground); font-size: 11.5px; }
  .pos { color: var(--emerald-fg); }
  .neg { color: var(--red-fg); }
  .muted { color: var(--muted-foreground); }

  /* DB Explorer Split */
  .db-layout { display: grid; grid-template-columns: 235px minmax(0, 1fr); gap: 10px; align-items: start; }
  .preset-list { display: grid; gap: 3px; }
  .preset-btn { text-align: left; flex-direction: column; align-items: flex-start; gap: 1px; padding: 6px 8px; background: transparent; border-color: transparent; }
  .preset-btn:hover, .preset-btn.active { background: var(--muted); border-color: var(--border); }
  .preset-btn small { font-size: 10.5px; color: var(--muted-foreground); font-weight: 400; }
  .tbl-card { border: 1px solid var(--border); border-radius: 6px; padding: 7px 8px; background: var(--background); margin-bottom: 6px; }
  .tbl-head { display: flex; justify-content: space-between; cursor: pointer; font-family: var(--mono); font-size: 12px; }
  .tbl-head strong { color: var(--blue-fg); }
  .tbl-cols { margin-top: 4px; display: grid; gap: 1px; font-family: var(--mono); font-size: 10.5px; color: var(--muted-foreground); }
  .tbl-cols div { display: flex; justify-content: space-between; gap: 6px; }
  textarea#sql { width: 100%; min-height: 105px; max-height: 280px; resize: vertical; padding: 10px 12px; border: 0; border-radius: 0; background: var(--code-bg); color: var(--code-fg); font-family: var(--mono); font-size: 12px; line-height: 1.5; }

  /* Compact One-Line Settings */
  .settings-group { border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); overflow: hidden; margin-bottom: 12px; }
  .settings-group-title { padding: 8px 13px; background: var(--muted); border-bottom: 1px solid var(--border); font-size: 11.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted-foreground); display: flex; justify-content: space-between; align-items: center; }
  .setting-line {
    display: grid; grid-template-columns: minmax(170px, 1.3fr) 120px minmax(160px, 1.4fr);
    align-items: center; gap: 10px; padding: 8px 13px; border-bottom: 1px solid var(--border);
  }
  .setting-line:last-child { border-bottom: 0; }
  .setting-name { display: flex; align-items: center; gap: 6px; font-weight: 500; font-size: 12.5px; }
  .setting-line input[type="text"], .setting-line input[type="number"], .setting-line input[type="password"] {
    width: 100%; padding: 5px 8px; font-size: 12px; font-family: var(--mono);
  }
  .info-icon {
    display: inline-grid; place-items: center; width: 15px; height: 15px; border-radius: 999px;
    border: 1px solid var(--border-strong); color: var(--muted-foreground); font-size: 10px; font-weight: 700;
    cursor: help; position: relative; flex-shrink: 0;
  }
  .info-icon::after {
    content: attr(data-tip); position: absolute; left: 0; bottom: calc(100% + 6px);
    width: 240px; padding: 7px 9px; border-radius: 6px; background: var(--card-elev);
    border: 1px solid var(--border-strong); color: var(--foreground); font-size: 11px; font-weight: 400;
    line-height: 1.4; white-space: normal; box-shadow: var(--shadow); opacity: 0; pointer-events: none; z-index: 50;
  }
  .info-icon:hover::after, .info-icon:focus::after { opacity: 1; }
  .save-bar {
    position: sticky; bottom: 10px; display: flex; justify-content: space-between; align-items: center; gap: 10px;
    padding: 9px 13px; border-radius: var(--radius); background: var(--card-elev); border: 1px solid var(--border-strong); box-shadow: var(--shadow);
  }

  /* Log Viewer */
  .log-pre {
    margin: 0; padding: 11px; background: var(--code-bg); color: var(--code-fg);
    border: 1px solid var(--border); border-radius: 6px; overflow: auto;
    max-height: 360px; font-family: var(--mono); font-size: 11.5px; line-height: 1.45;
  }

  /* Modal & Toast */
  .modal-backdrop { position: fixed; inset: 0; z-index: 60; display: none; background: rgba(0,0,0,.68); backdrop-filter: blur(4px); place-items: center; padding: 16px; }
  .modal-backdrop.open { display: grid; }
  .modal { width: 100%; max-width: 390px; background: var(--card-elev); border: 1px solid var(--border-strong); border-radius: 10px; padding: 20px; box-shadow: var(--shadow); }
  .modal h2 { margin: 0 0 4px; font-size: 16px; }
  .modal p { margin: 0 0 14px; font-size: 12px; color: var(--muted-foreground); }
  .field { display: grid; gap: 4px; margin-bottom: 10px; }
  .field label { font-size: 11.5px; color: var(--muted-foreground); }
  .field input, .field select { padding: 8px 10px; font-size: 13px; width: 100%; }
  .toast { position: fixed; bottom: 16px; right: 16px; z-index: 70; background: var(--card-elev); border: 1px solid var(--emerald-border); color: var(--foreground); padding: 9px 13px; border-radius: 8px; box-shadow: var(--shadow); font-size: 12.5px; display: none; max-width: 320px; }
  .toast.show { display: block; }

  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .row-between { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
  .mt-2 { margin-top: 8px; }
  .mt-3 { margin-top: 12px; }
  .skeleton { color: var(--muted-foreground); padding: 24px; text-align: center; font-size: 12.5px; }
  .hidden { display: none !important; }

  @media (max-width: 960px) {
    .sidebar { position: fixed; left: 0; top: 0; transform: translateX(-102%); transition: transform .18s ease; box-shadow: var(--shadow); }
    .sidebar.open { transform: translateX(0); }
    .sidebar-backdrop.open { display: block; }
    .menu-btn { display: inline-flex; }
    .db-layout { grid-template-columns: 1fr; }
    .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 640px) {
    .grid-4, .grid-3, .grid-2 { grid-template-columns: 1fr; }
    .setting-line { grid-template-columns: 1fr; gap: 6px; }
    .search-input { width: 100%; }
    .content { padding: 12px 10px 36px; }
    header { padding: 8px 10px; }
  }
</style>
</head>
<body>
<div class="app">
  <div class="sidebar-backdrop" id="sidebarBackdrop"></div>

  <!-- Left Navigation Sidebar -->
  <aside class="sidebar" id="sidebar">
    <div class="sidebar-brand">
      <img class="logo" src="/assets/brand-logo-192.png" alt="agy-swing logo" />
      <div>
        <div class="brand-title">agy-swing</div>
        <div class="brand-sub">NSE CNC Control</div>
      </div>
    </div>

    <nav class="nav-group">
      <div class="nav-group-label"><span class="dot" style="color:var(--emerald-fg)"></span>Real Trading</div>
      <button class="nav-btn active" data-tab="portfolio"><span class="nav-btn-left">Portfolio</span><span class="badge badge-emerald">REAL</span></button>
      <button class="nav-btn" data-tab="watchlist"><span class="nav-btn-left">Watchlist</span><span id="watchCountBadge" class="badge badge-muted">–</span></button>
      <button class="nav-btn" data-tab="alerts"><span class="nav-btn-left">Alerts</span><span id="alertCountBadge" class="badge badge-muted">–</span></button>
    </nav>

    <nav class="nav-group">
      <div class="nav-group-label"><span class="dot" style="color:var(--violet-fg)"></span>Simulation</div>
      <button class="nav-btn" data-tab="arena"><span class="nav-btn-left">Arena</span><span class="badge badge-violet">PAPER</span></button>
    </nav>

    <nav class="nav-group">
      <div class="nav-group-label">Data &amp; Ops</div>
      <button class="nav-btn" data-tab="db"><span class="nav-btn-left">DB Explorer</span></button>
      <button class="nav-btn" data-tab="system"><span class="nav-btn-left">System</span><span id="jobsFailBadge" class="badge badge-red hidden">0</span></button>
      <button class="nav-btn" data-tab="settings"><span class="nav-btn-left">Settings</span></button>
    </nav>

    <div class="sidebar-foot">
      <div id="sidebarDbMeta">DB: loading...</div>
      <div>Local ledger ≠ live Kite order</div>
    </div>
  </aside>

  <!-- Right Main Column -->
  <div class="main-col">
    <header>
      <div class="header-left">
        <button id="menuBtn" class="menu-btn" aria-label="Menu">☰</button>
        <span class="page-title" id="pageTitle">Portfolio</span>
        <span id="modePill" class="badge badge-emerald">REAL · CNC</span>
      </div>
      <div class="header-right">
        <button id="themeBtn" class="btn-sm" title="Switch Day / Night theme">☀ Day</button>
        <span id="authBadge" class="badge badge-amber"><span class="dot"></span>NOT LOGGED IN</span>
        <button id="headerSignInBtn" class="btn-primary btn-sm">Sign In</button>
        <button id="headerLogoutBtn" class="btn-sm hidden">Logout</button>
      </div>
    </header>

    <main class="content">
      <div id="loginAlert" class="alert hidden">
        <div class="alert-body">
          <strong>You are not logged in</strong>
          <span>Sign in to access Portfolio, Arena, Watchlist, Alerts, DB Explorer, System &amp; Settings.</span>
        </div>
        <button id="bannerSignInBtn" class="btn-primary btn-sm">Sign In</button>
      </div>

      <div id="globalError" class="alert alert-error hidden">
        <div class="alert-body"><strong id="globalErrorText"></strong></div>
        <button class="btn-sm" onclick="document.getElementById('globalError').classList.add('hidden')">Dismiss</button>
      </div>

      <!-- Locked Preview -->
      <section id="lockedView" class="hidden">
        <div class="grid grid-2">
          <div class="card"><div class="card-title">Real Trading (Portfolio · Watchlist · Alerts)</div><p class="card-desc">Track your real CNC ledger, Kite snapshot, watch triggers, Gemini advisor &amp; IP mismatch alerts.</p></div>
          <div class="card"><div class="card-title">Arena (Paper Simulation)</div><p class="card-desc">All paper trading lives exclusively in Arena across 6 tracks — clearly separated from real trades.</p></div>
          <div class="card"><div class="card-title">DB Explorer &amp; Backfill</div><p class="card-desc">Instant read-only DuckDB console with 13 presets, SQL editor, CSV/JSON export &amp; Bhavcopy backfill.</p></div>
          <div class="card"><div class="card-title">System &amp; Settings</div><p class="card-desc">PM2 workers, Top 10 RAM cleaner, durable SQLite job queue, outbox, logs &amp; one-line config.</p></div>
        </div>
      </section>

      <!-- 1. PORTFOLIO (REAL ONLY) -->
      <section id="tab-portfolio" class="tab-panel hidden">
        <div class="mode-banner mode-real">
          <div><strong>REAL TRADING MODE</strong> — Tracks your actual NSE CNC capital &amp; <code>trade_log</code>. <em>(All paper simulation is in Arena.)</em></div>
          <span class="badge badge-emerald">₹5K CAP / RISK GUARD</span>
        </div>
        <div class="row-between" style="margin-bottom:8px">
          <div class="subtabs" data-subtabs="portfolio" style="margin-bottom:0">
            <button class="subtab active" data-sub="overview">Overview &amp; Kite</button>
            <button class="subtab" data-sub="trades">Trade Log</button>
          </div>
          <div class="toolbar">
            <button id="openBuyModalBtn" class="btn-primary btn-sm">+ Log Buy</button>
            <button id="refreshPortfolioBtn" class="btn-sm">Refresh</button>
          </div>
        </div>

        <div id="sub-portfolio-overview">
          <div class="grid grid-4" id="userKpis"></div>
          <div class="grid grid-2 mt-3">
            <div class="card">
              <div class="card-header"><div><h3 class="card-title">Hard Risk Rules</h3><p class="card-desc">Loaded from <code>data/settings.json</code></p></div><span class="badge badge-emerald">ENFORCED</span></div>
              <div id="riskRulesBody" class="muted">Loading...</div>
            </div>
            <div class="card">
              <div class="card-header"><div><h3 class="card-title">Zerodha Kite Snapshot</h3><p class="card-desc"><code>data/kite_snapshot.json</code></p></div><span id="kiteBadge" class="badge badge-muted">–</span></div>
              <div id="kiteBody" class="muted">Loading...</div>
            </div>
          </div>
        </div>

        <div id="sub-portfolio-trades" class="hidden">
          <div class="row-between" style="margin-bottom:8px">
            <input id="tradeSearch" class="search-input" placeholder="Search symbol or status..." />
            <span class="muted" style="font-size:11.5px">Local DuckDB ledger only — live Kite orders require static IP + confirmation.</span>
          </div>
          <div class="table-wrap" id="tradeLogWrap"><div class="skeleton">Loading...</div></div>
        </div>
      </section>

      <!-- 2. WATCHLIST -->
      <section id="tab-watchlist" class="tab-panel hidden">
        <div class="row-between" style="margin-bottom:8px">
          <div class="subtabs" data-subtabs="watchlist" style="margin-bottom:0">
            <button class="subtab active" data-sub="ALL">All</button>
            <button class="subtab" data-sub="BUY">To Buy</button>
            <button class="subtab" data-sub="REAL_SELL">Real Sell Guard</button>
            <button class="subtab" data-sub="ARENA_OPEN">Arena Open</button>
          </div>
          <div class="toolbar">
            <input id="watchSearch" class="search-input" placeholder="Search symbol..." />
            <button id="toggleAddWatchBtn" class="btn-primary btn-sm">+ Add Watch</button>
            <button id="refreshWatchBtn" class="btn-sm">Refresh</button>
          </div>
        </div>

        <div id="addWatchCard" class="card hidden" style="margin-bottom:10px">
          <div class="card-title" style="margin-bottom:8px">Add Watchlist Rule (Triggers Alerts)</div>
          <div class="grid grid-4" style="gap:8px">
            <input id="wSym" placeholder="Symbol (RELIANCE)" style="padding:7px 9px;font-family:var(--mono);text-transform:uppercase" />
            <input id="wPrice" type="number" step="0.05" placeholder="Buy Trigger ₹" style="padding:7px 9px;font-family:var(--mono)" />
            <input id="wSl" type="number" step="0.05" placeholder="Stop-Loss ₹" style="padding:7px 9px;font-family:var(--mono)" />
            <input id="wTgt" type="number" step="0.05" placeholder="Target ₹" style="padding:7px 9px;font-family:var(--mono)" />
          </div>
          <div class="row-between mt-2">
            <div class="toolbar">
              <select id="wSource" style="padding:5px 8px;font-size:12px">
                <option value="MANUAL">Source: MANUAL</option>
                <option value="GEMINI">Source: GEMINI (auto-push target/sell)</option>
              </select>
              <input id="wNotes" placeholder="Notes (optional)" style="padding:5px 9px;width:200px" />
            </div>
            <button id="saveWatchBtn" class="btn-primary btn-sm">Save Watch</button>
          </div>
        </div>

        <div class="grid grid-3" id="watchKpis" style="margin-bottom:10px"></div>
        <div class="table-wrap" id="watchWrap"><div class="skeleton">Loading...</div></div>
      </section>

      <!-- 3. ALERTS -->
      <section id="tab-alerts" class="tab-panel hidden">
        <div class="row-between" style="margin-bottom:8px">
          <div class="subtabs" data-subtabs="alerts" style="margin-bottom:0">
            <button class="subtab active" data-sub="ALL">All</button>
            <button class="subtab" data-sub="BUY_ALERT">Buy</button>
            <button class="subtab" data-sub="SELL_ALERT">Sell</button>
            <button class="subtab" data-sub="GEMINI_SUGGESTION">Gemini</button>
            <button class="subtab" data-sub="IP_MISMATCH">IP Mismatch</button>
          </div>
          <div class="toolbar">
            <input id="alertSearch" class="search-input" placeholder="Search symbol/msg..." />
            <span id="liveIndicator" class="badge badge-emerald"><span class="dot pulse"></span>10s</span>
            <button id="toggleLiveBtn" class="btn-sm">Pause</button>
            <button id="refreshAlertsBtn" class="btn-sm">Refresh</button>
          </div>
        </div>
        <div class="grid grid-4" id="alertsKpis" style="margin-bottom:10px"></div>
        <div class="table-wrap" id="alertsWrap"><div class="skeleton">Loading...</div></div>
      </section>

      <!-- 4. ARENA (PAPER ONLY) -->
      <section id="tab-arena" class="tab-panel hidden">
        <div class="mode-banner mode-paper">
          <div><strong>ARENA · PAPER SIMULATION ONLY</strong> — Virtual ₹5,000 tracks with exact Zerodha CNC fees. <em>No real money or Kite orders.</em></div>
          <span class="badge badge-violet">6 STRATEGIES</span>
        </div>
        <div class="row-between" style="margin-bottom:8px">
          <div class="subtabs" data-subtabs="arena" style="margin-bottom:0">
            <button class="subtab active" data-sub="leaderboard">Leaderboard</button>
            <button class="subtab" data-sub="open">Open Positions</button>
            <button class="subtab" data-sub="gemini">Gemini Picks</button>
            <button class="subtab" data-sub="closed">Closed</button>
          </div>
          <div class="toolbar">
            <input id="arenaSearch" class="search-input" placeholder="Search symbol/track..." />
            <button id="refreshArenaBtn" class="btn-sm">Refresh</button>
          </div>
        </div>
        <div class="card-desc" id="arenaUpdatedAt" style="margin-bottom:8px"></div>
        <div id="sub-arena-leaderboard"><div class="table-wrap" id="arenaTracksWrap"><div class="skeleton">Loading...</div></div></div>
        <div id="sub-arena-open" class="hidden"><div class="table-wrap" id="arenaOpenWrap"><div class="skeleton">Loading...</div></div></div>
        <div id="sub-arena-gemini" class="hidden">
          <div class="card-desc" id="geminiLogMeta" style="margin-bottom:8px">No shortlist logged yet.</div>
          <div class="table-wrap" id="geminiPicksWrap"><div class="skeleton">Loading...</div></div>
        </div>
        <div id="sub-arena-closed" class="hidden"><div class="table-wrap" id="arenaClosedWrap"><div class="skeleton">Loading...</div></div></div>
      </section>

      <!-- 5. DB EXPLORER -->
      <section id="tab-db" class="tab-panel hidden">
        <div class="subtabs" data-subtabs="db">
          <button class="subtab active" data-sub="query">Query &amp; Presets</button>
          <button class="subtab" data-sub="backfill">Backfill &amp; Sync</button>
        </div>

        <div id="sub-db-query">
          <div class="db-layout">
            <div style="display:flex;flex-direction:column;gap:10px">
              <div class="card">
                <div class="card-title" style="margin-bottom:6px">Symbol Lookup</div>
                <div style="display:flex;gap:6px">
                  <input id="symbolInput" placeholder="RELIANCE" style="flex:1;min-width:0;padding:6px 8px;font-family:var(--mono);text-transform:uppercase" />
                  <button id="symbolBtn" class="btn-primary btn-sm">Go</button>
                </div>
              </div>
              <div class="card"><div class="card-title" style="margin-bottom:6px">Quick Stats</div><div class="preset-list" id="presetList"></div></div>
              <div class="card"><div class="card-title" style="margin-bottom:6px">Tables</div><div id="tableList"><div class="muted">Loading...</div></div></div>
            </div>
            <div style="display:flex;flex-direction:column;gap:10px;min-width:0">
              <div class="card" style="padding:0;overflow:hidden">
                <textarea id="sql" spellcheck="false" placeholder="SELECT / WITH / SHOW / DESCRIBE / SUMMARIZE (read-only)..."></textarea>
                <div class="row-between" style="padding:8px 10px;border-top:1px solid var(--border)">
                  <div class="toolbar">
                    <button id="runBtn" class="btn-primary btn-sm">Run (Ctrl+Enter)</button>
                    <select id="limitSelect" style="padding:4px 8px;font-size:12px">
                      <option value="100">Limit 100</option><option value="500" selected>Limit 500</option><option value="1000">Limit 1000</option><option value="2000">Limit 2000</option>
                    </select>
                    <button id="refreshMetaBtn" class="btn-sm">Refresh Schema</button>
                  </div>
                  <div class="toolbar">
                    <button id="copyCsvBtn" class="btn-sm">Copy CSV</button>
                    <button id="dlCsvBtn" class="btn-sm">CSV</button>
                    <button id="dlJsonBtn" class="btn-sm">JSON</button>
                  </div>
                </div>
              </div>
              <div id="dbErrorBox" class="alert alert-error hidden"><div class="alert-body"><strong id="dbErrorText" style="font-family:var(--mono);font-weight:400"></strong></div></div>
              <div class="row-between">
                <span id="dbStatusText" class="muted">Pick a preset or run SQL (on-demand for instant load).</span>
                <input id="filterInput" class="search-input" placeholder="Filter visible rows..." />
              </div>
              <div class="table-wrap" id="dbTableWrap" style="max-height:60vh"><div class="skeleton">Select a preset or run a query above.</div></div>
            </div>
          </div>
        </div>

        <div id="sub-db-backfill" class="hidden">
          <div class="grid grid-3">
            <div class="card">
              <div class="card-title">Catch Up Latest EOD</div>
              <p class="card-desc">Ingests latest NSE Bhavcopy (with Yahoo fallback) for all watchlist tickers.</p>
              <button class="btn-primary btn-sm mt-3" data-run-job="ingest">Run Ingest Job</button>
            </div>
            <div class="card">
              <div class="card-title">Backfill 2Y Bhavcopy</div>
              <p class="card-desc">Syncs rolling 730-day archive in <code>data/bhavcopy/</code> and backfills DuckDB.</p>
              <button class="btn-sm mt-3" data-run-job="backfill-2y">Queue 2Y Backfill</button>
            </div>
            <div class="card">
              <div class="card-title">Backfill Single Symbol</div>
              <p class="card-desc">Backfills one NSE ticker from local Bhavcopy cache (split-adjusted).</p>
              <div style="display:flex;gap:6px;margin-top:10px">
                <input id="backfillSymInput" placeholder="ATHERENERG" style="flex:1;min-width:0;padding:5px 8px;font-family:var(--mono);text-transform:uppercase" />
                <button id="backfillSymBtn" class="btn-primary btn-sm">Backfill</button>
              </div>
            </div>
          </div>
          <div class="card mt-3">
            <div class="card-title">Recent Backfill &amp; Ingest Jobs</div>
            <p class="card-desc" style="margin-bottom:8px">Runs asynchronously via <code>bun:sqlite</code> queue so requests never time out.</p>
            <div class="table-wrap" id="backfillJobsWrap"><div class="skeleton">No backfill jobs yet.</div></div>
          </div>
        </div>
      </section>

      <!-- 6. SYSTEM (WAS JOBS & LOGS) -->
      <section id="tab-system" class="tab-panel hidden">
        <div class="row-between" style="margin-bottom:8px">
          <div class="subtabs" data-subtabs="system" style="margin-bottom:0">
            <button class="subtab active" data-sub="workers">Workers</button>
            <button class="subtab" data-sub="ram">RAM Cleaner</button>
            <button class="subtab" data-sub="queue">Job Queue</button>
            <button class="subtab" data-sub="outbox">Outbox</button>
            <button class="subtab" data-sub="logs">Logs</button>
          </div>
          <div class="toolbar">
            <span id="schedBadge" class="badge badge-emerald"><span class="dot pulse"></span>SCHEDULER</span>
            <button id="refreshSystemBtn" class="btn-sm">Refresh</button>
          </div>
        </div>

        <div id="sub-system-workers">
          <div class="grid grid-4" id="pm2WorkersGrid"></div>
          <div class="card mt-3">
            <div class="card-title" style="margin-bottom:8px">Quick Triggers</div>
            <div class="toolbar">
              <button class="btn-primary btn-sm" data-run-job="eod">Run EOD Pipeline</button>
              <button class="btn-sm" data-run-job="preclose">Run Pre-Close</button>
              <button class="btn-sm" data-run-job="ingest">Ingest Only</button>
              <button class="btn-sm" data-run-job="scan">Scan Only</button>
            </div>
          </div>
        </div>

        <div id="sub-system-ram" class="hidden">
          <div class="card-header">
            <div><h3 class="card-title">Top 10 RAM Users</h3><p class="card-desc" id="ramSummaryText">Loading...</p></div>
            <div class="toolbar">
              <button id="cleanCacheBtn" class="btn-sm">Drop Cache</button>
              <button id="cleanAppsBtn" class="btn-primary btn-sm">Clean Idle Apps</button>
              <button id="refreshRamBtn" class="btn-sm">Refresh</button>
            </div>
          </div>
          <div class="table-wrap" id="ramTableWrap"><div class="skeleton">Loading...</div></div>
        </div>

        <div id="sub-system-queue" class="hidden">
          <div class="row-between" style="margin-bottom:8px">
            <span class="muted" id="jobStatsText">Loading...</span>
            <span id="workerBusyBadge" class="badge badge-muted">IDLE</span>
          </div>
          <div class="table-wrap" id="jobRunsWrap"><div class="skeleton">Loading...</div></div>
        </div>

        <div id="sub-system-outbox" class="hidden">
          <div class="row-between" style="margin-bottom:8px">
            <span class="muted">Offline Telegram messages auto-retry when Wi-Fi returns.</span>
            <div class="toolbar"><span id="outboxBadge" class="badge badge-muted">0</span><button id="flushOutboxBtn" class="btn-sm btn-primary">Flush Now</button></div>
          </div>
          <div class="table-wrap" id="outboxWrap"><div class="skeleton">Loading...</div></div>
        </div>

        <div id="sub-system-logs" class="hidden">
          <div class="row-between" style="margin-bottom:8px">
            <span class="muted" id="logFileMeta">Select a worker log</span>
            <div class="toolbar">
              <select id="logWorkerSelect" style="padding:4px 8px;font-size:12px"><option value="eod">eod</option><option value="preclose">preclose</option><option value="watcher">watcher</option><option value="tg">tg</option><option value="db-ui">db-ui</option></select>
              <select id="logStreamSelect" style="padding:4px 8px;font-size:12px"><option value="out">stdout</option><option value="err">stderr</option></select>
              <select id="logLinesSelect" style="padding:4px 8px;font-size:12px"><option value="80">80 lines</option><option value="150" selected>150 lines</option><option value="300">300 lines</option></select>
              <button id="refreshLogsBtn" class="btn-sm">Reload</button>
            </div>
          </div>
          <pre id="logPre" class="log-pre">Click Reload to inspect logs.</pre>
        </div>
      </section>

      <!-- 7. SETTINGS (COMPACT ONE-LINE ROWS) -->
      <section id="tab-settings" class="tab-panel hidden">
        <div id="setupBanner" class="alert hidden">
          <div class="alert-body"><strong>Finish first-time setup</strong><span>Add your Telegram Bot Token &amp; Chat ID to receive live alerts.</span></div>
        </div>
        <div id="settingsGroups"><div class="skeleton">Loading...</div></div>
        <div class="save-bar">
          <span class="muted" style="font-size:12px">Hover/tap <strong>i</strong> for help · <code>ENV</code> = masked secrets in <code>.env</code> · <code>JSON</code> = rules in <code>data/settings.json</code></span>
          <div class="toolbar">
            <button id="reloadSettingsBtn" class="btn-sm">Reload</button>
            <button id="saveSettingsBtn" class="btn-primary btn-sm">Save Changes</button>
          </div>
        </div>
      </section>
    </main>
  </div>
</div>

<!-- Login Modal -->
<div class="modal-backdrop" id="loginModal" role="dialog" aria-modal="true">
  <form class="modal" id="loginForm">
    <img class="login-logo" src="/assets/brand-logo-192.png" alt="agy-swing logo" />
    <h2 style="text-align:center">Sign in to agy-swing</h2>
    <p style="text-align:center">Enter your DB_EXPLORER_PASSWORD to unlock the Control Center.</p>
    <div class="field"><label for="pwInput">Password</label><input id="pwInput" type="password" autocomplete="current-password" required /></div>
    <div style="display:flex;gap:8px;justify-content:flex-end">
      <button type="button" id="cancelLoginBtn" class="btn-ghost">Cancel</button>
      <button type="submit" id="submitLoginBtn" class="btn-primary">Unlock</button>
    </div>
    <div id="loginErr" style="color:var(--red-fg);font-size:12px;margin-top:8px;min-height:16px"></div>
  </form>
</div>

<!-- Log Real Buy Modal -->
<div class="modal-backdrop" id="buyModal" role="dialog" aria-modal="true">
  <form class="modal" id="buyForm">
    <h2>Log Real Buy <span class="badge badge-emerald">REAL LEDGER</span></h2>
    <p>Records in local DuckDB <code>trade_log</code> only — does NOT place a live Zerodha order.</p>
    <div class="field"><label>NSE Symbol</label><input id="bSym" placeholder="RELIANCE" style="font-family:var(--mono);text-transform:uppercase" required /></div>
    <div class="grid grid-2" style="gap:8px">
      <div class="field"><label>Qty (CNC)</label><input id="bQty" type="number" min="1" step="1" required /></div>
      <div class="field"><label>Entry ₹</label><input id="bEntry" type="number" step="0.05" required /></div>
    </div>
    <div class="grid grid-2" style="gap:8px">
      <div class="field"><label>Stop-Loss ₹</label><input id="bSl" type="number" step="0.05" required /></div>
      <div class="field"><label>Target ₹</label><input id="bTgt" type="number" step="0.05" required /></div>
    </div>
    <div class="field"><label>Notes</label><input id="bNotes" placeholder="Optional rationale" /></div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px">
      <button type="button" id="cancelBuyBtn" class="btn-ghost">Cancel</button>
      <button type="submit" class="btn-primary">Log Buy</button>
    </div>
  </form>
</div>

<div class="toast" id="toast"></div>

<script>
const BOOT = ${initialState};
const TAB_KEY = "agy_cc_tab_v2";
const THEME_KEY = "agy_cc_theme_v1";
const HISTORY_KEY = "agy_duckdb_explorer_history_v1";

const TAB_META = {
  portfolio: { title: "Portfolio", pill: "REAL · CNC", cls: "badge-emerald" },
  watchlist: { title: "Watchlist", pill: "TRIGGERS ALERTS", cls: "badge-blue" },
  alerts:    { title: "Alerts", pill: "LIVE LOG", cls: "badge-amber" },
  arena:     { title: "Arena", pill: "PAPER ONLY", cls: "badge-violet" },
  db:        { title: "DB Explorer", pill: "READ-ONLY", cls: "badge-muted" },
  system:    { title: "System", pill: "OPS & RAM", cls: "badge-muted" },
  settings:  { title: "Settings", pill: "CONFIG", cls: "badge-muted" },
};
const TRACK_LABELS = {
  breakout: "1. Breakout", pullback: "2. Pullback", gemini_research: "3. Gemini 10+News+AI",
  vcp_squeeze: "4. VCP Squeeze", rsi2_reversion: "5. RSI-2 Reversion", flag_momentum: "6. Flag Momentum",
};

const state = {
  authEnabled: BOOT.authEnabled, authed: BOOT.authed, activeTab: "portfolio",
  sub: { portfolio: "overview", watchlist: "ALL", alerts: "ALL", arena: "leaderboard", db: "query", system: "workers" },
  loaded: {}, userData: null, watchData: null, alertsData: null, alertsSig: "", arenaData: null, jobsData: null,
  dbResult: { columns: [], rows: [], truncated: false, elapsedMs: 0 }, sortState: { col: null, dir: 1 },
  liveEnabled: true, liveTimer: null, jobsTimer: null, dirtySettings: {}, dirtyEnv: {},
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
const fmtInr = (n) => "₹" + Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtBytes = (b) => { if (!b) return "0 B"; const u=["B","KB","MB","GB"]; let i=0,v=b; while(v>=1024&&i<3){v/=1024;i++;} return v.toFixed(v>=10||i===0?0:1)+" "+u[i]; };
const fmtIst = (iso) => iso ? String(iso).replace("T"," ").replace("+05:30"," IST") : "—";
const fmtUptime = (ms) => { if(!ms)return"—"; const s=Math.floor(ms/1000); if(s<60)return s+"s"; const m=Math.floor(s/60); if(m<60)return m+"m"; const h=Math.floor(m/60); return h<24?(h+"h "+(m%60)+"m"):(Math.floor(h/24)+"d "+(h%24)+"h"); };

let toastT = null;
function showToast(msg) { $("toast").textContent = msg; $("toast").classList.add("show"); clearTimeout(toastT); toastT = setTimeout(() => $("toast").classList.remove("show"), 3500); }
function showErr(msg) { $("globalErrorText").textContent = msg; $("globalError").classList.remove("hidden"); }

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  $("themeBtn").textContent = theme === "light" ? "🌙 Night" : "☀ Day";
  try { localStorage.setItem(THEME_KEY, theme); } catch {}
}

function closeSidebar() { $("sidebar").classList.remove("open"); $("sidebarBackdrop").classList.remove("open"); }
function openLoginModal() { $("loginErr").textContent = ""; $("loginModal").classList.add("open"); setTimeout(() => $("pwInput").focus(), 40); }
function closeLoginModal() { $("loginModal").classList.remove("open"); }
function openBuyModal(prefill) {
  $("bSym").value = prefill?.symbol || ""; $("bQty").value = prefill?.qty || "";
  $("bEntry").value = prefill?.price || ""; $("bSl").value = prefill?.stopLoss || "";
  $("bTgt").value = prefill?.target || ""; $("bNotes").value = prefill?.notes || "";
  $("buyModal").classList.add("open");
}

function renderChrome() {
  const m = TAB_META[state.activeTab] || TAB_META.portfolio;
  $("pageTitle").textContent = m.title;
  $("modePill").className = "badge " + m.cls;
  $("modePill").textContent = m.pill;

  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.activeTab));
  const badge = $("authBadge");
  if (!state.authEnabled) {
    badge.className = "badge badge-emerald"; badge.innerHTML = '<span class="dot"></span>OPEN';
    $("headerSignInBtn").classList.add("hidden"); $("headerLogoutBtn").classList.add("hidden"); $("loginAlert").classList.add("hidden");
  } else if (state.authed) {
    badge.className = "badge badge-emerald"; badge.innerHTML = '<span class="dot"></span>LOGGED IN';
    $("headerSignInBtn").classList.add("hidden"); $("headerLogoutBtn").classList.remove("hidden"); $("loginAlert").classList.add("hidden");
  } else {
    badge.className = "badge badge-amber"; badge.innerHTML = '<span class="dot"></span>NOT LOGGED IN';
    $("headerSignInBtn").classList.remove("hidden"); $("headerLogoutBtn").classList.add("hidden"); $("loginAlert").classList.remove("hidden");
  }

  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
  if (state.authEnabled && !state.authed) $("lockedView").classList.remove("hidden");
  else { $("lockedView").classList.add("hidden"); $("tab-" + state.activeTab)?.classList.remove("hidden"); }
}

async function apiFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  if (res.status === 401) {
    state.authed = false; state.loaded = {}; stopTimers(); renderChrome(); openLoginModal();
    throw new Error("Session expired. Please sign in.");
  }
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || ("HTTP " + res.status));
  return d;
}

function stopTimers() {
  if (state.liveTimer) { clearInterval(state.liveTimer); state.liveTimer = null; }
  if (state.jobsTimer) { clearInterval(state.jobsTimer); state.jobsTimer = null; }
}

function selectTab(tab) {
  state.activeTab = tab;
  closeSidebar();
  try { localStorage.setItem(TAB_KEY, tab); } catch {}
  renderChrome();
  if (state.authEnabled && !state.authed) return;
  loadTab(tab);
  stopTimers();
  if (tab === "alerts" && state.liveEnabled) {
    state.liveTimer = setInterval(() => { if (!document.hidden && state.activeTab === "alerts") loadAlertsTab(true); }, 10000);
  }
  if (tab === "system") {
    state.jobsTimer = setInterval(() => { if (!document.hidden && state.activeTab === "system") loadSystemTab(); }, 8000);
  }
}

function loadTab(tab, force = false) {
  if (tab === "portfolio" && (force || !state.loaded.portfolio)) loadPortfolioTab();
  if (tab === "watchlist" && (force || !state.loaded.watchlist)) loadWatchlistTab();
  if (tab === "alerts" && (force || !state.loaded.alerts)) loadAlertsTab(false);
  if (tab === "arena" && (force || !state.loaded.arena)) loadArenaTab();
  if (tab === "db" && (force || !state.loaded.db)) { loadDbMeta(force); loadSystemTab(true); }
  if (tab === "system" && (force || !state.loaded.system)) { loadSystemTab(); if (state.sub.system === "ram") loadRamTab(); if (state.sub.system === "logs") loadLogs(); }
  if (tab === "settings" && (force || !state.loaded.settings)) loadSettingsTab();
}

function switchSubTab(group, sub) {
  state.sub[group] = sub;
  document.querySelectorAll('.subtabs[data-subtabs="' + group + '"] .subtab').forEach((b) => b.classList.toggle("active", b.dataset.sub === sub));
  if (group === "portfolio") {
    $("sub-portfolio-overview").classList.toggle("hidden", sub !== "overview");
    $("sub-portfolio-trades").classList.toggle("hidden", sub !== "trades");
  } else if (group === "watchlist") {
    renderWatchlist();
  } else if (group === "alerts") {
    renderAlerts();
  } else if (group === "arena") {
    ["leaderboard", "open", "gemini", "closed"].forEach((k) => $("sub-arena-" + k).classList.toggle("hidden", k !== sub));
  } else if (group === "db") {
    $("sub-db-query").classList.toggle("hidden", sub !== "query");
    $("sub-db-backfill").classList.toggle("hidden", sub !== "backfill");
    if (sub === "backfill") loadSystemTab(true);
  } else if (group === "system") {
    ["workers", "ram", "queue", "outbox", "logs"].forEach((k) => $("sub-system-" + k).classList.toggle("hidden", k !== sub));
    if (sub === "ram") loadRamTab();
    if (sub === "logs") loadLogs();
  }
}

/* ---------- 1. PORTFOLIO (REAL ONLY) ---------- */
function renderTradeLog() {
  const q = $("tradeSearch").value.trim().toLowerCase();
  const list = (state.userData?.tradeLog || []).filter((t) => !q || (t.symbol + " " + t.status + " " + (t.notes||"")).toLowerCase().includes(q));
  $("tradeLogWrap").innerHTML = list.length
    ? '<table><thead><tr><th>Symbol</th><th>Side</th><th class="num">Qty</th><th class="num">Entry</th><th class="num">SL</th><th class="num">Target</th><th>Status</th><th>Updated</th><th>Action</th></tr></thead><tbody>' +
      list.map((t) => '<tr><td class="mono"><strong>' + esc(t.symbol) + '</strong></td><td>' + esc(t.side) + '</td><td class="num">' + t.qty + '</td><td class="num">' + fmtInr(t.entry_price) + '</td><td class="num neg">' + fmtInr(t.stop_loss) + '</td><td class="num pos">' + fmtInr(t.target) + '</td><td><span class="badge ' + (t.status==="OPEN"?"badge-emerald":"badge-muted") + '">' + esc(t.status) + '</span></td><td class="muted">' + esc(fmtIst(t.updated_at)) + '</td><td>' + (t.status==="OPEN"?'<button class="btn-sm btn-danger" data-sell-id="' + esc(t.trade_id) + '" data-sell-sym="' + esc(t.symbol) + '">Sell</button>':'—') + '</td></tr>').join("") +
      '</tbody></table>'
    : '<div class="skeleton">No real trades recorded in trade_log yet. Click "+ Log Buy" when you enter a trade.</div>';
  $("tradeLogWrap").querySelectorAll("[data-sell-id]").forEach((btn) => {
    btn.onclick = async () => {
      const px = prompt("Exit price (₹) for " + btn.dataset.sellSym + " (leave blank if unknown):");
      if (px === null) return;
      try {
        await apiFetch("/api/trades/sell", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tradeId: btn.dataset.sellId, exitPrice: px ? Number(px) : null }) });
        showToast("Closed " + btn.dataset.sellSym + " in trade_log.");
        loadPortfolioTab();
      } catch (err) { showErr(String(err)); }
    };
  });
}

async function loadPortfolioTab() {
  try {
    const d = await apiFetch("/api/user");
    state.userData = d; state.loaded.portfolio = true;
    const ov = d.dbOverview;
    if (ov) $("sidebarDbMeta").textContent = Number(ov.unique_symbols||0) + " syms · " + Number(ov.total_rows||0).toLocaleString() + " bars · " + (ov.latest_date||"—");
    const openReal = (d.tradeLog || []).filter((t) => String(t.status).toUpperCase() === "OPEN").length;
    $("userKpis").innerHTML = [
      { l: "Real Capital", v: fmtInr(d.rules.totalCapitalInr), s: "CNC only · ₹0 brokerage" },
      { l: "Max Risk / Trade", v: fmtInr(d.rules.maxRiskInr), s: "Min 1:" + d.rules.minRiskReward + " R:R" },
      { l: "Real Open Trades", v: String(openReal), s: "Max " + d.rules.maxOpenPositions + " concurrent" },
      { l: "Watchlist Universe", v: String(d.watchlistCount), s: d.rules.minHoldDays + "–" + d.rules.maxHoldDays + "d hold guard" },
    ].map((k) => '<div class="card"><div class="kpi-label">' + esc(k.l) + '</div><div class="kpi-val">' + esc(k.v) + '</div><div class="kpi-sub">' + esc(k.s) + '</div></div>').join("");
    $("riskRulesBody").innerHTML = '<div class="grid grid-2" style="gap:6px;font-size:12.5px">' +
      '<div><span class="muted">Capital:</span> <strong>' + fmtInr(d.rules.totalCapitalInr) + '</strong></div>' +
      '<div><span class="muted">Per Slot:</span> <strong>~' + fmtInr(d.rules.targetAllocationInr) + '</strong></div>' +
      '<div><span class="muted">Max Risk:</span> <strong>' + fmtInr(d.rules.maxRiskInr) + '</strong></div>' +
      '<div><span class="muted">Min R:R:</span> <strong>1 : ' + d.rules.minRiskReward + '</strong></div></div>';
    if (d.kite) {
      $("kiteBadge").className = "badge badge-emerald"; $("kiteBadge").textContent = "SYNCED";
      const rows = (d.kite.holdings || []).map((h) => '<tr><td class="mono"><strong>' + esc(h.symbol||h.tradingsymbol) + '</strong></td><td class="num">' + (h.qty??h.quantity??0) + '</td><td class="num">' + fmtInr(h.avg_price??h.average_price) + '</td><td class="num">' + fmtInr(h.ltp??h.last_price) + '</td></tr>').join("");
      $("kiteBody").innerHTML = '<div style="margin-bottom:6px"><span class="muted">Cash:</span> <strong>' + fmtInr(d.kite.available_cash_inr) + '</strong> · ' + esc(fmtIst(d.kite.synced_at)) + '</div>' + (rows ? '<div class="table-wrap"><table><thead><tr><th>Symbol</th><th class="num">Qty</th><th class="num">Avg</th><th class="num">LTP</th></tr></thead><tbody>' + rows + '</tbody></table></div>' : '<div class="muted">No Demat holdings.</div>');
    } else {
      $("kiteBadge").className = "badge badge-muted"; $("kiteBadge").textContent = "NOT SYNCED";
      $("kiteBody").innerHTML = 'No <code>kite_snapshot.json</code> yet. Ask the agent <em>"Show holdings"</em> when Kite MCP is connected.';
    }
    renderTradeLog();
  } catch (err) { showErr(String(err)); }
}

/* ---------- 2. WATCHLIST ---------- */
function renderWatchlist() {
  const d = state.watchData || { toBuy: [], toSellReal: [], arenaOpen: [] };
  const total = d.toBuy.length + d.toSellReal.length + d.arenaOpen.length;
  $("watchCountBadge").textContent = String(total);
  $("watchKpis").innerHTML = [
    { l: "To Buy (Picked)", v: d.toBuy.length, cls: d.toBuy.length ? "pos" : "" },
    { l: "Real Sell Guard", v: d.toSellReal.length, cls: d.toSellReal.length ? "neg" : "" },
    { l: "Arena Open (Paper)", v: d.arenaOpen.length, cls: "" },
  ].map((k) => '<div class="card"><div class="kpi-label">' + esc(k.l) + '</div><div class="kpi-val ' + k.cls + '">' + k.v + '</div></div>').join("");

  const q = $("watchSearch").value.trim().toLowerCase();
  const f = state.sub.watchlist;
  const rows = [...d.toSellReal, ...d.toBuy, ...d.arenaOpen].filter((r) => (f === "ALL" || r.bucket === f) && (!q || (r.symbol + " " + (r.source||"") + " " + (r.notes||"")).toLowerCase().includes(q)));
  if (!rows.length) { $("watchWrap").innerHTML = '<div class="skeleton">Nothing matching this filter.</div>'; return; }
  $("watchWrap").innerHTML = '<table><thead><tr><th>Role</th><th>Symbol</th><th>Source</th><th class="num">Trigger / Entry</th><th class="num">SL</th><th class="num">Target</th><th>Actions</th></tr></thead><tbody>' +
    rows.map((r, i) => {
      const b = r.bucket==="BUY" ? '<span class="badge badge-emerald">TO BUY</span>' : r.bucket==="REAL_SELL" ? '<span class="badge badge-red">REAL SELL</span>' : '<span class="badge badge-violet">ARENA</span>';
      const src = String(r.source||"").toUpperCase().includes("GEMINI") ? '<span class="badge badge-blue">GEMINI</span>' : '<span class="badge badge-muted">' + esc(r.source||"—") + '</span>';
      return '<tr><td>' + b + '</td><td class="mono"><strong>' + esc(r.symbol) + '</strong></td><td>' + src + '</td><td class="num"><strong>' + fmtInr(r.bucket==="BUY"?r.triggerPrice:r.entryPrice) + '</strong></td><td class="num neg">' + (r.stopLoss?fmtInr(r.stopLoss):"—") + '</td><td class="num pos">' + (r.target?fmtInr(r.target):"—") + '</td><td><div class="toolbar">' +
        (r.bucket==="BUY" ? '<button class="btn-sm" data-buy-idx="' + i + '">Log Buy</button>' : '') +
        '<button class="btn-sm" data-g-idx="' + i + '">Gemini</button>' +
        (r.bucket==="BUY" && r.id ? '<button class="btn-sm btn-ghost" data-rm-id="' + esc(r.id) + '">✕</button>' : '') +
        '</div></td></tr>';
    }).join("") + '</tbody></table>';

  $("watchWrap").querySelectorAll("[data-buy-idx]").forEach((btn) => {
    btn.onclick = () => { const r = rows[Number(btn.dataset.buyIdx)]; openBuyModal({ symbol: r.symbol, price: r.triggerPrice, stopLoss: r.stopLoss, target: r.target, notes: "From Watchlist" }); };
  });
  $("watchWrap").querySelectorAll("[data-g-idx]").forEach((btn) => {
    btn.onclick = async () => {
      const r = rows[Number(btn.dataset.gIdx)]; btn.disabled = true; btn.textContent = "...";
      try {
        const res = await apiFetch("/api/watchlist/gemini-suggest", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol: r.symbol, entryPrice: r.bucket==="BUY"?r.triggerPrice:r.entryPrice, stopLoss: r.stopLoss, target: r.target, source: r.source, pushTelegram: true }) });
        showToast(r.symbol + " → " + res.advice.action + (res.advice.suggested_target?" (₹"+res.advice.suggested_target+")":"") + " · Logged in Alerts");
        loadAlertsTab(true);
      } catch (err) { showErr(String(err)); }
      finally { btn.disabled = false; btn.textContent = "Gemini"; }
    };
  });
  $("watchWrap").querySelectorAll("[data-rm-id]").forEach((btn) => {
    btn.onclick = async () => { try { await apiFetch("/api/watchlist/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: btn.dataset.rmId }) }); showToast("Removed."); loadWatchlistTab(); } catch (err) { showErr(String(err)); } };
  });
}
async function loadWatchlistTab() { try { state.watchData = await apiFetch("/api/watcher"); state.loaded.watchlist = true; renderWatchlist(); } catch (err) { showErr(String(err)); } }

/* ---------- 3. ALERTS ---------- */
function renderAlerts() {
  const ev = state.alertsData?.events || [];
  const counts = { BUY_ALERT: 0, SELL_ALERT: 0, GEMINI_SUGGESTION: 0, IP_MISMATCH: 0 };
  for (const e of ev) counts[e.type] = (counts[e.type] || 0) + 1;
  $("alertCountBadge").textContent = String(ev.length);
  $("alertCountBadge").className = counts.IP_MISMATCH ? "badge badge-amber" : "badge badge-muted";
  $("alertsKpis").innerHTML = [
    { l: "Buy Alerts", v: counts.BUY_ALERT, cls: counts.BUY_ALERT?"pos":"" },
    { l: "Sell / Stop", v: counts.SELL_ALERT, cls: counts.SELL_ALERT?"neg":"" },
    { l: "Gemini Pushes", v: counts.GEMINI_SUGGESTION, cls: "" },
    { l: "IP Mismatch", v: counts.IP_MISMATCH, cls: "" },
  ].map((k) => '<div class="card"><div class="kpi-label">' + esc(k.l) + '</div><div class="kpi-val ' + k.cls + '">' + k.v + '</div></div>').join("");

  const q = $("alertSearch").value.trim().toLowerCase();
  const f = state.sub.alerts;
  const rows = ev.filter((e) => (f === "ALL" || e.type === f) && (!q || (e.symbol + " " + (e.message||"")).toLowerCase().includes(q)));
  if (!rows.length) { $("alertsWrap").innerHTML = '<div class="skeleton">No alert events yet.</div>'; return; }
  $("alertsWrap").innerHTML = '<table><thead><tr><th>Type</th><th>Symbol</th><th class="num">Price</th><th>Message</th><th>IP</th><th>Telegram</th><th>Time</th></tr></thead><tbody>' +
    rows.map((e) => {
      const tb = e.type==="BUY_ALERT"?"badge-emerald":e.type==="SELL_ALERT"?"badge-red":e.type==="GEMINI_SUGGESTION"?"badge-blue":e.type==="IP_MISMATCH"?"badge-amber":"badge-muted";
      return '<tr><td><span class="badge ' + tb + '">' + esc(e.type.replace("_ALERT","").replace("_SUGGESTION","")) + '</span></td><td class="mono"><strong>' + esc(e.symbol) + '</strong></td><td class="num">' + (e.price!=null?fmtInr(e.price):"—") + '</td><td class="wrap-cell">' + esc(e.message) + '</td><td><span class="badge ' + (e.ip_status==="MISMATCH"?"badge-amber":e.ip_status==="MATCHED"?"badge-emerald":"badge-muted") + '">' + esc(e.ip_status||"—") + '</span></td><td><span class="badge ' + (e.telegram_status==="SENT"?"badge-emerald":e.telegram_status==="QUEUED"?"badge-amber":"badge-muted") + '">' + esc(e.telegram_status||"—") + '</span></td><td class="muted">' + esc(fmtIst(e.created_at)) + '</td></tr>';
    }).join("") + '</tbody></table>';
}
async function loadAlertsTab(silent = false) {
  try {
    const d = await apiFetch("/api/alerts");
    const sig = JSON.stringify((d.events||[]).slice(0,10));
    if (silent && state.alertsSig && sig !== state.alertsSig) showToast("New alert arrived!");
    state.alertsSig = sig; state.alertsData = d; state.loaded.alerts = true; renderAlerts();
  } catch (err) { if (!silent) showErr(String(err)); }
}

/* ---------- 4. ARENA (PAPER ONLY) ---------- */
function renderArena() {
  const arena = state.arenaData;
  if (!arena || !arena.tracks) return;
  $("arenaUpdatedAt").textContent = "Updated " + fmtIst(arena.updated_at) + " · Virtual capital " + fmtInr(arena.starting_capital_inr) + " per track";
  const q = $("arenaSearch").value.trim().toLowerCase();
  const opens = [], closed = [];
  const tRows = Object.entries(arena.tracks).map(([k, t]) => {
    const p = t.portfolio || {}, start = Number(p.starting_capital_inr || arena.starting_capital_inr || 5000);
    const eq = p.daily_equity?.length ? Number(p.daily_equity[p.daily_equity.length-1].equity_inr) : Number(p.cash_inr || start);
    const ret = start > 0 ? ((eq - start) / start) * 100 : 0;
    (p.open_positions||[]).forEach((x) => opens.push({ track: TRACK_LABELS[k]||k, key: k, ...x }));
    (p.closed_trades||[]).forEach((x) => closed.push({ track: TRACK_LABELS[k]||k, ...x }));
    return '<tr><td><strong>' + esc(TRACK_LABELS[k]||k) + '</strong></td><td class="num"><strong>' + fmtInr(eq) + '</strong></td><td class="num ' + (ret>0?"pos":ret<0?"neg":"muted") + '">' + (ret>=0?"+":"") + ret.toFixed(2) + '%</td><td class="num">' + fmtInr(p.cash_inr) + '</td><td class="num muted">' + fmtInr(p.total_charges_inr) + '</td><td class="num muted">' + fmtInr(t.max_drawdown_inr) + '</td><td class="num">' + (p.open_positions?.length||0) + '</td><td class="num">' + (p.closed_trades?.length||0) + '</td></tr>';
  }).join("");
  $("arenaTracksWrap").innerHTML = '<table><thead><tr><th>Track (Paper)</th><th class="num">Equity</th><th class="num">Return</th><th class="num">Cash</th><th class="num">Fees</th><th class="num">Max DD</th><th class="num">Open</th><th class="num">Closed</th></tr></thead><tbody>' + tRows + '</tbody></table>';

  const fOpen = opens.filter((o) => !q || (o.symbol + " " + o.track).toLowerCase().includes(q));
  $("arenaOpenWrap").innerHTML = fOpen.length
    ? '<table><thead><tr><th>Track</th><th>Symbol</th><th class="num">Qty</th><th class="num">Entry</th><th class="num">SL</th><th class="num">Target</th><th class="num">Risk</th><th>Action</th></tr></thead><tbody>' +
      fOpen.map((o, i) => '<tr><td><span class="badge badge-violet">' + esc(o.track) + '</span></td><td class="mono"><strong>' + esc(o.symbol) + '</strong></td><td class="num">' + o.qty + '</td><td class="num">' + fmtInr(o.entry_price) + '</td><td class="num neg">' + fmtInr(o.stop_loss) + '</td><td class="num pos">' + fmtInr(o.target) + '</td><td class="num">' + fmtInr(o.risk_inr) + '</td><td><button class="btn-sm" data-ag-idx="' + i + '">Gemini</button></td></tr>').join("") + '</tbody></table>'
    : '<div class="skeleton">No open Arena positions.</div>';
  $("arenaOpenWrap").querySelectorAll("[data-ag-idx]").forEach((btn) => {
    btn.onclick = async () => {
      const o = fOpen[Number(btn.dataset.agIdx)]; btn.disabled = true; btn.textContent = "...";
      try {
        const res = await apiFetch("/api/watchlist/gemini-suggest", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol: o.symbol, entryPrice: o.entry_price, stopLoss: o.stop_loss, target: o.target, source: o.key==="gemini_research"?"GEMINI":"ARENA:"+o.key, pushTelegram: o.key==="gemini_research" }) });
        showToast(o.symbol + " → " + res.advice.action + " · Logged in Alerts");
      } catch (err) { showErr(String(err)); }
      finally { btn.disabled = false; btn.textContent = "Gemini"; }
    };
  });

  const latest = (arena.gemini_buy_logs || [])[arena.gemini_buy_logs.length - 1];
  if (latest) {
    $("geminiLogMeta").textContent = latest.date + " · Regime: " + (latest.regime||"—") + " · AI: " + (latest.used_ai?"Yes":"Fallback");
    const fp = (latest.picks||[]).filter((p) => !q || (p.symbol+" "+p.decision).toLowerCase().includes(q));
    $("geminiPicksWrap").innerHTML = '<table><thead><tr><th class="num">#</th><th>Symbol</th><th>Decision</th><th class="num">Conf</th><th>Entered</th><th>Rationale</th></tr></thead><tbody>' +
      fp.map((p) => '<tr><td class="num muted">' + p.rank + '</td><td class="mono"><strong>' + esc(p.symbol) + '</strong></td><td><span class="badge ' + (p.decision==="BUY"?"badge-emerald":p.decision==="WATCH"?"badge-amber":"badge-muted") + '">' + esc(p.decision) + '</span></td><td class="num">' + p.confidence + '/10</td><td>' + (p.entered?'<span class="badge badge-violet">YES</span>':'no') + '</td><td class="wrap-cell">' + esc(p.why_buy||"") + '</td></tr>').join("") + '</tbody></table>';
  }
  const fCl = closed.filter((c) => !q || (c.symbol+" "+c.track).toLowerCase().includes(q));
  $("arenaClosedWrap").innerHTML = fCl.length
    ? '<table><thead><tr><th>Track</th><th>Symbol</th><th class="num">Qty</th><th class="num">Entry</th><th class="num">Exit</th><th class="num">Net P&amp;L</th><th>Reason</th></tr></thead><tbody>' + fCl.slice(-30).reverse().map((c) => '<tr><td>' + esc(c.track) + '</td><td class="mono"><strong>' + esc(c.symbol) + '</strong></td><td class="num">' + c.qty + '</td><td class="num">' + fmtInr(c.entry_price) + '</td><td class="num">' + fmtInr(c.exit_price) + '</td><td class="num ' + ((c.net_pnl_inr||0)>=0?"pos":"neg") + '">' + fmtInr(c.net_pnl_inr) + '</td><td class="muted">' + esc(c.exit_reason||c.reason||"") + '</td></tr>').join("") + '</tbody></table>'
    : '<div class="skeleton">No closed Arena trades yet.</div>';
}
async function loadArenaTab() { try { state.arenaData = await apiFetch("/api/arena"); state.loaded.arena = true; renderArena(); } catch (err) { showErr(String(err)); } }

/* ---------- 5. DB EXPLORER ---------- */
async function loadDbMeta(force = false) {
  try {
    const d = await apiFetch("/api/meta" + (force ? "?refresh=1" : ""));
    state.loaded.db = true;
    if (d.overview) $("sidebarDbMeta").textContent = Number(d.overview.unique_symbols||0) + " syms · " + Number(d.overview.total_rows||0).toLocaleString() + " bars · " + (d.overview.latest_date||"—");
    $("presetList").innerHTML = "";
    (d.presets||[]).forEach((p) => {
      const b = document.createElement("button"); b.className = "preset-btn";
      b.innerHTML = "<span>" + esc(p.label) + "</span><small>" + esc(p.description) + "</small>";
      b.onclick = () => { $("sql").value = p.sql; runQuery(p.sql); };
      $("presetList").appendChild(b);
    });
    $("tableList").innerHTML = "";
    (d.tables||[]).forEach((t) => {
      const c = document.createElement("div"); c.className = "tbl-card";
      c.innerHTML = '<div class="tbl-head"><strong>' + esc(t.name) + '</strong><span class="muted">~' + Number(t.estimatedRows).toLocaleString() + '</span></div><div class="tbl-cols">' + t.columns.map((col) => "<div><span>" + esc(col.name) + "</span><span>" + esc(col.type) + "</span></div>").join("") + '</div>';
      c.querySelector(".tbl-head").onclick = () => { const q = "SELECT * FROM " + t.name + " LIMIT 100"; $("sql").value = q; runQuery(q); };
      $("tableList").appendChild(c);
    });
    if (!$("sql").value && d.presets?.[0]) $("sql").value = d.presets[0].sql;
    $("dbStatusText").textContent = d.dbFile + " (" + fmtBytes(d.dbSizeBytes) + ")" + (d.cached?" · cached":"");
  } catch (err) { $("dbErrorText").textContent = String(err); $("dbErrorBox").classList.remove("hidden"); }
}

function getDbRows() {
  const f = $("filterInput").value.trim().toLowerCase();
  let rows = state.dbResult.rows || [];
  if (f) rows = rows.filter((r) => state.dbResult.columns.some((c) => String(r[c]??"").toLowerCase().includes(f)));
  if (state.sortState.col) {
    const { col, dir } = state.sortState;
    rows = [...rows].sort((a,b) => { const av=a[col],bv=b[col]; if(av==null&&bv==null)return 0; if(av==null)return 1; if(bv==null)return -1; return typeof av==="number"&&typeof bv==="number" ? (av-bv)*dir : String(av).localeCompare(String(bv))*dir; });
  }
  return rows;
}
function renderDbTable() {
  const cols = state.dbResult.columns || [], rows = getDbRows();
  if (!cols.length) { $("dbTableWrap").innerHTML = '<div class="skeleton">0 rows.</div>'; return; }
  const numCols = new Set(cols.filter((c) => rows.slice(0,20).some((r) => typeof r[c]==="number")));
  let html = "<table><thead><tr>" + cols.map((c) => '<th data-col="' + esc(c) + '" class="sortable ' + (numCols.has(c)?"num":"") + '">' + esc(c) + (state.sortState.col===c?(state.sortState.dir>0?" ▲":" ▼"):"") + '</th>').join("") + "</tr></thead><tbody>";
  for (const r of rows) html += "<tr>" + cols.map((c) => r[c]==null ? '<td class="muted">NULL</td>' : '<td class="mono ' + (numCols.has(c)?"num":"") + ' ' + (/pct$/i.test(c)&&typeof r[c]==="number"?(r[c]>0?"pos":r[c]<0?"neg":""):"") + '">' + esc(typeof r[c]==="object"?JSON.stringify(r[c]):r[c]) + '</td>').join("") + "</tr>";
  $("dbTableWrap").innerHTML = html + "</tbody></table>";
  $("dbTableWrap").querySelectorAll("th").forEach((th) => { th.onclick = () => { const c = th.dataset.col; state.sortState = { col: c, dir: state.sortState.col===c ? state.sortState.dir*-1 : 1 }; renderDbTable(); }; });
  $("dbStatusText").textContent = rows.length + " row(s) · " + state.dbResult.elapsedMs + " ms" + (state.dbResult.truncated?" · truncated":"");
}
async function runQuery(sqlOverride) {
  const sql = (sqlOverride ?? $("sql").value).trim(); if (!sql) return;
  $("dbErrorBox").classList.add("hidden"); $("runBtn").disabled = true;
  try { state.dbResult = await apiFetch("/api/query", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sql, limit: Number($("limitSelect").value)||500 }) }); state.sortState = { col: null, dir: 1 }; renderDbTable(); }
  catch (err) { $("dbErrorText").textContent = String(err); $("dbErrorBox").classList.remove("hidden"); }
  finally { $("runBtn").disabled = false; }
}
function toCsv() {
  const cols = state.dbResult.columns||[], rows = getDbRows();
  const cEsc = (v) => { const s = v==null?"":typeof v==="object"?JSON.stringify(v):String(v); return /[",\\n\\r]/.test(s) ? '"'+s.replace(/"/g,'""')+'"' : s; };
  return [cols.map(cEsc).join(","), ...rows.map((r) => cols.map((c) => cEsc(r[c])).join(","))].join("\\n");
}
function dl(name, txt, type) { const a=document.createElement("a"); a.href=URL.createObjectURL(new Blob([txt],{type})); a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),1000); }

/* ---------- 6. SYSTEM ---------- */
function jobBadge(s) { return s==="COMPLETED"||s==="SENT"?"badge-emerald":s==="RUNNING"?"badge-blue":s==="RETRYING"||s==="PENDING"?"badge-amber":s==="FAILED"?"badge-red":"badge-muted"; }
async function loadSystemTab(onlyJobs = false) {
  try {
    const d = await apiFetch("/api/jobs");
    state.jobsData = d; if (!onlyJobs) state.loaded.system = true;
    const st = d.stats || {};
    $("schedBadge").className = d.schedulerEnabled ? "badge badge-emerald" : "badge badge-muted";
    $("schedBadge").innerHTML = d.schedulerEnabled ? '<span class="dot pulse"></span>SCHEDULER ON' : 'SCHEDULER OFF';
    $("workerBusyBadge").textContent = d.workerBusy ? "RUNNING" : "IDLE";
    $("jobStatsText").textContent = "OK: " + (st.completed||0) + " · Run: " + (st.running||0) + " · Retry: " + (st.retrying||0) + " · Fail: " + (st.failed||0);
    const bad = (st.failed||0) + (st.retrying||0);
    $("jobsFailBadge").textContent = String(bad); $("jobsFailBadge").classList.toggle("hidden", bad === 0);

    const jobs = d.jobs || [];
    const renderJobTable = (list, elId) => {
      $(elId).innerHTML = list.length
        ? '<table><thead><tr><th>#</th><th>Job</th><th>Trigger</th><th>Status</th><th class="num">Try</th><th>Scheduled</th><th class="num">Dur</th><th>Info</th><th>Act</th></tr></thead><tbody>' +
          list.map((j) => '<tr><td class="mono muted">' + j.id + '</td><td class="mono"><strong>' + esc(j.job_name) + '</strong>' + (j.payload_json?' <span class="muted">'+esc(j.payload_json)+'</span>':'') + '</td><td class="muted">' + esc(j.trigger) + '</td><td><span class="badge ' + jobBadge(j.status) + '">' + esc(j.status) + '</span></td><td class="num">' + j.attempt + '/' + j.max_attempts + '</td><td class="muted">' + esc(fmtIst(j.scheduled_for)) + '</td><td class="num muted">' + (j.duration_ms!=null?(j.duration_ms<1000?j.duration_ms+"ms":(j.duration_ms/1000).toFixed(1)+"s"):"—") + '</td><td class="wrap-cell">' + esc(j.error || (j.next_retry_at?"Next "+fmtIst(j.next_retry_at):"—")) + '</td><td>' + ((j.status==="FAILED"||j.status==="CANCELLED"||j.status==="COMPLETED")?'<button class="btn-sm" data-jact="retry" data-jid="'+j.id+'">Retry</button>':(j.status==="PENDING"||j.status==="RETRYING")?'<button class="btn-sm" data-jact="cancel" data-jid="'+j.id+'">Cancel</button>':'') + '</td></tr>').join("") + '</tbody></table>'
        : '<div class="skeleton">No jobs yet.</div>';
      $(elId).querySelectorAll("[data-jact]").forEach((b) => { b.onclick = async () => { try { await apiFetch("/api/jobs/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: Number(b.dataset.jid), action: b.dataset.jact }) }); showToast("Updated job #" + b.dataset.jid); loadSystemTab(); } catch (err) { showErr(String(err)); } }; });
    };
    renderJobTable(jobs, "jobRunsWrap");
    renderJobTable(jobs.filter((j) => ["ingest","backfill-2y","backfill-symbol"].includes(j.job_name)), "backfillJobsWrap");
    if (onlyJobs) return;

    $("pm2WorkersGrid").innerHTML = (d.pm2Workers || []).map((w) => '<div class="card"><div class="kpi-label"><strong style="font-family:var(--mono);color:var(--foreground)">' + esc(w.name) + '</strong><span class="badge ' + (w.status==="online"?"badge-emerald":"badge-muted") + '">' + esc(w.status.toUpperCase()) + '</span></div><div class="kpi-val" style="font-size:18px">' + w.memMb + ' MB</div><div class="kpi-sub">Restarts: ' + w.restarts + ' · Up: ' + (w.status==="online"?fmtUptime(w.uptimeMs):"—") + '</div></div>').join("") || '<div class="card muted">PM2 unavailable.</div>';
    $("outboxBadge").textContent = (d.outboxPending||0) + " PENDING";
    $("outboxBadge").className = d.outboxPending ? "badge badge-amber" : "badge badge-emerald";
    const ob = d.outbox || [];
    $("outboxWrap").innerHTML = ob.length
      ? '<table><thead><tr><th>#</th><th>Status</th><th class="num">Try</th><th>Created</th><th>Message</th><th>Error</th></tr></thead><tbody>' + ob.map((m) => '<tr><td class="mono muted">' + m.id + '</td><td><span class="badge ' + jobBadge(m.status) + '">' + esc(m.status) + '</span></td><td class="num">' + m.attempts + '/' + m.max_attempts + '</td><td class="muted">' + esc(fmtIst(m.created_at)) + '</td><td class="wrap-cell">' + esc(String(m.message||"").slice(0,120)) + '</td><td class="wrap-cell">' + esc(m.last_error||"—") + '</td></tr>').join("") + '</tbody></table>'
      : '<div class="skeleton">Outbox is empty.</div>';
  } catch (err) { showErr(String(err)); }
}

function renderRam(d) {
  $("ramSummaryText").textContent = d.usedMb + "/" + d.totalMb + " MB (" + d.usedPct + "%) · Avail: " + d.availableMb + " MB · Cache: " + d.cachedMb + " MB · Cleanable: " + d.cleanableAppCount + " (~" + d.cleanableAppMb + " MB)";
  $("ramTableWrap").innerHTML = '<table><thead><tr><th class="num">PID</th><th>Process</th><th>Type</th><th class="num">RAM</th><th class="num">%</th><th>Age</th><th>Action</th></tr></thead><tbody>' +
    (d.topProcesses||[]).map((p) => '<tr><td class="num mono muted">' + p.pid + '</td><td class="mono"><strong>' + esc(p.name) + '</strong></td><td><span class="badge ' + (p.category==="AGY"?"badge-blue":p.category==="ANDROID_APP"?"badge-amber":"badge-muted") + '">' + esc(p.category) + '</span></td><td class="num"><strong>' + p.rssMb + ' MB</strong></td><td class="num muted">' + p.pctMem + '%</td><td class="muted">' + esc(p.elapsed) + '</td><td>' + (p.cleanable?'<button class="btn-sm" data-kill-pid="' + p.pid + '">Clean</button>':'<span class="badge badge-muted">' + esc(p.reason) + '</span>') + '</td></tr>').join("") + '</tbody></table>';
  $("ramTableWrap").querySelectorAll("[data-kill-pid]").forEach((b) => { b.onclick = async () => { b.disabled = true; try { const r = await apiFetch("/api/ram/kill", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pid: Number(b.dataset.killPid) }) }); showToast("Closed " + r.killed.name); renderRam(r.snapshot); } catch (err) { showErr(String(err)); } finally { b.disabled = false; } }; });
}
async function loadRamTab() { try { renderRam(await apiFetch("/api/ram")); } catch (err) { showErr(String(err)); } }
async function loadLogs() {
  try {
    const d = await apiFetch("/api/logs?worker=" + $("logWorkerSelect").value + "&stream=" + $("logStreamSelect").value + "&lines=" + $("logLinesSelect").value);
    $("logFileMeta").textContent = d.exists ? ("logs/" + d.file + " (" + fmtBytes(d.sizeBytes) + ")") : ("logs/" + d.file + " not found");
    $("logPre").textContent = d.lines?.length ? d.lines.join("\\n") : "(empty)";
    $("logPre").scrollTop = $("logPre").scrollHeight;
  } catch (err) { $("logPre").textContent = String(err); }
}

/* ---------- 7. SETTINGS (COMPACT ONE-LINE) ---------- */
const SETTING_GROUPS = [
  { title: "Risk & Capital", keys: ["total_capital_inr", "max_risk_inr", "max_open_positions", "min_risk_reward", "min_hold_days", "max_hold_days"] },
  { title: "Watcher & AI", keys: ["watcher_interval_seconds", "eod_sync_top_alerts", "sandbox_mode", "gemini_model", "GEMINI_API_KEY", "PRICE_FEED_URL"] },
  { title: "Telegram Alerts", keys: ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"] },
  { title: "Security & Network", keys: ["ALLOWED_STATIC_IP", "DB_EXPLORER_PASSWORD"] },
];
async function loadSettingsTab() {
  try {
    const d = await apiFetch("/api/settings");
    state.loaded.settings = true; state.dirtySettings = {}; state.dirtyEnv = {};
    $("setupBanner").classList.toggle("hidden", !d.setupNeeded);
    const byKey = new Map((d.fields||[]).map((f) => [f.key, f]));
    $("settingsGroups").innerHTML = SETTING_GROUPS.map((g) => {
      const lines = g.keys.map((k) => {
        const f = byKey.get(k); if (!f) return "";
        const st = f.storage === "env" ? d.envStatus?.[k] : null;
        const val = f.storage === "env" ? (st?.value ?? "") : d.settings?.[k];
        const pill = f.storage === "env"
          ? (st?.isSet ? '<span class="badge badge-emerald">ENV ' + esc(st.hint||"SET") + '</span>' : '<span class="badge badge-amber">ENV UNSET</span>')
          : '<span class="badge badge-blue">JSON</span>';
        const input = f.type === "boolean"
          ? '<label style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" data-store="' + f.storage + '" data-key="' + f.key + '"' + (val?" checked":"") + ' /><span>' + (val?"Enabled":"Disabled") + '</span></label>'
          : f.type === "secret"
            ? '<input type="password" autocomplete="new-password" data-store="env" data-key="' + f.key + '" placeholder="Leave blank to keep current" />'
            : '<input type="' + f.type + '" step="any" data-store="' + f.storage + '" data-key="' + f.key + '" value="' + esc(val??"") + '" placeholder="' + esc(f.placeholder||"") + '" />';
        return '<div class="setting-line"><div class="setting-name"><span>' + esc(f.label) + '</span><span class="info-icon" tabindex="0" data-tip="' + esc(f.info) + '">i</span></div><div>' + pill + '</div><div>' + input + '</div></div>';
      }).join("");
      return '<div class="settings-group"><div class="settings-group-title">' + esc(g.title) + '</div>' + lines + '</div>';
    }).join("");
    $("settingsGroups").querySelectorAll("[data-store]").forEach((el) => {
      el.addEventListener("change", () => {
        const store = el.dataset.store, key = el.dataset.key;
        if (store === "json") state.dirtySettings[key] = el.type==="checkbox" ? el.checked : el.type==="number" ? Number(el.value) : el.value;
        else state.dirtyEnv[key] = el.value;
      });
    });
  } catch (err) { showErr(String(err)); }
}

/* ---------- EVENTS ---------- */
document.querySelectorAll(".nav-btn").forEach((b) => { b.onclick = () => selectTab(b.dataset.tab); });
document.querySelectorAll(".subtabs").forEach((grp) => {
  grp.querySelectorAll(".subtab").forEach((b) => { b.onclick = () => switchSubTab(grp.dataset.subtabs, b.dataset.sub); });
});
$("menuBtn").onclick = () => { $("sidebar").classList.toggle("open"); $("sidebarBackdrop").classList.toggle("open"); };
$("sidebarBackdrop").onclick = closeSidebar;
$("themeBtn").onclick = () => applyTheme(document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light");
$("headerSignInBtn").onclick = openLoginModal; $("bannerSignInBtn").onclick = openLoginModal; $("cancelLoginBtn").onclick = closeLoginModal;
$("loginModal").addEventListener("click", (e) => { if (e.target === $("loginModal")) closeLoginModal(); });
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault(); $("loginErr").textContent = "";
  try {
    const r = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: $("pwInput").value }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { $("loginErr").textContent = d.error || "Invalid password."; return; }
    $("pwInput").value = ""; state.authed = true; closeLoginModal(); renderChrome(); showToast("Signed in."); loadTab(state.activeTab, true);
  } catch { $("loginErr").textContent = "Network error."; }
});
$("headerLogoutBtn").onclick = async () => { await fetch("/api/logout", { method: "POST" }).catch(()=>{}); state.authed = false; state.loaded = {}; stopTimers(); renderChrome(); showToast("Logged out."); };

$("openBuyModalBtn").onclick = () => openBuyModal();
$("cancelBuyBtn").onclick = () => $("buyModal").classList.remove("open");
$("buyModal").addEventListener("click", (e) => { if (e.target === $("buyModal")) $("buyModal").classList.remove("open"); });
$("buyForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await apiFetch("/api/trades/buy", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol: $("bSym").value, qty: Number($("bQty").value), entryPrice: Number($("bEntry").value), stopLoss: Number($("bSl").value), target: Number($("bTgt").value), notes: $("bNotes").value }) });
    $("buyModal").classList.remove("open"); showToast("Real buy logged in trade_log."); loadPortfolioTab(); loadWatchlistTab();
  } catch (err) { showErr(String(err)); }
});

$("refreshPortfolioBtn").onclick = loadPortfolioTab;
$("tradeSearch").addEventListener("input", renderTradeLog);
$("refreshWatchBtn").onclick = loadWatchlistTab;
$("watchSearch").addEventListener("input", renderWatchlist);
$("toggleAddWatchBtn").onclick = () => $("addWatchCard").classList.toggle("hidden");
$("saveWatchBtn").onclick = async () => {
  try {
    await apiFetch("/api/watchlist/add", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol: $("wSym").value, price: Number($("wPrice").value), stopLoss: $("wSl").value?Number($("wSl").value):null, target: $("wTgt").value?Number($("wTgt").value):null, source: $("wSource").value, notes: $("wNotes").value }) });
    $("wSym").value=""; $("wPrice").value=""; $("wSl").value=""; $("wTgt").value=""; $("wNotes").value=""; $("addWatchCard").classList.add("hidden");
    showToast("Saved to Watchlist."); loadWatchlistTab();
  } catch (err) { showErr(String(err)); }
};

$("refreshAlertsBtn").onclick = () => loadAlertsTab(false);
$("alertSearch").addEventListener("input", renderAlerts);
$("toggleLiveBtn").onclick = () => {
  state.liveEnabled = !state.liveEnabled;
  $("toggleLiveBtn").textContent = state.liveEnabled ? "Pause" : "Resume";
  $("liveIndicator").className = state.liveEnabled ? "badge badge-emerald" : "badge badge-muted";
  if (state.activeTab === "alerts") selectTab("alerts");
};
$("refreshArenaBtn").onclick = loadArenaTab;
$("arenaSearch").addEventListener("input", renderArena);

$("runBtn").onclick = () => runQuery();
$("refreshMetaBtn").onclick = () => loadDbMeta(true);
$("symbolBtn").onclick = async () => { const raw=$("symbolInput").value.trim(); if(!raw)return; try { const d=await apiFetch("/api/symbol?q="+encodeURIComponent(raw)); $("sql").value=d.sql; state.dbResult=d; state.sortState={col:null,dir:1}; renderDbTable(); } catch(err){ $("dbErrorText").textContent=String(err); $("dbErrorBox").classList.remove("hidden"); } };
$("symbolInput").addEventListener("keydown", (e) => { if (e.key === "Enter") $("symbolBtn").click(); });
$("sql").addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); runQuery(); } });
$("filterInput").addEventListener("input", renderDbTable);
$("copyCsvBtn").onclick = async () => { try { await navigator.clipboard.writeText(toCsv()); showToast("Copied CSV."); } catch (err) { showErr(String(err)); } };
$("dlCsvBtn").onclick = () => dl("agy_duckdb_export.csv", toCsv(), "text/csv;charset=utf-8");
$("dlJsonBtn").onclick = () => dl("agy_duckdb_export.json", JSON.stringify(getDbRows(), null, 2), "application/json");

document.querySelectorAll("[data-run-job]").forEach((btn) => {
  btn.onclick = async () => {
    btn.disabled = true;
    try { const r = await apiFetch("/api/jobs/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job: btn.dataset.runJob }) }); showToast("Queued " + btn.dataset.runJob + " (#" + r.job.id + ")."); loadSystemTab(false); }
    catch (err) { showErr(String(err)); }
    finally { btn.disabled = false; }
  };
});
$("backfillSymBtn").onclick = async () => {
  const sym = $("backfillSymInput").value.trim(); if (!sym) return;
  try { const r = await apiFetch("/api/jobs/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job: "backfill-symbol", symbol: sym }) }); showToast("Queued backfill for " + sym.toUpperCase() + " (#" + r.job.id + ")."); $("backfillSymInput").value = ""; loadSystemTab(true); }
  catch (err) { showErr(String(err)); }
};

$("refreshSystemBtn").onclick = () => { loadSystemTab(); if (state.sub.system==="ram") loadRamTab(); if (state.sub.system==="logs") loadLogs(); };
$("refreshRamBtn").onclick = loadRamTab;
$("cleanCacheBtn").onclick = async () => { try { const r = await apiFetch("/api/ram/clean", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "cache" }) }); showToast("Freed ~" + r.cache.freedMb + " MB cache."); renderRam(r.snapshot); } catch (err) { showErr(String(err)); } };
$("cleanAppsBtn").onclick = async () => { try { const r = await apiFetch("/api/ram/clean", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "apps" }) }); showToast("Closed " + r.apps.killed.length + " idle app(s) (~" + r.apps.estimatedFreedMb + " MB)."); renderRam(r.snapshot); } catch (err) { showErr(String(err)); } };
$("flushOutboxBtn").onclick = async () => { try { const r = await apiFetch("/api/outbox/flush", { method: "POST" }); showToast("Sent " + r.sent + ", remaining " + r.remaining); loadSystemTab(); } catch (err) { showErr(String(err)); } };
$("refreshLogsBtn").onclick = loadLogs; $("logWorkerSelect").onchange = loadLogs; $("logStreamSelect").onchange = loadLogs; $("logLinesSelect").onchange = loadLogs;

$("reloadSettingsBtn").onclick = loadSettingsTab;
$("saveSettingsBtn").onclick = async () => {
  $("saveSettingsBtn").disabled = true;
  try {
    const r = await apiFetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settings: state.dirtySettings, env: state.dirtyEnv }) });
    showToast("Saved" + (r.updatedEnvKeys?.length ? " (.env: " + r.updatedEnvKeys.join(", ") + ")" : "") + ".");
    loadSettingsTab();
  } catch (err) { showErr(String(err)); }
  finally { $("saveSettingsBtn").disabled = false; }
};

/* ---------- BOOT ---------- */
try { applyTheme(localStorage.getItem(THEME_KEY) || "dark"); } catch {}
try { const saved = localStorage.getItem(TAB_KEY); if (saved && TAB_META[saved]) state.activeTab = saved; } catch {}
renderChrome();
if (!state.authEnabled || state.authed) {
  loadTab(state.activeTab);
  apiFetch("/api/watcher").then((d) => { $("watchCountBadge").textContent = String((d.counts?.toBuy||0)+(d.counts?.toSellReal||0)+(d.counts?.arenaOpen||0)); }).catch(()=>{});
  apiFetch("/api/alerts").then((d) => { const ev=d.events||[]; state.alertsData=d; state.alertsSig=JSON.stringify(ev.slice(0,10)); $("alertCountBadge").textContent=String(ev.length); $("alertCountBadge").className=ev.some(e=>e.type==="IP_MISMATCH")?"badge badge-amber":"badge badge-muted"; }).catch(()=>{});
  if (state.activeTab === "alerts" && state.liveEnabled) state.liveTimer = setInterval(() => { if (!document.hidden) loadAlertsTab(true); }, 10000);
}
</script>
</body>
</html>`;
}
