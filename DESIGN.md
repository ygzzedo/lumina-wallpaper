---
name: Lumina Wallpaper
description: Frosted-glass desktop window floating over the user's live wallpaper.
colors:
  accent-violet: "#7c5cff"
  ink-white: "#f4f5fa"
  ink-soft: "#b5b9c9"
  ink-muted: "#8c92a6"
  ground-fallback: "#0b0d14"
  veil: "rgba(8, 10, 17, .44)"
  pane-side: "rgba(15, 18, 28, .64)"
  pane: "rgba(15, 18, 28, .56)"
  control: "rgba(255, 255, 255, .055)"
  control-raised: "rgba(255, 255, 255, .095)"
  hairline: "rgba(255, 255, 255, .07)"
  edge: "rgba(255, 255, 255, .085)"
  top-light: "rgba(255, 255, 255, .1)"
  menu: "rgba(20, 23, 35, .95)"
  danger: "#f0565c"
  close-red: "#c42b1c"
  warn: "#e6a73f"
typography:
  display:
    fontFamily: "Segoe UI Variable Display, Segoe UI, system-ui, sans-serif"
    fontSize: "34px"
    fontWeight: 600
    lineHeight: 1.08
    letterSpacing: "-0.028em"
  headline:
    fontFamily: "Segoe UI Variable Display, Segoe UI, system-ui, sans-serif"
    fontSize: "19px"
    fontWeight: 600
    lineHeight: 1.28
    letterSpacing: "-0.018em"
  title:
    fontFamily: "Segoe UI Variable Display, Segoe UI, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.01em"
  body:
    fontFamily: "Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.4
  caption:
    fontFamily: "Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: 1.4
  mono:
    fontFamily: "Cascadia Mono, Consolas, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  control: "10px"
  card: "14px"
  pane: "18px"
  side: "20px"
  chip: "17px"
spacing:
  window-gutter: "10px"
  pane-gap: "12px"
  column-gap: "18px"
  pane-pad: "18px"
  grid-gap: "14px"
components:
  nav-item:
    textColor: "{colors.ink-soft}"
    rounded: "{rounded.control}"
    height: "40px"
    padding: "0 10px 0 12px"
  nav-item-active:
    backgroundColor: "{colors.accent-violet}"
    textColor: "{colors.ink-white}"
    rounded: "{rounded.control}"
    height: "40px"
  button-primary:
    backgroundColor: "{colors.accent-violet}"
    textColor: "{colors.ink-white}"
    rounded: "{rounded.control}"
    height: "36px"
    padding: "0 16px"
  button:
    backgroundColor: "{colors.pane}"
    textColor: "{colors.ink-white}"
    rounded: "{rounded.control}"
    height: "36px"
    padding: "0 16px"
  chip:
    backgroundColor: "{colors.control}"
    textColor: "{colors.ink-soft}"
    rounded: "{rounded.chip}"
    height: "34px"
    padding: "0 14px"
  chip-selected:
    backgroundColor: "{colors.ink-white}"
    textColor: "{colors.ground-fallback}"
    rounded: "{rounded.chip}"
    height: "34px"
  card:
    backgroundColor: "rgba(255, 255, 255, .035)"
    rounded: "{rounded.card}"
    padding: "6px 6px 10px"
  input:
    backgroundColor: "{colors.control}"
    textColor: "{colors.ink-white}"
    rounded: "{rounded.control}"
    height: "36px"
---

# Design System: Lumina Wallpaper

<!-- impeccable:design-map -->
Name: Lumina Wallpaper
Colors: primary: accent-violet #7c5cff; neutral: ink-white #f4f5fa; error: danger #f0565c; warning: warn #e6a73f; neutral: ink-soft #b5b9c9; neutral: ink-muted #8c92a6 (+11 more in the sidecar)
Fonts: Segoe UI Variable Display (display, headline, title); Segoe UI Variable Text (body, label, caption); Cascadia Mono (mono)
Spacing: window-gutter 10px, pane-gap 12px, column-gap 18px, pane-pad 18px, grid-gap 14px
Radius: control 10px, card 14px, pane 18px, side 20px, chip 17px
North Star: "Frosted pane over a live window"
Rules:
- The Three-Jobs Rule. The accent marks where you are (nav pill), what to do (primary button) and what is chosen (selection).
- The No-Gradient Rule. Fills are flat.
- The Sentence-Case Rule. No uppercase tracked labels or eyebrows; groups are separated by dividers and headings carry their own weight.
- The Glass-Casts-No-Shadow Rule. Panes resting on the backdrop never get a drop shadow; only layers over other UI do.
Elevation:
- Floating layer: 0 24px 60px -20px rgba(0, 0, 0, .7)
- Accent lift: 0 10px 22px -12px
Don't:
- Don't use gradients on buttons, text, pills or backgrounds.
- Don't add glow halos (zero-offset coloured shadows) or decorative colour blobs.
- Don't put uppercase letter-spaced labels or eyebrows above headings.
- Don't give panes resting on the backdrop a drop shadow.
- Don't apply `backdrop-filter` to panes; the system acrylic already blurs.
Do:
- Do let the backdrop separate panes; keep a 10–18px gap of bare glass between them.
- Do use flat accent fills for exactly the three jobs (location, primary action, selection).
- Do keep text on the backdrop (page headline) at ink-white and display size, so it stays legible over any wallpaper.
- Do ease pages, popovers and toasts in with `cubic-bezier(.16, 1, .3, 1)`; respect the reduced-motion setting.
Full: .impeccable/design-full.md (read a section when you need its detail)
