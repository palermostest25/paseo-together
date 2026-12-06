# Real-browser tests (optional)

These need a real Chromium, which CI/containers often lack. They are skipped unless `PT_E2E_TOOLS` is set.

```bash
mkdir -p /tmp/e2e && cd /tmp/e2e && npm init -y && npm i playwright-core
PLAYWRIGHT_BROWSERS_PATH=/tmp/e2e/browsers npx playwright-core install chromium-headless-shell
cd - && PT_E2E_TOOLS=/tmp/e2e PLAYWRIGHT_BROWSERS_PATH=/tmp/e2e/browsers npm run test:e2e
```
On a minimal Debian you also need Chromium's shared libraries (`libnss3 libatk1.0-0 libgbm1 libasound2 ...`) and at least one font (`fonts-liberation`);
without any font Chromium crashes when it renders text.
