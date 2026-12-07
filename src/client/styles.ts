const DARK_VARS = `
  --hv-bg: var(--dsw-alias-bg-base, rgb(21, 21, 23));
  --hv-surface: var(--dsw-alias-bg-layer-1, rgb(30, 30, 32));
  --hv-surface-2: var(--dsw-alias-bg-layer-2, rgb(38, 38, 41));
  --hv-subtle: var(--dsw-alias-card-fill, rgb(33, 33, 36));
  --hv-subtle-2: var(--dsw-alias-bg-module-platform, rgb(46, 47, 50));
  --hv-hover: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.07));
  --hv-text: var(--dsw-alias-label-primary, rgb(245, 247, 250));
  --hv-muted: var(--dsw-alias-label-secondary, rgb(186, 191, 198));
  --hv-tertiary: var(--dsw-alias-label-tertiary, rgb(142, 148, 156));
  --hv-border-soft: var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.06));
  --hv-border: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.11));
  --hv-border-strong: var(--dsw-alias-border-l3, rgba(255, 255, 255, 0.17));
  --hv-accent: var(--dsw-alias-button-info-fill, rgb(96, 150, 255));
  --hv-accent-hover: rgb(118, 166, 255);
  --hv-accent-soft: rgba(96, 150, 255, 0.16);
  --hv-violet: rgb(176, 148, 255);
  --hv-violet-fill: rgb(139, 92, 246);
  --hv-violet-soft: rgba(176, 148, 255, 0.16);
  --hv-ok: rgb(74, 214, 132);
  --hv-ok-fill: rgb(22, 163, 74);
  --hv-ok-soft: rgba(34, 197, 94, 0.15);
  --hv-warn: rgb(245, 178, 56);
  --hv-warn-fill: rgb(217, 119, 6);
  --hv-warn-soft: rgba(245, 158, 11, 0.16);
  --hv-danger: rgb(248, 113, 113);
  --hv-danger-soft: rgba(239, 68, 68, 0.15);
  --hv-info: rgb(110, 162, 255);
  --hv-info-soft: rgba(110, 162, 255, 0.16);
  --hv-off: rgb(142, 148, 156);
  --hv-off-soft: rgba(142, 148, 156, 0.16);
  --hv-code-bg: rgb(22, 22, 25);
  --hv-shadow-sm: 0 1px 3px rgba(0, 0, 0, 0.28);
  --hv-shadow-md: 0 10px 28px rgba(0, 0, 0, 0.44);
  --hv-shadow-lg: 0 22px 54px rgba(0, 0, 0, 0.62);

  --tier-ctrl-accent: rgb(110, 162, 255);
  --tier-ctrl-wash: linear-gradient(180deg, rgba(86, 134, 254, 0.15) 0%, rgba(86, 134, 254, 0.02) 100%);
  --tier-ctrl-border: rgba(110, 162, 255, 0.32);
  --tier-ctrl-pill-bg: rgba(110, 162, 255, 0.16);

  --tier-gw-accent: rgb(176, 148, 255);
  --tier-gw-wash: linear-gradient(180deg, rgba(167, 139, 250, 0.15) 0%, rgba(167, 139, 250, 0.02) 100%);
  --tier-gw-border: rgba(176, 148, 255, 0.32);
  --tier-gw-pill-bg: rgba(176, 148, 255, 0.16);

  --tier-obs-accent: rgb(74, 214, 132);
  --tier-obs-wash: linear-gradient(180deg, rgba(34, 197, 94, 0.14) 0%, rgba(34, 197, 94, 0.02) 100%);
  --tier-obs-border: rgba(74, 214, 132, 0.30);
  --tier-obs-pill-bg: rgba(74, 214, 132, 0.15);
`

