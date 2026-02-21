# ServiceNow Tab Groups (Edge)

A Microsoft Edge extension that automatically organizes ServiceNow tabs by instance and keeps pre-loaded blank tabs for instant “new tab” within each instance group.

## Behavior

- **Instance detection**: When you visit any `*.service-now.com` URL, the extension creates a tab group named after the instance (the `*` part) and moves that tab (and any future tabs for that instance) into it.
- **Pre-loaded group**: As soon as there is at least one instance group, a shared **“pre-loaded”** tab group is created at the end of the tab bar and kept collapsed. It holds one tab per instance, each already at `/nav_to.do?uri=blank.do`.
- **New tab in group**: When you use “New tab in group” (or equivalent) inside an instance group and a blank tab opens, the extension swaps it with that instance’s pre-loaded tab so you see the ready page immediately. The blank tab is then moved into the pre-loaded group and navigated to `blank.do` in the background so it’s ready for the next new tab.
- **Pre-loaded refill**: If you move a tab out of the pre-loaded group, the extension creates a new pre-loaded tab for that instance so there is always one per instance.

## Structure

- **manifest.json** – Edge (Chromium) extension manifest
- **background.js** – Tab grouping and pre-loaded tab logic
- **icons/** – Toolbar and extension icons. Edge requires PNGs: `icon-16.png`, `icon-32.png`, `icon-48.png` (included). Source: `running-icon.svg`. To regenerate PNGs from the SVG: run `scripts/make_icons_from_svg.sh` (ImageMagick) or `scripts/make_icons_from_svg.py` (cairosvg; macOS: `brew install cairo` first).
- **popup/** – Toolbar button popup (Settings button)
- **options/** – Settings/options page

## How to load the extension in Edge

1. **Open the extensions page**
   - Go to `edge://extensions/`, or  
   - Menu (⋯) → **Extensions** → **Manage extensions**

2. **Enable developer mode**
   - Turn **Developer mode** ON (toggle at the bottom left).

3. **Load the unpacked extension**
   - Click **Load unpacked**.
   - In the file picker, select the **folder** that contains the extension (this repo root, e.g. `edge-plugin`).
   - Click **Select Folder**.

4. **Confirm it’s loaded**
   - The extension appears in the list with name **ServiceNow Tab Groups** and the running-man icon.
   - You should see the icon in the Edge toolbar (you may need to click the puzzle piece and pin it).

5. **Use it**
   - Open a ServiceNow instance (e.g. `https://your-instance.service-now.com`). A tab group with the instance name is created and the “pre-loaded” group appears at the end. Use “New tab in group” in an instance group for an instant blank page.
   - Click the extension icon → popup opens with a **Settings** button.
   - Click **Settings** to open the options page (or open it via **Manage extensions** → your extension → **Extension options**).

## Icons

Edge needs PNGs; the repo includes `icon-16.png`, `icon-32.png`, `icon-48.png` so the extension loads. To get PNGs that match `running-icon.svg`:

- **ImageMagick:** `brew install imagemagick` then `./scripts/make_icons_from_svg.sh`
- **Python (cairosvg):** `brew install cairo`, then `pip install cairosvg` (or use the project venv) and `python3 scripts/make_icons_from_svg.py`

`scripts/make_icons.py` regenerates the simple runner PNGs with no extra installs.

## Updating after changes

After editing the extension files, go to `edge://extensions/`, find **My Extension**, and click the **Refresh** (circular arrow) button on its card.
