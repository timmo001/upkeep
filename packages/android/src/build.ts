/**
 * Builds the Android app's address page into its assets. C5 re-points the
 * app at the rebuilt server in wave 4; until then there's no page to build,
 * so this says so rather than building an app that can't pair.
 */
console.error(
  "The Android app's page is being rebuilt (C5); build it from main until then",
);

process.exit(1);
