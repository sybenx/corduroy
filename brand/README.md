# Hesh icons

Picked from the icon canvas: **Q** (twin blue tracks) for large icons, **R** (single thick track) for small ones. Version 3 (2026-12-03) is the same artwork moved so the skier sits in the center.

| File | Use |
| --- | --- |
| `icon-large.svg` (Q) | Source for every large icon: Android launcher, iPhone app icon, home-screen web app, PWA icons |
| `icon-small.svg` (R) | Source for small icons: favicon, anything 48 px or smaller |
| `android-adaptive-background.svg`, `-foreground.svg`, `-monochrome.svg` | Android adaptive icon layers (108dp canvas; the middle 1024 units are the large icon). Render to `drawable-*dpi/ic_launcher_*.png` at 108, 162, 216, 324 and 432 px |
| `icon-notification.svg` | White skier on transparent, for the Android status-bar notification icon |
| `png/icon-1024.png` | iPhone App Store-size app icon (Q, no transparency) |
| `png/icon-512.png`, `png/icon-192.png` | Web app manifest icons (Q); full-bleed, so also fine as `maskable` |
| `png/apple-touch-icon-180.png` | iPhone home-screen web app (Q, no transparency) |
| `png/android-adaptive-foreground-432.png` | Android adaptive icon (Q, full-bleed); background color `#10294D` |
| `png/favicon-16.png`, `-32`, `-48` | Favicons (R); `icon-small.svg` works as an SVG favicon too |
| `png/notification-96.png` | Android notification icon (white silhouette) |

Colors: navy `#10294D`, corduroy lines `#274676`, track blue `#3EC6FF`, skier orange `#FF6A1F`.

Regenerate the PNGs from the SVGs if the artwork changes (any SVG renderer; v3 was rendered with AppKit's SVG support). Render `icon-1024.png` and `apple-touch-icon-180.png` without transparency.
