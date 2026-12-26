import { describe, expect, test } from "bun:test";
import { isProductPath, subjectLevel } from "../scripts/analyze-release-scope.js";
import { cutKeepAChangelog } from "../scripts/cut-changelog.js";

describe("release scope gating & changelog promotion", () => {
  test("counts only product payload paths (src/, gui/, and package.json)", () => {
    expect(isProductPath("src/index.ts")).toBe(true);
    expect(isProductPath("gui/init.ts")).toBe(true);
    expect(isProductPath("package.json")).toBe(true);
    expect(isProductPath("README.md")).toBe(false);
    expect(isProductPath("docs/tos-compliance.md")).toBe(false);
    expect(isProductPath(".github/workflows/ci.yml")).toBe(false);
    expect(isProductPath("tests/protocol.test.ts")).toBe(false);
    expect(isProductPath("scripts/build.ts")).toBe(false);
  });

  test("only fix/perf/feat release; chore never releases", () => {
    expect(subjectLevel("fix: handle exitCode")).toBe("patch");
    expect(subjectLevel("perf(acp): reuse session")).toBe("patch");
    expect(subjectLevel("feat: add /agy-mode command")).toBe("minor");
    expect(subjectLevel("feat!: drop old config")).toBe("major");
    expect(subjectLevel("feat: change\n\nBREAKING CHANGE: yes")).toBe("major");
    expect(subjectLevel("chore(release): sync manifests to v1.0.0")).toBeNull();
    expect(subjectLevel("chore(deps): bump oxlint")).toBeNull();
    expect(subjectLevel("docs: clarify ToS section 6")).toBeNull();
    expect(subjectLevel("ci: update workflow")).toBeNull();
  });

  test("promotes Keep a Changelog Unreleased heading idempotently", () => {
    const initial = "# Changelog\n\n## [Unreleased]\n\n### Added\n- Initial release\n";
    const cut = cutKeepAChangelog(initial, "0.2.0", "2026-12-26");
    expect(cut).toContain("## [Unreleased]\n\n## [0.2.0] - 2026-12-26\n\n### Added");
    expect(cutKeepAChangelog(cut, "0.2.0", "2026-12-26")).toBe(cut);
  });
});
