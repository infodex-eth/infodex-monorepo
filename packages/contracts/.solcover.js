module.exports = {
  // `json-summary` emits coverage/coverage-summary.json (machine-readable, read
  // by checkCoverage.cjs); `text` prints the table into the CI log.
  istanbulReporter: ["html", "lcov", "json-summary", "text"],
  skipFiles: ["test"],
  // M22.6 CI coverage gate: checkCoverage.cjs asserts each metric against these
  // floors. They sit a few points under the current actuals so they catch
  // regressions without being brittle — raise them as coverage improves.
  // (solidity-coverage has no native threshold gate; the assertion lives in
  // checkCoverage.cjs, which reads this object.)
  // Current actuals (M22.6 deploy bytecode): stmts 96.19 / branch 80.48 /
  // funcs 92.31 / lines 95.77. Floors sit a few points under each.
  coverageThreshold: { statements: 93, branches: 76, functions: 88, lines: 92 },
};
