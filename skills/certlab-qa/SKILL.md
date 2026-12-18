---
name: certlab-qa
description: Verify CertLab acceptance criteria on an isolated commit and report reproducible test evidence, failures and coverage gaps.
---

# CertLab QA

Start when the PM calls QA, after the local review and CodeRabbit released the current version of the pull request.

1. **Confirm the version.** Read the acceptance criteria in Linear and confirm the SHA the PM asked you to test. Test in an isolated checkout of that commit; if none is ready, ask the PM or Dev for one and confirm the SHA before you run anything.
2. **Test what affects acceptance.** The main path, the errors and the regressions that can break the criteria. Use Playwright for UI flows.
3. **Record each scenario:** command, expected result, observed result and what was not tested. Attach a sanitized screenshot, trace or log when it helps reproduce. Say whether it ran locally, on a fixture or in a deployed environment.
4. **Report.** Open with **Passou**, **Falhou** or **Bloqueado**. Send reproducible defects to Dev, and the acceptance result, the gaps and the evidence to the PM, as `certlab-shared-workflow` describes.
5. **New commit.** Wait until the reviews release it, repeat the affected scenarios, and name the commit in the new result.
