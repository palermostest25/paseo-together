# CI workflows (parked)

These could not be pushed because the publishing token lacked GitHub's `workflow` scope. To enable CI:

    gh auth refresh -h github.com -s workflow
    mkdir -p .github/workflows && git mv ci-workflows/*.yml .github/workflows/
    git commit -m "Enable CI" && git push

They have NOT yet run on GitHub; the same checks were run locally (see docs/test-report.md).