export const CSS = `
.hv_root {
  --hv-bg: var(--dsw-alias-bg-base, rgb(255, 255, 255));
  --hv-surface: var(--dsw-alias-bg-layer-1, rgb(255, 255, 255));
  --hv-surface-2: var(--dsw-alias-bg-layer-2, rgb(255, 255, 255));
  --hv-subtle: var(--dsw-alias-card-fill, rgb(250, 250, 251));
  --hv-subtle-2: var(--dsw-alias-bg-module-platform, rgb(245, 246, 247));
  --hv-hover: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
  --hv-text: var(--dsw-alias-label-primary, rgb(15, 17, 21));
  --hv-muted: var(--dsw-alias-label-secondary, rgb(97, 102, 107));
  --hv-tertiary: var(--dsw-alias-label-tertiary, rgb(129, 133, 140));
  --hv-border-soft: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.05));
  --hv-border: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.09));
  --hv-border-strong: var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.14));
  --hv-accent: var(--dsw-alias-button-info-fill, rgb(65, 118, 230));
  --hv-accent-hover: rgb(52, 104, 216);
  --hv-accent-soft: rgba(65, 118, 230, 0.11);
  --hv-violet: rgb(124, 58, 237);
  --hv-violet-fill: rgb(124, 58, 237);
  --hv-violet-soft: rgba(124, 58, 237, 0.10);
  --hv-ok: rgb(21, 148, 71);
  --hv-ok-fill: rgb(22, 163, 74);
  --hv-ok-soft: rgba(34, 197, 94, 0.12);
  --hv-warn: rgb(202, 118, 18);
  --hv-warn-fill: rgb(234, 138, 12);
  --hv-warn-soft: rgba(245, 158, 11, 0.13);
  --hv-danger: rgb(220, 38, 38);
  --hv-danger-soft: rgba(236, 19, 19, 0.10);
  --hv-info: rgb(65, 118, 230);
  --hv-info-soft: rgba(65, 118, 230, 0.11);
  --hv-off: rgb(118, 123, 132);
  --hv-off-soft: rgba(118, 123, 132, 0.13);
  --hv-code-bg: rgb(246, 247, 249);
  --hv-shadow-sm: 0 1px 3px rgba(15, 17, 21, 0.03);
  --hv-shadow-md: 0 8px 24px rgba(15, 17, 21, 0.10);
  --hv-shadow-lg: 0 18px 48px rgba(15, 17, 21, 0.22);

  --tier-ctrl-accent: rgb(65, 118, 230);
  --tier-ctrl-wash: linear-gradient(180deg, rgba(65, 118, 230, 0.075) 0%, rgba(65, 118, 230, 0.015) 100%);
  --tier-ctrl-border: rgba(65, 118, 230, 0.24);
  --tier-ctrl-pill-bg: rgba(65, 118, 230, 0.11);

  --tier-gw-accent: rgb(124, 58, 237);
  --tier-gw-wash: linear-gradient(180deg, rgba(124, 58, 237, 0.075) 0%, rgba(124, 58, 237, 0.015) 100%);
  --tier-gw-border: rgba(124, 58, 237, 0.24);
  --tier-gw-pill-bg: rgba(124, 58, 237, 0.11);

  --tier-obs-accent: rgb(16, 158, 92);
  --tier-obs-wash: linear-gradient(180deg, rgba(16, 158, 92, 0.075) 0%, rgba(16, 158, 92, 0.015) 100%);
  --tier-obs-border: rgba(16, 158, 92, 0.24);
  --tier-obs-pill-bg: rgba(16, 158, 92, 0.11);

  box-sizing: border-box;
  height: 100%;
  overflow-y: auto;
  background: var(--hv-bg);
  color: var(--hv-text);
  font-family: var(--dsw-font-family, inherit);
  font-size: 13px;
  line-height: 1.5;
  padding: 20px 28px 48px;
}

body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .hv_root,
:root[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .hv_root,
:root[style*="color-scheme: dark"] .hv_root,
:root[data-ds-theme="dark"] .hv_root,
:root[data-theme="dark"] .hv_root,
body[data-theme="dark"] .hv_root,
.dark .hv_root {
${DARK_VARS}
}

.hv_root * { box-sizing: border-box; }
.hv_container { max-width: 1200px; margin: 0 auto; }
.hv_row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.hv_inline { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.hv_stack { display: flex; flex-direction: column; gap: 9px; }
.hv_muted { color: var(--hv-muted); font-size: 12px; }
.hv_mono { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 11.5px; }

.hv_header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding-bottom: 14px;
  margin-bottom: 18px;
  border-bottom: 1px solid var(--hv-border);
  flex-wrap: wrap;
}
.hv_title { font-size: 19px; font-weight: 650; margin: 0; letter-spacing: -0.01em; }
.hv_status_dot { width: 9px; height: 9px; border-radius: 50%; background: var(--hv-off); flex-shrink: 0; }
.hv_status_dot_on { background: var(--hv-ok-fill); box-shadow: 0 0 0 4px var(--hv-ok-soft); }

/* Three Color-Coded Management Windows (NO "第x栏/第x窗口" tags!) */
.hv_windows_stack { display: flex; flex-direction: column; gap: 20px; }
.hv_window {
  background: var(--hv-surface);
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-lg, 16px);
  box-shadow: var(--hv-shadow-sm);
  overflow: hidden;
}
.hv_window.hv_tier_ctrl {
  border-color: var(--tier-ctrl-border);
  border-top: 3px solid var(--tier-ctrl-accent);
}
.hv_window.hv_tier_gw {
  border-color: var(--tier-gw-border);
  border-top: 3px solid var(--tier-gw-accent);
}
.hv_window.hv_tier_obs {
  border-color: var(--tier-obs-border);
  border-top: 3px solid var(--tier-obs-accent);
}

.hv_win_titlebar {
  padding: 14px 20px;
  border-bottom: 1px solid var(--hv-border-soft);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.hv_tier_ctrl .hv_win_titlebar { background: var(--tier-ctrl-wash); }
.hv_tier_gw .hv_win_titlebar { background: var(--tier-gw-wash); }
.hv_tier_obs .hv_win_titlebar { background: var(--tier-obs-wash); }

.hv_win_title_group {
  display: flex;
  align-items: center;
  gap: 10px;
}
.hv_win_icon {
  width: 30px;
  height: 30px;
  border-radius: var(--dsw-radius-sm, 8px);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 14px;
  flex-shrink: 0;
}
.hv_tier_ctrl .hv_win_icon { background: var(--tier-ctrl-pill-bg); color: var(--tier-ctrl-accent); }
.hv_tier_gw .hv_win_icon { background: var(--tier-gw-pill-bg); color: var(--tier-gw-accent); }
.hv_tier_obs .hv_win_icon { background: var(--tier-obs-pill-bg); color: var(--tier-obs-accent); }

.hv_win_title { font-size: 15px; font-weight: 650; margin: 0; color: var(--hv-text); }
.hv_win_desc { font-size: 12px; color: var(--hv-muted); margin: 1px 0 0; }

.hv_win_top {
  padding: 14px 20px;
  background: var(--hv-surface);
  border-bottom: 1px solid var(--hv-border-soft);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.hv_master_bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--hv-subtle-2);
  border: 1px solid var(--hv-border);
}
.hv_master_btns {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.hv_win_subnav {
  padding: 8px 20px;
  background: var(--hv-subtle-2);
  border-bottom: 1px solid var(--hv-border);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.hv_win_tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--hv-muted);
  padding: 6px 13px;
  border-radius: var(--dsw-radius-sm, 8px);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}
.hv_win_tab:hover:not(:disabled) { background: var(--hv-hover); color: var(--hv-text); }
.hv_win_tab:disabled { opacity: 0.45; cursor: not-allowed; }
.hv_win_tab_active {
  background: var(--hv-surface);
  color: var(--hv-text);
  font-weight: 600;
  border-color: var(--hv-border);
  box-shadow: var(--hv-shadow-sm);
}
.hv_win_body { padding: 16px 20px 20px; display: flex; flex-direction: column; gap: 14px; }

.hv_grid_2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 14px; align-items: start; }
.hv_grid_2_eq { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.hv_input_row { display: flex; align-items: center; gap: 8px; width: 100%; }
.hv_input_row .hv_input { flex: 1 1 auto; min-width: 0; }
.hv_kpi_grid_4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 880px) {
  .hv_grid_2, .hv_grid_2_eq { grid-template-columns: 1fr; }
  .hv_kpi_grid_4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

.hv_card {
  background: var(--hv-subtle);
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-md, 12px);
  padding: 14px 16px;
}
.hv_subtle_box {
  background: var(--hv-subtle-2);
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 11px 14px;
}
.hv_section_title {
  font-size: 13px;
  font-weight: 650;
  margin: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.hv_inst_pills { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.hv_inst_pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 12px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--hv-border-strong);
  background: var(--hv-subtle-2);
  color: var(--hv-text);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.14s ease, background 0.14s ease;
}
.hv_inst_pill:hover { border-color: var(--hv-accent); }
.hv_inst_pill_active {
  background: var(--hv-surface);
  border-color: var(--tier-gw-accent);
  box-shadow: 0 0 0 2px var(--tier-gw-pill-bg);
  font-weight: 650;
}
.hv_tier_obs .hv_inst_pill_active {
  border-color: var(--tier-obs-accent);
  box-shadow: 0 0 0 2px var(--tier-obs-pill-bg);
}
.hv_inst_dot { width: 8px; height: 8px; border-radius: 50%; background: var(--hv-off); }
.hv_inst_dot_running { background: var(--hv-ok-fill); }
.hv_inst_dot_paused { background: var(--hv-warn-fill); }
.hv_inst_dot_uninit { background: var(--hv-accent); }

/* Session selector cards for Per-Session Capability Router */
.hv_session_strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 10px;
}
.hv_sess_card {
  outline: none;
  padding: 11px 14px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid var(--hv-border);
  background: var(--hv-surface);
  color: var(--hv-text);
  cursor: pointer;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color 0.15s ease, background 0.15s ease, box-shadow 0.15s ease;
}
.hv_sess_card:hover { background: var(--hv-hover); }
.hv_sess_card:focus-visible { border-color: var(--tier-gw-accent); }
.hv_sess_card_selected {
  border: 1.5px solid var(--tier-gw-accent);
  background: var(--tier-gw-wash);
  box-shadow: 0 0 0 2px var(--tier-gw-pill-bg);
}

/* Chronological Injection Ledger Timeline */
.hv_timeline {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 460px;
  overflow-y: auto;
}
.hv_tl_row {
  padding: 9px 12px;
  border-radius: var(--dsw-radius-sm, 8px);
  border-left: 3px solid var(--tier-gw-accent);
  background: var(--hv-surface);
  border-top: 1px solid var(--hv-border-soft);
  border-right: 1px solid var(--hv-border-soft);
  border-bottom: 1px solid var(--hv-border-soft);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.hv_badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  border: 1px solid var(--hv-border);
  background: var(--hv-subtle-2);
  color: var(--hv-muted);
  white-space: nowrap;
}
.hv_badge_ok { background: var(--hv-ok-soft); color: var(--hv-ok); border-color: rgba(34, 197, 94, 0.30); }
.hv_badge_warn { background: var(--hv-warn-soft); color: var(--hv-warn); border-color: rgba(245, 158, 11, 0.34); }
.hv_badge_danger { background: var(--hv-danger-soft); color: var(--hv-danger); border-color: rgba(236, 19, 19, 0.28); }
.hv_badge_accent, .hv_badge_blue {
  background: var(--tier-ctrl-pill-bg);
  color: var(--tier-ctrl-accent);
  border-color: var(--tier-ctrl-border);
}
.hv_badge_violet {
  background: var(--tier-gw-pill-bg);
  color: var(--tier-gw-accent);
  border-color: var(--tier-gw-border);
}
.hv_badge_info { background: var(--hv-info-soft); color: var(--hv-info); border-color: var(--tier-ctrl-border); }
.hv_badge_off, .hv_badge_subtle { background: var(--hv-subtle-2); color: var(--hv-muted); border-color: var(--hv-border); }
.hv_exposed_tag { cursor: help; border-style: dashed; }

.hv_btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  cursor: pointer;
  border: 1px solid var(--hv-border-strong);
  background: var(--hv-surface-2);
  color: var(--hv-text);
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 6px 13px;
  font-size: 12.5px;
  font-weight: 500;
  font-family: inherit;
  white-space: nowrap;
  transition: border-color 0.14s ease, background 0.14s ease, opacity 0.14s ease;
}
.hv_btn:hover:not(:disabled) { background: var(--hv-hover); }
.hv_btn:disabled { opacity: 0.42; cursor: not-allowed; }
.hv_btn_primary { background: var(--hv-accent); border-color: transparent; color: #FFFFFF; font-weight: 600; }
.hv_btn_primary:hover:not(:disabled) { background: var(--hv-accent-hover); }
.hv_btn_violet { background: var(--hv-violet-fill); border-color: transparent; color: #FFFFFF; font-weight: 600; }
.hv_btn_violet:hover:not(:disabled) { filter: brightness(1.07); background: var(--hv-violet-fill); }
.hv_btn_ok { background: var(--hv-ok-fill); border-color: transparent; color: #FFFFFF; font-weight: 600; }
.hv_btn_ok:hover:not(:disabled) { filter: brightness(1.06); background: var(--hv-ok-fill); }
.hv_btn_warn { background: var(--hv-warn-fill); border-color: transparent; color: #FFFFFF; font-weight: 600; }
.hv_btn_warn:hover:not(:disabled) { filter: brightness(1.06); background: var(--hv-warn-fill); }
.hv_btn_danger { color: var(--hv-danger); border-color: rgba(236, 19, 19, 0.35); background: var(--hv-danger-soft); }
.hv_btn_danger:hover:not(:disabled) { background: rgba(236, 19, 19, 0.18); }
.hv_btn_sm { padding: 5px 11px; font-size: 12px; }
.hv_btn_xs { padding: 3px 9px; font-size: 11.5px; }

.hv_switch {
  position: relative;
  width: 44px;
  height: 24px;
  border-radius: 999px;
  border: 1px solid var(--hv-border-strong);
  background: var(--hv-subtle-2);
  cursor: pointer;
  transition: background 0.18s ease, border-color 0.18s ease;
  flex-shrink: 0;
}
.hv_switch:disabled { opacity: 0.45; cursor: not-allowed; }
.hv_switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #FFFFFF;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
  transition: transform 0.18s ease;
}
.hv_switch_on { background: var(--hv-violet-fill); border-color: var(--hv-violet-fill); }
.hv_switch_on::after { transform: translateX(20px); }

.hv_input, .hv_select {
  width: 100%;
  background: var(--hv-surface);
  color: var(--hv-text);
  border: 1px solid var(--hv-border-strong);
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 6px 10px;
  font-size: 12.5px;
  font-family: inherit;
}
.hv_input:disabled, .hv_select:disabled { background: var(--hv-subtle-2); color: var(--hv-muted); cursor: not-allowed; }
.hv_input:focus, .hv_select:focus { outline: none; border-color: var(--hv-accent); box-shadow: 0 0 0 2px var(--hv-accent-soft); }
.hv_code { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 11.5px; background: var(--hv-subtle-2); padding: 1px 6px; border-radius: 4px; }

.hv_bar_track { width: 100%; height: 8px; background: var(--hv-subtle-2); border-radius: 999px; overflow: hidden; display: flex; }
.hv_bar_main { background: var(--hv-info); height: 100%; }
.hv_bar_sandbox { background: var(--hv-violet-fill); height: 100%; }
.hv_bar_ok { background: var(--hv-ok-fill); height: 100%; transition: width 0.35s ease; }

.hv_infra_row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--hv-surface);
}
.hv_radio_card {
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 10px 12px;
  display: flex;
  gap: 9px;
  align-items: flex-start;
  cursor: pointer;
  background: var(--hv-surface);
}
.hv_radio_card_selected { border-color: var(--hv-accent); background: var(--hv-accent-soft); }
.hv_radio_card_disabled { opacity: 0.62; cursor: not-allowed; }

.hv_cap_toolbar {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 11px 12px;
  background: var(--hv-subtle-2);
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-sm, 8px);
}
.hv_filter_pills { display: flex; flex-wrap: wrap; gap: 6px; }
.hv_filter_pill {
  border: 1px solid var(--hv-border);
  background: var(--hv-surface);
  color: var(--hv-muted);
  border-radius: 999px;
  padding: 3px 10px;
  font-size: 11.5px;
  cursor: pointer;
}
.hv_filter_pill:disabled { opacity: 0.5; cursor: not-allowed; }
.hv_filter_pill_active { background: var(--hv-text); color: var(--hv-bg); border-color: var(--hv-text); font-weight: 600; }
.hv_cap_item {
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 10px 12px;
  background: var(--hv-surface);
  display: flex;
  align-items: center;
  gap: 11px;
}
.hv_cap_item_selected { border-color: var(--tier-gw-accent); background: var(--tier-gw-wash); }
.hv_cap_main { flex: 1; min-width: 0; }

.hv_banner {
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 10px 13px;
  font-size: 12px;
  border: 1px solid var(--hv-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.hv_banner_warn { background: var(--hv-warn-soft); border-color: rgba(245, 158, 11, 0.32); }
.hv_banner_info { background: var(--hv-info-soft); border-color: var(--tier-ctrl-border); }
.hv_banner_ok { background: var(--hv-ok-soft); border-color: rgba(34, 197, 94, 0.30); }
.hv_banner_danger { background: var(--hv-danger-soft); border-color: rgba(236, 19, 19, 0.30); }

.hv_init_lock { opacity: 0.48; pointer-events: none; user-select: none; }

.hv_empty_state {
  border: 1px dashed var(--hv-border-strong);
  border-radius: var(--dsw-radius-md, 12px);
  padding: 28px 20px;
  text-align: center;
  background: var(--hv-subtle);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 9px;
}

.hv_kpi_tile { border: 1px solid var(--hv-border); border-radius: var(--dsw-radius-sm, 8px); padding: 10px 12px; background: var(--hv-subtle); }
.hv_kpi_label { font-size: 11.5px; color: var(--hv-muted); }
.hv_kpi_val { font-size: 17px; font-weight: 700; margin-top: 2px; font-family: var(--ds-font-family-code, ui-monospace, monospace); }
.hv_kpi_sub { font-size: 11px; color: var(--hv-muted); margin-top: 2px; }

.hv_table_wrap { width: 100%; overflow-x: auto; border: 1px solid var(--hv-border); border-radius: var(--dsw-radius-sm, 8px); background: var(--hv-surface); }
.hv_table { width: 100%; border-collapse: collapse; font-size: 12px; }
.hv_table th, .hv_table td { text-align: left; padding: 8px 9px; border-bottom: 1px solid var(--hv-border-soft); vertical-align: middle; word-break: break-word; overflow-wrap: anywhere; }
.hv_table th:first-child, .hv_table td:first-child, .hv_table th:last-child, .hv_table td:last-child { white-space: nowrap; word-break: normal; overflow-wrap: normal; }
.hv_table tr:last-child td { border-bottom: none; }
.hv_table th { color: var(--hv-muted); font-weight: 600; background: var(--hv-subtle-2); white-space: nowrap; }

.hv_cmd_pre {
  margin: 0;
  padding: 11px 13px;
  background: var(--hv-code-bg);
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-sm, 8px);
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--hv-text);
}
.hv_kv_grid { display: grid; grid-template-columns: 96px 1fr; gap: 6px 12px; font-size: 12px; }
.hv_kv_key { color: var(--hv-muted); }

.hv_modal_backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.46);
  backdrop-filter: blur(2px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 1000;
}
.hv_modal_box {
  width: 100%;
  max-width: 580px;
  background: var(--hv-surface);
  border: 1px solid var(--hv-border-strong);
  border-radius: var(--dsw-radius-xl, 20px);
  box-shadow: var(--hv-shadow-lg);
  overflow: hidden;
}
.hv_modal_head {
  padding: 14px 18px;
  border-bottom: 1px solid var(--hv-border);
  background: var(--hv-subtle-2);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-weight: 650;
  font-size: 14px;
}
.hv_modal_body {
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: 75vh;
  overflow-y: auto;
}
.hv_modal_foot {
  padding: 12px 18px;
  border-top: 1px solid var(--hv-border);
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  background: var(--hv-subtle-2);
}

.hv_step_row {
  padding: 10px 13px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--hv-subtle-2);
  border: 1px solid var(--hv-border);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12.5px;
}
.hv_step_row_done {
  border-color: rgba(34, 197, 94, 0.34);
  background: var(--hv-ok-soft);
}
.hv_step_row_running {
  border-color: var(--tier-ctrl-border);
  background: var(--hv-info-soft);
}
.hv_step_row_error {
  border-color: rgba(236, 19, 19, 0.36);
  background: var(--hv-danger-soft);
}

.hv_field { display: flex; flex-direction: column; gap: 4px; }
.hv_field label { font-size: 12px; font-weight: 600; }
.hv_field_grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
@media (max-width: 640px) {
  .hv_field_grid { grid-template-columns: 1fr; }
}

.hv_status_board {
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-md, 12px);
  padding: 13px 15px;
  background: var(--hv-subtle);
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.hv_board_metric {
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.01em;
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
}
.hv_unit_input_wrap {
  position: relative;
  display: flex;
  align-items: center;
}
.hv_unit_input_wrap .hv_input { padding-right: 36px; }
.hv_unit_suffix {
  position: absolute;
  right: 10px;
  font-size: 11.5px;
  color: var(--hv-muted);
  pointer-events: none;
  font-weight: 600;
}
.hv_preset_pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 2px;
}
.hv_preset_pill {
  border: 1px solid var(--hv-border);
  background: var(--hv-subtle-2);
  color: var(--hv-muted);
  border-radius: 5px;
  padding: 1px 6px;
  font-size: 11px;
  cursor: pointer;
}
.hv_preset_pill:hover { border-color: var(--hv-accent); color: var(--hv-text); }
.hv_preset_pill_active {
  border-color: var(--hv-accent);
  background: var(--hv-accent-soft);
  color: var(--hv-accent);
  font-weight: 600;
}

.hv_dir_list {
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-sm, 8px);
  max-height: 280px;
  overflow-y: auto;
  background: var(--hv-surface);
}
.hv_dir_row {
  width: 100%;
  text-align: left;
  border: none;
  border-bottom: 1px solid var(--hv-border-soft);
  background: transparent;
  color: var(--hv-text);
  padding: 8px 12px;
  font-size: 12.5px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.hv_dir_row:last-child { border-bottom: none; }
.hv_dir_row:hover { background: var(--hv-hover); }

.hv_log_list {
  border: 1px solid var(--hv-border);
  border-radius: var(--dsw-radius-sm, 8px);
  max-height: 340px;
  overflow-y: auto;
  background: var(--hv-code-bg);
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.hv_log_item {
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--hv-surface);
  border: 1px solid var(--hv-border);
  font-size: 12px;
}

.hv_popover {
  position: fixed;
  z-index: 1200;
  pointer-events: none;
  max-width: 320px;
  background: var(--hv-surface);
  border: 1px solid var(--hv-border-strong);
  border-radius: var(--dsw-radius-sm, 8px);
  box-shadow: var(--hv-shadow-md);
  padding: 10px 12px;
  font-size: 11.5px;
  color: var(--hv-text);
}
.hv_pop_title { font-weight: 650; margin-bottom: 6px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.hv_pop_item { padding: 5px 0; border-top: 1px solid var(--hv-border-soft); display: flex; flex-direction: column; gap: 1px; }

/* Conversation integration components (DSH Native Blue & Violet) */
.hv_header_pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  background: rgba(65, 118, 230, 0.11);
  color: var(--dsw-alias-button-info-fill, rgb(65, 118, 230));
  border: 1px solid rgba(65, 118, 230, 0.28);
  cursor: default;
  white-space: nowrap;
}
.hv_header_dot { width: 7px; height: 7px; border-radius: 50%; background: rgb(34, 197, 94); }
.hv_header_dot_paused { background: rgb(245, 158, 11); }
.hv_header_dot_off { background: rgb(129, 133, 140); }

.hv_hero_chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 11px;
  border-radius: 999px;
  border: 1px solid rgba(65, 118, 230, 0.30);
  background: rgba(65, 118, 230, 0.10);
  color: var(--dsw-alias-button-info-fill, rgb(65, 118, 230));
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.hv_router_capsule {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid rgba(124, 58, 237, 0.28);
  background: rgba(124, 58, 237, 0.10);
  color: rgb(124, 58, 237);
  font-family: var(--dsw-font-family, inherit);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.14s ease, border-color 0.14s ease;
}
.hv_router_capsule:hover {
  background: rgba(124, 58, 237, 0.16);
}
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .hv_router_capsule {
  color: rgb(176, 148, 255);
  border-color: rgba(176, 148, 255, 0.32);
  background: rgba(176, 148, 255, 0.15);
}

.hv_router_portal_menu {
  position: fixed;
  z-index: 2200;
  width: 276px;
  background: var(--dsw-alias-bg-layer-1, #FFFFFF);
  color: var(--dsw-alias-label-primary, #0F1115);
  border: 1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.15));
  border-radius: var(--dsw-radius-md, 12px);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.22);
  padding: 8px;
  font-family: var(--dsw-font-family, inherit);
  font-size: 12px;
}
.hv_router_menu_item {
  width: 100%;
  text-align: left;
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: inherit;
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 7px 9px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-family: inherit;
}
.hv_router_menu_item:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
}
.hv_router_menu_item_active {
  border-color: rgba(124, 58, 237, 0.32);
  background: rgba(124, 58, 237, 0.09);
  font-weight: 600;
}

.hv_boot_row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 6px 0 10px;
  padding: 7px 12px;
  border-radius: var(--dsw-radius-sm, 8px);
  font-size: 12px;
  background: var(--dsw-alias-bg-module-platform, rgb(245, 246, 247));
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.09));
  color: var(--dsw-alias-label-secondary, rgb(97, 102, 107));
}
.hv_boot_row_ready { border-color: rgba(34, 197, 94, 0.35); color: rgb(21, 148, 71); }
.hv_boot_row_blocked { border-color: rgba(245, 158, 11, 0.45); color: rgb(202, 118, 18); }
.hv_spin { display: inline-block; animation: hv_spin_anim 1.1s linear infinite; }
@keyframes hv_spin_anim {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .hv_spin { animation: none; }
}
`
