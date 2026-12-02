# Corduroy icons

Picked from the icon canvas: **Q** (twin blue tracks) for large icons, **R** (single thick track) for small ones.

| File | Use |
| --- | --- |
| `icon-large.svg` (Q) | Source for every large icon: Android launcher, iPhone app icon, home-screen web app, PWA icons |
| `icon-small.svg` (R) | Source for small icons: favicon, anything 48 px or smaller |
| `icon-notification.svg` | White skier on transparent, for the Android status-bar notification icon |
| `png/icon-1024.png` | iPhone App Store-size app icon (Q, no transparency) |
| `png/icon-512.png`, `png/icon-192.png` | Web app manifest icons (Q); full-bleed, so also fine as `maskable` |
| `png/apple-touch-icon-180.png` | iPhone home-screen web app (Q, no transparency) |
| `png/android-adaptive-foreground-432.png` | Android adaptive icon (Q, full-bleed); background color `#10294D` |
| `png/favicon-16.png`, `-32`, `-48` | Favicons (R); `icon-small.svg` works as an SVG favicon too |
| `png/notification-96.png` | Android notification icon (white silhouette) |

Colors: navy `#10294D`, corduroy lines `#274676`, track blue `#3EC6FF`, skier orange `#FF6A1F`.

Regenerate the PNGs from the SVGs if the artwork changes (any SVG renderer; sharp was used).
