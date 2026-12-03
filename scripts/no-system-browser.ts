// Imported first by every check: nothing a check starts opens the user's browser or Finder. Playwright's own
// browsers are unaffected. The service and the CLI both honor this, and `ensureDaemon` passes it to the service.
process.env.TETHER_SUPPRESS_BROWSER = "1";
