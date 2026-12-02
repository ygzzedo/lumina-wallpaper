---
version: 1
slug: "src-renderer-index-html"
primary_target: "src/renderer/index.html"
related_targets: []
---

Scope: the Lumina desktop window (library, workshop, upload, themes, customize, settings, onboarding). Mode: Operate.

Audience and job: Windows users picking, previewing and tuning a live wallpaper, often Wallpaper Engine owners; short visits, then the window closes.

Constraints: keep every feature, the OK/Cancel flow, i18n (pt-BR/en/es), themes and accent; Windows 11 system backdrop with an opaque fallback.

## Direction contract

THESIS: the window is a pane of frosted glass over the user's own live wallpaper; the wallpaper shows through, the chrome floats on it. Refuses the flush dark admin shell with gradient-lit buttons.

OWN-WORLD: Windows acrylic backdrop tinted deep navy; a floating rounded sidebar panel and floating content panels of translucent navy, one hairline top light each; flat violet accent (no gradients), white text, count badges, thin dividers instead of uppercase section labels.

STORY: the user sees their wallpapers as large glass cards, filters with chips, clicks one to preview it live behind the window, then OK or Cancel.

FIRST VIEWPORT: left, a floating 248px glass sidebar (brand, search, nav with a violet active pill and a small left marker, counts, now-playing card); right, a 34px headline with the display picker and OK/Cancel, chips, then the card grid in a glass panel beside the inspector.

FORM: pinned by the user: seed: none (pinned) "refaça a UI baseada nessas duas fotos ... tente copiar a barra de navegação e o efeito conjunto do windows de transparência".

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
