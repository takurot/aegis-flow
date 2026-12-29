# Aegis Flow Lab Web

This static app provides the Lab Home and a versioned Incident Replay route. The Replay view displays the requested incident and version. A later issue will connect the route to approved replay data.

## Run locally

Use the Node version in `.node-version` and run these commands from `apps/web`.

```sh
npm ci --ignore-scripts
npm run dev
```

## Static hosting and Replay links

`npm run build` writes a relocatable `dist/` directory. Serve it at any base path with a trailing slash. For a fixed asset prefix, use `npm run build -- --base=/lab/` and serve the same output at `/lab/`.

The route inside the fragment is `/incidents/:id?version=<version>`. The ID uses lowercase letters, digits, and single hyphens between segments. The version is a positive decimal integer without leading zeros. The combined fragment may contain up to 256 characters. The app uses this version as written and requires it for every Replay link.

The root-hosted demo URL is `/#/incidents/synthetic-demo?version=1`. Under `/lab/`, use `/lab/#/incidents/synthetic-demo?version=1`. Browsers request the base path and resolve the fragment in the app. A static host can serve or reload these links without a fallback rewrite.

## Checks

Run the checks from `apps/web`. Browser tests require Python 3 and a Playwright Chromium installation. They build the site under `/preview/aegis/` and serve it using Python's static file server.

```sh
npm run lint
npm run typecheck
npm test
npm run build
./node_modules/.bin/playwright install --only-shell chromium
npm run test:e2e
```
