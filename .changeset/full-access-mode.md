---
"@studio/app": minor
---

A new Full access permission mode for Claude, last in the composer's mode menu. It answers nothing on your behalf: commands that would normally ask before running, like `git push --force`, just run. `AskUserQuestion` still reaches you, and a background command the session owns is still refused, so Stop keeps working.