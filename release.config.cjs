module.exports = {
  branches: ["main"],
  plugins: [
    // Path-gated: prints major|minor|patch only when src/ or package.json
    // changed with fix|feat|perf since the previous v* tag.
    [
      "@semantic-release/exec",
      {
        analyzeCommitsCmd: "bun scripts/analyze-release-scope.ts",
      },
    ],
    "@semantic-release/release-notes-generator",
    "./scripts/semantic-release-changelog.cjs",
    "@semantic-release/npm",
    ["@semantic-release/github", { assignees: ["BrainerVirus"] }],
  ],
};
