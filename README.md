# Safari-inspired Firefox for Windows

A backup of a customized GWfox-T theme, with translucent macOS-style window controls.
This customizes Firefox; it is not Apple's Safari browser.

![Window controls and toolbar](docs/preview.png)

## Included

- The complete current `userChrome.css` and `userContent.css` theme.
- 14px control faces with proportionally scaled Anki-matched close, minimize, expand and restore icons.
- A shared, supersampled painter with explicit alpha-aware area averaging.
- Directional stretch and spring rebound, including release outside the window.
- Draggable gaps around the controls and a shared single-surface menu correction.

The current pull-response distance is **576 CSS pixels**: three times the original
setting, and 1.5 times the previous 384px version. About 1728px produces 95% of the
maximum deformation. Adjust `RESPONSE_DISTANCE` in `firefox/golden-gate-controls.uc.js`.

## Restore on Windows

1. In Firefox, open `about:support` and use **Profile Folder â†’ Open Folder**.
   Note the profile path and the **Application Binary** path, then fully quit Firefox.
2. Back up any existing theme files in that profile's `chrome` folder. To restore
   this complete theme, copy the two CSS files from this repository's `chrome`
   folder into it. Do not copy the repository over an entire Firefox profile.
3. With Python 3 installed, run the following from this repository. Replace both
   example paths with the locations found in step 1:

   ```powershell
   python firefox/install.py --chrome "C:/path/to/profile/chrome" --firefox-dir "C:/path/to/firefox"
   ```

   The installer appends or replaces only its marked CSS block, installs the
   helper and loader, and fills the loader template with that exact profile path.
   It creates checksummed backups in `.firefox-backups` and preserves unrelated edits.
   Windows may require permission to write to the Firefox application folder.
4. Enable `toolkit.legacyUserProfileCustomizations.stylesheets` and
   `svg.context-properties.content.enabled` in `about:config`, then restart Firefox.
   See the [original theme instructions](docs/GWfox-T-README.md) for theme-specific preferences.

The loader runs privileged browser-interface JavaScript and sets
`general.config.sandbox_enabled` to `false`. This affects AutoConfig's sandbox;
it does not disable website process sandboxing. It loads only the named control
helper for the selected profile. For CSS only, add `--css-only` to the command.

Customizations persist across sessions. A Firefox update that replaces the
application files may require reinstalling the loader. Future browser changes
can also require compatibility updates. This backup was checked with Firefox
161.0.1 on Windows.

## Roll back an installer change

Use the manifest path printed by the installer, with the same target paths:

```powershell
python firefox/install.py --chrome "C:/path/to/profile/chrome" --firefox-dir "C:/path/to/firefox" --rollback ".firefox-backups/TIMESTAMP/manifest.json"
```

Rollback checks hashes and preserves edits it cannot safely identify as its own.
It reverses the installer changes; restore your separate theme backup if you also
replaced the complete theme in step 2.

## Checks

With Node.js installed:

```powershell
node firefox/test-controls.cjs
node firefox/test-sampling.cjs
```

## What is backed up

Only theme files, the control customization and its tests are included. Browser
history, cookies, passwords, sessions, profile preferences, application binaries
and local rollback backups are excluded. `BACKUP-MANIFEST.json` records relative
file names and SHA-256 checksums of the exported files.

## Credits and license

The underlying theme is [GWfox-T by akkva](https://github.com/akkva/GWfox-T).
Its original instructions and Mozilla Public License 2.0 are preserved here.
The Windows control, rendering and popup customizations are included under that
same license. See [LICENSE](LICENSE) and [THIRD_PARTY.md](THIRD_PARTY.md).
