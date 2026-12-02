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

## Overview

**Creative North Star: "Frosted pane over a live window"**

Lumina's window is a sheet of frosted glass laid over the user's own animated wallpaper. On Windows 11 the system acrylic backdrop blurs whatever sits behind the window, and the interface floats on it as separate panes: a rounded sidebar on the left, content panes on the right, each with a hairline edge and a thin light along its top edge, as if catching the room's light. The wallpaper is the colour of the room; the chrome stays neutral navy-black so it never competes with it.

Density is that of a desktop tool used in short visits: one big headline per page, a single row of filter chips, then the work (a grid of wallpaper cards and an inspector). Accent colour is spent on exactly three things: the active navigation pill, the primary action, and selection. Everything else is white text at three strengths on translucent navy.

Visual rejections confirmed by the creator: interfaces that read as AI-generated (gradient-lit buttons, gradient text, glowing halos, decorative colour blobs) and a flush, opaque admin shell.

**Key Characteristics:**
- Acrylic backdrop with a navy veil; opaque fallback ground when transparency is off or unavailable.
- Floating panes separated by the backdrop itself, not by borders on a solid ground.
- Flat violet accent (user-selectable); no gradients anywhere.
- Selected filter chips invert to a solid light tab.
- Segoe UI Variable throughout: Display for headings, Text for everything else.

## Colors

A restrained palette: translucent navy-black panes, white ink at three strengths, and one user-chosen accent (violet by default).

### Primary
- **Lumina Violet** (accent-violet): active navigation pill, primary buttons, switches, slider fills, selected cards and the brand mark. The user can replace it with any colour; every accent use derives from this one token (soft tint 17%, line 60%, text tint mixed toward white).

### Neutral
- **Ink White** (ink-white): primary text and the selected-chip fill.
- **Soft Ink** (ink-soft): secondary text, inactive navigation labels, labels above controls.
- **Muted Ink** (ink-muted): hints, counts, metadata; kept at 4.5:1 or better on the panes.
- **Night Veil** (veil): the window background over the acrylic; deep enough that white text on the bare backdrop (the headline) stays legible over bright wallpapers.
- **Sidebar Glass / Pane Glass** (pane-side, pane): the floating surfaces, slightly denser on the sidebar.
- **Control Glass / Raised Glass** (control, control-raised): fills for inputs, chips and hover states.
- **Hairline / Edge / Top Light** (hairline, edge, top-light): dividers inside panes, pane outlines, and the inset light along each pane's top edge.
- **Close Red** (close-red): hover fill of the window close button, the Windows caption-button red.
- **Menu Glass** (menu): popovers, context menus, modals and toasts; nearly opaque because they sit over other UI, not over the backdrop.

### Named Rules
**The Three-Jobs Rule.** The accent marks where you are (nav pill), what to do (primary button) and what is chosen (selection). It is never decoration.

**The No-Gradient Rule.** Fills are flat. The only gradient in the system is the pane's top light fading into the sidebar glass.

Themes (Graphite default, Midnight navy, Slate, True black, Light, High contrast) are alternative token sets over the same roles; True black and High contrast are opaque and ignore the backdrop.

## Typography

**Display Font:** Segoe UI Variable Display (with Segoe UI, system-ui)
**Body Font:** Segoe UI Variable Text (with Segoe UI, system-ui)
**Label/Mono Font:** Cascadia Mono, only for file paths.

**Character:** the Windows system face, used at deliberate sizes: a large, tight display headline against small, quiet UI text. It makes the app feel native to the glass it sits on.

### Hierarchy
- **Display** (600, 34px, 1.08): one page headline per page, sitting directly on the backdrop.
- **Headline** (600, 19px, 1.28): the selected wallpaper's title in the inspector, empty states.
- **Title** (600, 15px, 1.3): pane headings on settings pages.
- **Body** (400, 13px, 1.5): all UI text; navigation at 13.5px/500.
- **Label** (600, 12px, sentence case): labels above control groups. Never uppercase or letter-spaced.
- **Caption** (500, 11px): counts in badges and chips, tabular figures.
- **Mono** (Cascadia Mono, 12px): file paths only.

### Named Rules
**The Sentence-Case Rule.** No uppercase tracked labels or eyebrows; groups are separated by dividers and headings carry their own weight.

