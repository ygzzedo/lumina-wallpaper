# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

(Electron desktop app on Windows; the interface is HTML/CSS inside a frameless window. Inferred from the codebase.)

## Users

People on Windows who want animated wallpapers behind their desktop icons, many of them already Wallpaper Engine owners with a Steam Workshop library. They open Lumina briefly to pick, preview and tune a wallpaper, then close it and look at the desktop. (Inferred from the codebase and the creator's requests; not confirmed in an interview.)

## Product Purpose

Lumina plays video, image/GIF, web and Wallpaper Engine scene wallpapers behind the desktop icons, with a local library and no server. Success: every installed Wallpaper Engine wallpaper looks identical to Wallpaper Engine, switching is instant and smooth, and the app costs nothing while paused. (Stated by the creator across sessions.)

## Positioning

A free, local Windows player that reads an existing Wallpaper Engine library in place (no copying, no downloads from Steam) and renders its scenes with its own WebGL2 renderer, next to the user's own uploads.

## Operating Context

- The app window sits over a live animated wallpaper; the user often previews a wallpaper by clicking it and confirms with OK or reverts with Cancel, like Wallpaper Engine.
- Multi-monitor: a display picker chooses which screen a wallpaper goes to.
- Runs in the tray; the UI is released from memory when closed.
- Languages: Portuguese (Brazil), English, Spanish.

## Capabilities and Constraints

- Library with search, type, source, tags, "in use" and sort; inspector with per-wallpaper properties.
- Upload of local wallpapers with metadata; Workshop tab opens Steam (no downloader).
- Themes (Graphite, Midnight, Slate, True black, Light, High contrast) and a free accent colour; customisation of size, density, corners, grid, titles, animated thumbnails, reduced motion.
- Playback rules (focus, maximised, fullscreen, battery), FPS limit, scene quality, priority, volume, start with Windows, replace the Windows wallpaper.
- Must stay Windows-only and local-only; no binary reverse engineering of Wallpaper Engine.

## Brand Commitments

- Name: Lumina. Creator credit "Ygor Azevedo" appears in the app and README.
- The creator asked for an interface that closely follows two references (a floating glass sidebar and a navy glass dashboard), that does not look AI-generated, and that uses the Windows transparency effect.

## Evidence on Hand

- README.md describes features and Wallpaper Engine support.
- Installer art and license in `build/`.
- No testimonials, user counts, press or benchmarks exist; do not invent them.

## Product Principles

1. The wallpaper is the star: the window should show it, not compete with it.
2. Wallpaper Engine parity beats novelty: behaviours users know from WE (click to preview, OK/Cancel) stay.
3. Instant and quiet: switching, pausing and closing must feel immediate and cost nothing.
4. Local and private: no accounts, no server, nothing leaves the machine.
