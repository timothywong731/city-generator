# city-gen

Procedural 3D London city-block generator that runs entirely in the browser.
Pick a theme, choose how many blocks to generate, set the park density, and
share the view via its URL — the seed lives in the hash, so the same link
always rebuilds the same city.

## Features

- **Themed city grids** — city centre, Westminster, Mayfair & Belgravia,
  business district, dockside, suburb, residential (mews & Tudor), and
  warehouse lofts. Themes blend by distance from the grid centre in *auto*
  mode, mimicking real London density gradients.
- **Parks & street furniture** — park density slider scatters trees,
  planting, hedges, park furniture and lamps around the grid.
- **All 338 landmarks** ship with the site, meshopt-compressed and lazily
  loaded; rare civic centrepieces appear mid-block.
- **Camera** — orbit controls, plus a WASD fly-through mode.
- **Shareable** — every view is a URL: `#seed=<seed>&blocks=<n>&park=<0-100>&theme=<id>`.

## Development

```sh
npm install
npm run dev      # compresses assets, then serves with Vite
npm run build    # type-check + production build into dist/
```

`npm run build` runs `scripts/build-assets.mjs`, which meshopt-compresses
every GLB in `assets/models/` into `public/assets/` (incremental — unchanged
files are skipped) and writes the runtime `index.json` category index.
The compressed outputs in `public/assets/` and `dist/` are build artefacts
and are git-ignored; the sources in `assets/models/` are committed.

## Deployment

Pushing to `main` triggers `.github/workflows/pages.yml`, which builds the
site and publishes `dist/` to GitHub Pages. The workflow is fully
self-contained — no external asset fetches.

## Licensing

- **Code** — MIT, see [LICENSE](LICENSE).
- **3D assets** (`assets/models/`, and the compressed derivatives in
  `public/assets/`) — CC-BY-SA 4.0. Derivative works must carry the same
  licence and attribution obligations; see
  [LICENSE-ASSETS](LICENSE-ASSETS.md).