## Layout

A two-column window: a 248px floating sidebar (68px when collapsed to an icon rail; collapses automatically below 1120px unless the user chose) and the main column. The window keeps a 10px gutter on its top, left and bottom edges; panes sit 12px apart and the sidebar 18px from the content. The gutters are window chrome: dragging them moves the window. Caption buttons (minimise, maximise, close) sit in the top-right corner of the window itself, above every overlay.

The library is a fluid card grid (minimum card width 160/210/290px for S/M/L) beside a 336px inspector (300px below 1240px wide). Settings pages use a single column of panes up to 960px wide. Compact density tightens pane padding to 13px and the grid gap to 10px.

## Elevation & Depth

Depth comes from translucency, not shadows: panes are lighter, denser glass over the darker veil, and the backdrop itself separates them. Each pane has a hairline edge plus an inset top light (`inset 0 1px 0`) and no drop shadow. Only floating layers (menus, popovers, modals, toasts) cast a shadow, because they sit above other UI.

### Shadow Vocabulary
- **Floating layer** (`0 24px 60px -20px rgba(0, 0, 0, .7)`): popovers, context menus, modals, toasts.
- **Accent lift** (`0 10px 22px -12px` in the accent colour, with an inset top light): the active nav pill and primary buttons, lit from below.

### Named Rules
**The Glass-Casts-No-Shadow Rule.** Panes resting on the backdrop never get a drop shadow; only layers over other UI do.

## Shapes

Soft, consistent rounding that grows with the size of the surface: controls 10px, cards 14px, panes 18px, the sidebar 20px, filter chips fully rounded (17px). The radius preference (sharp/soft/round) scales the whole set together. Thumbnails sit inside cards 5px tighter than the card radius.

## Components

### Navigation (sidebar)
- **Style:** floating glass pane; brand mark, search field with Ctrl F hint, navigation, now-playing card at the foot.
- **Items:** 40px rows, 19px stroke icons, label, optional count badge.
- **Active:** solid accent pill with white label and icon, lit from below, plus a 3px marker on the pane's left edge (the reference sidebar's signature, requested by the creator).
- **Groups:** separated by a thin divider, no section labels.
- **Collapsed:** a 68px icon rail; labels, counts and the suggestion card hide.

### Buttons
- **Shape:** 10px radius, 36px tall (42px for "big").
- **Primary:** flat accent fill, white 600 label.
- **Default:** pane glass with a hairline edge; raises to control-raised on hover.
- **Ghost / Danger:** text only / danger outline.
- **Press:** moves down 1px.

### Chips
- **Style:** fully rounded, control glass, hairline edge, count in muted ink.
- **Selected:** solid ink-white tab with dark text (inverts on the Light theme).

### Cards / Containers
- **Wallpaper card:** 14px radius, faint glass fill, 16:9 thumbnail, title and type below; lifts 2px and zooms the thumbnail slightly on hover; selected = accent soft fill with accent edge.
- **Pane:** 18px radius, pane glass, edge plus top light.

### Inputs / Fields
- **Style:** control glass, 10px radius, stronger hairline; caret and focus edge in the accent.
- **Selects** carry a drawn chevron; switches and sliders fill with the accent.

### Now-playing card
The sidebar foot shows the current display's wallpaper thumbnail, its title, and pause, mute and master volume.

## Do's and Don'ts

### Do:
- **Do** let the backdrop separate panes; keep a 10–18px gap of bare glass between them.
- **Do** use flat accent fills for exactly the three jobs (location, primary action, selection).
- **Do** keep text on the backdrop (page headline) at ink-white and display size, so it stays legible over any wallpaper.
- **Do** ease pages, popovers and toasts in with `cubic-bezier(.16, 1, .3, 1)`; respect the reduced-motion setting.

### Don't:
- **Don't** use gradients on buttons, text, pills or backgrounds.
- **Don't** add glow halos (zero-offset coloured shadows) or decorative colour blobs.
- **Don't** put uppercase letter-spaced labels or eyebrows above headings.
- **Don't** give panes resting on the backdrop a drop shadow.
- **Don't** apply `backdrop-filter` to panes; the system acrylic already blurs. Reserve it for menus and overlays above other UI.
