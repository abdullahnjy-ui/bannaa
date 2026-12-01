# Browser end-to-end test (Playwright)

Runs the real server with protocol stand-ins for the models (external one out of credit), then drives
the UI in Chromium: sign-up, importing browser projects, a build that fails over to the internal model,
account dialog, sign-out, a second user's isolation, password reset via the outbox, and the admin panel
(users, disable account, security log, projects, platform settings, non-admin refused).

    node server/test-e2e/serve.js > serve.log &      # prints "up <dataDir>" and listens on :8898
    python3 server/test-e2e/browser_flow.py serve.log
