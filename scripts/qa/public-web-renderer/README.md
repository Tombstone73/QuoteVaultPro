# DEV public web rendering trial

Ordinary chat reads public HTML first. The model can request one rendered fallback per turn for the same successful HTML result. The hosted adapter is gated to the DEV public origin. The local adapter also accepts a loopback broker in non-production Node environments. Configure neither variable on MAIN.

The broker requires `PH_RENDER_TOKEN`, `PH_RENDER_ALLOWED_ORIGINS` (comma-separated HTTPS origins), and `PH_RENDER_SECCOMP_PROFILE`. Optional settings are `PH_RENDER_DOCKER` and `PH_RENDER_PORT`. Run it through the repository's `tsx` loader with `node --import tsx scripts/qa/public-web-renderer/broker.ts`. It listens on loopback. Build the worker with `docker build -t ph-public-web-renderer:dev scripts/qa/public-web-renderer`.

Use Playwright 1.58.2's official Docker seccomp profile (SHA-256 `cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849`). Remove the capability condition on its single `chroot` allow rule so Chromium can chroot inside its own user namespace. The container still runs as a non-root user with all outer capabilities dropped and no-new-privileges enabled. See the [versioned Playwright profile](https://raw.githubusercontent.com/microsoft/playwright/v1.58.2/utils/docker/seccomp_profile.json).

The Chromium container has no network interface other than its own loopback and receives no host files or credentials. All outbound traffic passes through the broker, which permits bounded, same-origin HTTPS GET requests to screened public addresses. Browser redirects, POSTs, credentials, service workers, WebSockets, and unrelated assets are excluded. Each invocation starts a fresh Chromium process.

Set `PUBLIC_WEB_RENDERER_URL` and `PUBLIC_WEB_RENDERER_TOKEN` only for the DEV test. The values are an HTTPS endpoint ending in `/render` and the broker's signing secret. The backend sends only the public URL and a short-lived signature with a nonce. When testing through a temporary relay, remove the two DEV variables and stop the relay and broker at the end of the trial.
