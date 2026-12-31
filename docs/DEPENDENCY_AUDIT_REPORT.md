# Dependency Audit — 2026-12-29

## Result

- `npm audit` — **0 vulnerabilities** across production and development dependencies.
- `npm ls --depth=0` — all declared direct dependencies resolve successfully.
- `npm run lint` — passed (`tsc --noEmit`).
- `npm test` — **96 tests: 86 passed, 0 failed, 10 skipped**. Skips require isolated PostgreSQL integration URLs.
- `npm run build` — passed with Vite `8.4.6`.

Compatible packages were updated, including Vite `8.4.6`, `@vitejs/plugin-react` `6.4.0`, TypeScript `7.1.2`, `tsx` `4.23.18`, React and React DOM `19.3.1`, Tailwind `4.3.5`, dotenv `18.0.10`, and lucide-react `1.97.0`. Removed the unused direct `autoprefixer` dependency; the project uses Tailwind v4’s Vite integration and has no PostCSS config or source import.

The lucide-react 1 upgrade removed the branded Facebook, Instagram, and YouTube exports. Both theme variants now use a small shared local SVG component while preserving link labels, sizing, and behavior.

## Major versions retained

`npm outdated` reports Express 5, `@types/express` 5, and Node types 26 as candidates outside the declared ranges. Express remains on `4.22.3` and matching Express 4 types: a trial Express 5 update broke the tested startup failure behavior, and no audit advisory requires the major change. Node types remain on `22.20.8` to match the project’s Node 22 runtime target. No required security update is blocked by these decisions.

## Install-script review

`npm install-scripts ls` reports postinstall hooks not covered by the current `allowScripts` policy for `core-js@3.52.0` and `esbuild@0.28.2`. Production build and test suite pass with the current installation. No package install-script allowance was broadened during this audit.

## Remaining validation scope

The ten skipped tests need isolated PostgreSQL integration URLs. The dependency audit does not replace staging TLS, Supavisor, Redis, or deployment validation.
