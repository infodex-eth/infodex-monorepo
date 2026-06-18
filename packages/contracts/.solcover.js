module.exports = {
  // `json-summary` emits coverage/coverage-summary.json (machine-readable, read
  // by checkCoverage.cjs); `text` prints the table into the CI log.
  istanbulReporter: ["html", "lcov", "json-summary", "text"],
  // M22.8: skipFiles paths are relative to contracts/. The old `["test"]`
  // matched nothing (there is no contracts/test/ dir), so the test-only
  // contracts were counted in coverage and diluted the floors. Skip them by
  // their actual filenames so coverage reflects production contracts only.
  skipFiles: ["BurnerTestHelpers.sol", "DoublyLinkedListingsLibWrapperForTest.sol"],
  // M22.6 CI coverage gate: checkCoverage.cjs asserts each metric against these
  // floors. They sit a few points under the current actuals so they catch
  // regressions without being brittle — raise them as coverage improves.
  // (solidity-coverage has no native threshold gate; the assertion lives in
  // checkCoverage.cjs, which reads this object.)
  // Current actuals (M22.8, test-only contracts now skipped): stmts 96.13 /
  // branch 79.95 / funcs 91.57 / lines 95.7. Skipping the helpers shifted these
  // <1pt vs M22.6; floors still sit a few points under each, so unchanged.
  coverageThreshold: { statements: 93, branches: 76, functions: 88, lines: 92 },
};
