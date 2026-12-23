/** Oxlint config: the shared Effect preset with type-aware rules and type checking. */
import recommendedEffect from "@timmo001/oxlint-rules/configs/recommended-effect";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [recommendedEffect],
  options: {
    typeAware: true,
    typeCheck: true,
    maxWarnings: 0,
  },
  ignorePatterns: [".agents/**", ".opencode/**", "dist/**"],
  // Groundwork's root defines every component, which a page would then download
  rules: {
    "no-restricted-imports": [
      "error",
      {
        paths: [
          {
            name: "@timmo001/groundwork-ui",
            message: "Import from its subpath, such as motion.ts.",
          },
        ],
      },
    ],
  },
});
